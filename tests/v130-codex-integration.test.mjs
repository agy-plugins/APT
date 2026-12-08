import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  existsSync,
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

function makeEnv(prefix = 'pt-codex-integ-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  const repoDir = join(root, 'repo');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  return { root, geminiDir, appDataDir, stateDir, brainDir, repoDir };
}

function seedSqliteRegistry(stateDir, reg) {
  const db = openStoreDb(stateDir);
  try {
    writeRegistrySnapshotToDb(db, reg, { countPerf: false });
  } finally {
    closeStoreDb(stateDir);
  }
}

function writeCodexEvents(stateDir, threadId, events) {
  const runDir = join(stateDir, 'codex-runs', threadId);
  mkdirSync(runDir, { recursive: true });
  const eventsFile = join(runDir, 'events.jsonl');
  writeFileSync(
    eventsFile,
    events.map((ev) => JSON.stringify(ev)).join('\n') + '\n',
    'utf8',
  );
  return { runDir, eventsFile };
}

function initGitRepoWithBranch(repoDir, baseBranch = 'dev') {
  const git = (args, cwd = repoDir) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test User']);
  writeFileSync(join(repoDir, 'README.md'), '# test repo\n', 'utf8');
  git(['add', 'README.md']);
  git(['commit', '-m', 'init']);
  git(['branch', '-M', baseBranch]);
  return git;
}

test('v1.3.0 Codex Integration (#27+#18+#19+#25+#28): rev 15, 20 capabilities, drift watch on lib/engines/*, compact payload, cache isolation, and archived digest', async (t) => {
  const env = makeEnv('pt-codex-integ1-');
  t.after(() => removeTestTempDir(env.root));

  const { createDriftMonitor, DEFAULT_DRIFT_WATCH_FILES } = await import(
    pathToFileURL(join(REPO_ROOT, 'lib', 'version-drift.mjs')).href
  );

  // 1. #27 + #18: all 5 lib/engines/*.mjs files are tracked by DEFAULT_DRIFT_WATCH_FILES
  const expectedEngineFiles = [
    'lib/engines/index.mjs',
    'lib/engines/antigravity-engine.mjs',
    'lib/engines/codex-engine.mjs',
    'lib/engines/codex-client.mjs',
    'lib/engines/codex-events.mjs',
  ];
  for (const rel of expectedEngineFiles) {
    assert.ok(
      DEFAULT_DRIFT_WATCH_FILES.includes(rel),
      `DEFAULT_DRIFT_WATCH_FILES must monitor ${rel}`,
    );
  }

  const fakePluginDir = join(env.root, 'fake-plugin');
  for (const rel of DEFAULT_DRIFT_WATCH_FILES) {
    const abs = join(fakePluginDir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(
      abs,
      rel === 'plugin.json'
        ? JSON.stringify({ name: 'project-threads', version: '1.3.0-rc.1' })
        : `// ${rel}\n`,
      'utf8',
    );
  }
  const monitor = createDriftMonitor({ pluginRoot: fakePluginDir, throttleMs: 0 });
  assert.equal(monitor.check().drifted, false);
  writeFileSync(join(fakePluginDir, 'lib/engines/codex-engine.mjs'), '// patched engine\n', 'utf8');
  const engineDrift = monitor.check({ force: true });
  assert.equal(engineDrift.drifted, true);
  assert.equal(engineDrift.driftReason, 'modules_changed');
  assert.ok(engineDrift.changedFiles.includes('lib/engines/codex-engine.mjs'));

  // 2. #27 + #19 + #25 + #28 via Sidecar /api/state & syncThreads
  const scopeKey =
    process.platform === 'win32' ? resolve(env.repoDir).toLowerCase() : resolve(env.repoDir);
  const archWtDir = join(env.root, 'wt-codex-arch');
  mkdirSync(archWtDir, { recursive: true });

  const activeRun = writeCodexEvents(env.stateDir, 'thr-c1', [
    { type: 'pt.turn_input', turn: 1, text: 'Run task 1', createdAt: '2026-11-29T01:00:00.000Z' },
    { type: 'thread.started', thread_id: 'sess-integ-1' },
    { type: 'turn.completed', createdAt: '2026-11-29T01:00:12.000Z', usage: { input_tokens: 100, output_tokens: 40 } },
    { type: 'pt.turn_exit', turn: 1, exitCode: 0, endedAt: '2026-11-29T01:00:12.000Z' },
    { type: 'pt.turn_input', turn: 2, text: 'Follow up', createdAt: '2026-11-29T01:02:12.000Z' },
    { type: 'turn.completed', createdAt: '2026-11-29T01:02:20.000Z', usage: { input_tokens: 120, output_tokens: 30 } },
    { type: 'pt.turn_exit', turn: 2, exitCode: 0, endedAt: '2026-11-29T01:02:20.000Z' },
  ]);

  const archRun = writeCodexEvents(env.stateDir, 'thr-c2', [
    { type: 'pt.turn_input', turn: 1, text: 'Archived codex worktree', createdAt: '2026-11-29T00:10:00.000Z' },
    { type: 'pt.turn_exit', turn: 1, exitCode: 0, endedAt: '2026-11-29T00:10:15.000Z' },
  ]);

  const reg = {
    version: 1,
    activeCoordinatorId: 'conv-coord-c1',
    coordinators: {
      [scopeKey]: {
        conversationId: 'conv-coord-c1',
        projectId: 'proj-c1',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        defaultBranch: 'dev',
        model: 'Claude Sonnet 4.6',
        registeredAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
    },
    projectSeqs: { [scopeKey]: 2 },
    threads: {
      'thr-c1': {
        threadId: 'thr-c1',
        localId: 'thr-001',
        projectSeq: 1,
        projectId: 'proj-c1',
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-c1',
        conversationId: 'codex:thr-c1',
        engine: 'codex',
        title: 'Active Codex thread',
        taskPrompt: 'Long task prompt body '.repeat(30),
        pendingUserMessages: ['cached-msg'],
        acknowledgedStepIndex: 1,
        runState: 'RUN_STATE_IDLE',
        createdAt: '2026-11-29T01:00:00.000Z',
        updatedAt: '2026-11-29T01:02:20.000Z',
        archived: false,
        codex: {
          sessionId: 'sess-integ-1',
          runDir: activeRun.runDir,
          eventsFile: activeRun.eventsFile,
          turnSeq: 2,
          model: 'gpt-5.3-codex',
          reasoningEffort: 'high',
          sandboxMode: 'workspace-write',
          exitedTurnSeq: 2,
          exitedAt: '2026-11-29T01:02:20.000Z',
          exitCode: 0,
          abnormalExit: false,
          lastError: 'E'.repeat(900),
          events: [{ huge: 'must-be-stripped' }],
        },
      },
      'thr-c2': {
        threadId: 'thr-c2',
        localId: 'thr-002',
        projectSeq: 2,
        projectId: 'proj-c1',
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-c1',
        conversationId: 'codex:thr-c2',
        engine: 'codex',
        title: 'Archived Codex Worktree',
        worktreePath: archWtDir,
        branch: 'thread/thr-002-codex',
        git: {
          branch: 'thread/thr-002-codex',
          exists: true,
          clean: true,
          dirtyCount: 0,
          aheadCount: 0,
          merged: true,
        },
        duration: {
          totalMs: 15_000,
          completedMs: 15_000,
          currentTurnMs: 15_000,
          activeRunStartedAt: null,
          turns: 1,
          source: 'codex-events',
        },
        codex: {
          sessionId: 'sess-integ-2',
          runDir: archRun.runDir,
          eventsFile: archRun.eventsFile,
          turnSeq: 1,
          model: 'gpt-5.3-codex',
          sandboxMode: 'workspace-write',
        },
        runState: 'RUN_STATE_IDLE',
        createdAt: '2026-11-29T00:10:00.000Z',
        updatedAt: '2026-11-29T00:10:15.000Z',
        archived: true,
        archivedAt: '2026-11-29T00:10:16.000Z',
      },
    },
    decisions: {},
  };
  seedSqliteRegistry(env.stateDir, reg);

  const mainUrl = pathToFileURL(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs')).href;
  const storeUrl = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
  const probeScript = `
    import { rmSync } from 'node:fs';
    import { register } from 'node:module';
    const loaderSrc = \`
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === 'sidecar_sdk') {
          return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(\\\`
            export class Response { constructor(body = '', init = {}) { this.body = body; this.init = init; } }
            export class SidecarApp {
              constructor() { globalThis.__ptRoutes = { get: new Map(), post: new Map() }; }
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

    const beforeCompact = await stateHandler({ workspace: ${JSON.stringify(env.repoDir)} });
    const beforeArch = await stateHandler({ workspace: ${JSON.stringify(env.repoDir)}, archivedOnly: '1' });

    // Mutate cache-cloned codex, engineCapabilities, and duration objects
    const d1 = await store.syncThreads({ workspacePath: ${JSON.stringify(env.repoDir)}, compact: false });
    const t1 = d1.threads.find((x) => x.threadId === 'thr-c1');
    const origModel = t1.codex.model;
    const origOpenInMain = t1.engineCapabilities.openInMain;
    const origTotalMs = t1.duration.totalMs;
    t1.codex.model = 'MUTATED-MODEL';
    t1.engineCapabilities.openInMain = true;
    t1.duration.totalMs = 987654321;

    const d2 = await store.syncThreads({ workspacePath: ${JSON.stringify(env.repoDir)}, compact: false });
    const t2 = d2.threads.find((x) => x.threadId === 'thr-c1');

    // Externally delete archived Codex worktree folder
    rmSync(${JSON.stringify(archWtDir)}, { recursive: true, force: true });
    const afterCompact = await stateHandler({ workspace: ${JSON.stringify(env.repoDir)} });
    const afterArch = await stateHandler({ workspace: ${JSON.stringify(env.repoDir)}, archivedOnly: '1' });

    console.log(JSON.stringify({
      beforeCompact,
      beforeArch,
      origModel,
      origOpenInMain,
      origTotalMs,
      afterMutModel: t2.codex.model,
      afterMutOpenInMain: t2.engineCapabilities.openInMain,
      afterMutTotalMs: t2.duration.totalMs,
      afterCompact,
      afterArch,
    }));
  `;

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

  // rev 31 + all 41 capabilities
  assert.equal(out.beforeCompact.serverInfo?.apiRevision, 31);
  assert.equal(out.beforeCompact.serverInfo?.capabilities?.length, 41);
  for (const cap of [
    'slash_commands',
    'version_drift_details',
    'compact_state_payload',
    'batch_archive_worktrees',
    'legacy_topic_split',
    'codex_engine',
    'external_codex_sessions',
    'external_codex_archive',
    'dual_install_guard',
    'migration_transition_notice',
  ]) {
    assert.ok(
      out.beforeCompact.serverInfo?.capabilities?.includes(cap),
      `Missing capability: ${cap}`,
    );
  }

  // #27 + #19 compact payload keeps codex UI metadata + duration while stripping heavy/raw logs
  const activeThr = out.beforeCompact.threads.find((x) => x.threadId === 'thr-c1');
  assert.ok(activeThr);
  assert.equal('taskPrompt' in activeThr, false);
  assert.equal('pendingUserMessages' in activeThr, false);
  assert.ok(activeThr.taskSnippet);
  assert.equal(activeThr.engine, 'codex');
  assert.equal(activeThr.engineCapabilities?.openInMain, false);
  assert.equal(activeThr.codex?.model, 'gpt-5.3-codex');
  assert.equal(activeThr.codex?.reasoningEffort, 'high');
  assert.equal(activeThr.codex?.sandboxMode, 'workspace-write');
  assert.equal(activeThr.codex?.sessionId, 'sess-integ-1');
  assert.equal('events' in (activeThr.codex || {}), false, 'raw codex.events must be stripped in compact payload');
  assert.ok((activeThr.codex?.lastError || '').length <= 600);
  // #25 multi-turn codex duration: Turn 1 (12s) + Turn 2 (8s) = 20_000ms (excludes 120s idle gap)
  assert.equal(activeThr.duration?.turns, 2);
  assert.equal(activeThr.duration?.completedMs, 20_000);
  assert.equal(activeThr.duration?.totalMs, 20_000);

  // Cache clone isolation for codex, engineCapabilities, and duration
  assert.equal(out.origModel, 'gpt-5.3-codex');
  assert.equal(out.origOpenInMain, false);
  assert.equal(out.origTotalMs, 20_000);
  assert.equal(out.afterMutModel, 'gpt-5.3-codex');
  assert.equal(out.afterMutOpenInMain, false);
  assert.equal(out.afterMutTotalMs, 20_000);

  // #27 + #28 archived digest invalidation and git.exists=false for Codex archived worktree
  assert.notEqual(out.afterCompact.archivedDigest, out.beforeCompact.archivedDigest);
  const archAfter = out.afterArch.archivedThreads.find((x) => x.threadId === 'thr-c2');
  assert.equal(archAfter.engine, 'codex');
  assert.equal(archAfter.git?.exists, false);
  assert.equal(archAfter.duration?.totalMs, 15_000);
});

test('v1.3.0 Codex Integration (#27+#24): refreshArchivableCandidateState routes Codex by engine without LS GetConversation and excludes running Codex worktrees', async (t) => {
  const env = makeEnv('pt-codex-integ2-');
  t.after(() => removeTestTempDir(env.root));

  const git = initGitRepoWithBranch(env.repoDir, 'dev');
  const scopeKey =
    process.platform === 'win32' ? resolve(env.repoDir).toLowerCase() : resolve(env.repoDir);

  // Worktree 1: idle, clean, merged Codex thread -> archivable
  const wtReady = join(env.root, 'wt-codex-ready');
  git(['worktree', 'add', '-b', 'thread/thr-001-codex-ready', wtReady, 'dev']);
  writeFileSync(join(wtReady, 'ready.txt'), 'done\n', 'utf8');
  git(['add', 'ready.txt'], wtReady);
  git(['commit', '-m', 'feat: codex ready'], wtReady);
  git(['merge', '--no-ff', 'thread/thr-001-codex-ready', '-m', 'merge ready']);

  // Worktree 2: running, clean, merged Codex thread -> MUST BE EXCLUDED
  const wtBusy = join(env.root, 'wt-codex-busy');
  git(['worktree', 'add', '-b', 'thread/thr-002-codex-busy', wtBusy, 'dev']);
  writeFileSync(join(wtBusy, 'busy.txt'), 'busy\n', 'utf8');
  git(['add', 'busy.txt'], wtBusy);
  git(['commit', '-m', 'feat: codex busy'], wtBusy);
  git(['merge', '--no-ff', 'thread/thr-002-codex-busy', '-m', 'merge busy']);

  // Spawn a harmless sleeping child process so isCodexThreadProcessRunning() sees an alive PID
  const dummyChild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(() => {
    try {
      dummyChild.kill();
    } catch {
      // Already exited
    }
  });

  const readyEvents = writeCodexEvents(env.stateDir, 'pt-ready-thr-001', [
    { type: 'pt.turn_input', turn: 1, text: 'Ready task', createdAt: '2026-11-29T01:00:00.000Z' },
    { type: 'turn.completed', createdAt: '2026-11-29T01:00:10.000Z' },
    { type: 'pt.turn_exit', turn: 1, exitCode: 0, endedAt: '2026-11-29T01:00:10.000Z' },
  ]);
  const busyEvents = writeCodexEvents(env.stateDir, 'pt-busy-thr-002', [
    { type: 'pt.turn_input', turn: 1, text: 'Busy task', createdAt: '2026-11-29T01:05:00.000Z' },
    { type: 'turn.started', createdAt: '2026-11-29T01:05:01.000Z' },
  ]);

  const lsRequests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      lsRequests.push({ url: req.url || '', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => server.close());
  const port = server.address().port;

  // Stub agentapi executable so invokeAgentApiSend succeeds and captures sent message
  const captureFile = join(env.root, 'agentapi-sent.json');
  const agentScript = join(env.root, 'mock-agentapi.mjs');
  writeFileSync(
    agentScript,
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify(process.argv.slice(2)), 'utf8');
process.exit(0);
`,
    'utf8',
  );
  let mockAgentExe = agentScript;
  if (process.platform === 'win32') {
    mockAgentExe = join(env.root, 'mock-agentapi.cmd');
    writeFileSync(mockAgentExe, `@echo off\r\n"${process.execPath}" "${agentScript}" %*\r\n`, 'utf8');
  } else {
    execFileSync('chmod', ['+x', agentScript]);
  }

  const reg = {
    version: 1,
    activeCoordinatorId: 'conv-coord-24',
    coordinators: {
      [scopeKey]: {
        conversationId: 'conv-coord-24',
        projectId: 'proj-24',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        repoRoot: env.repoDir,
        defaultBranch: 'dev',
        registeredAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
    },
    projectSeqs: { [scopeKey]: 2 },
    threads: {
      'pt-ready-thr-001': {
        threadId: 'pt-ready-thr-001',
        localId: 'thr-001',
        projectSeq: 1,
        projectId: 'proj-24',
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        repoRoot: env.repoDir,
        coordinatorId: 'conv-coord-24',
        conversationId: 'codex:pt-ready-thr-001',
        engine: 'codex',
        title: 'Codex Ready WT',
        worktreePath: wtReady,
        branch: 'thread/thr-001-codex-ready',
        baseRef: 'dev',
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        git: {
          branch: 'thread/thr-001-codex-ready',
          exists: true,
          clean: true,
          dirtyCount: 0,
          aheadCount: 0,
          merged: true,
        },
        codex: {
          runDir: readyEvents.runDir,
          eventsFile: readyEvents.eventsFile,
          turnSeq: 1,
          exitedTurnSeq: 1,
          exitedAt: '2026-11-29T01:00:10.000Z',
          exitCode: 0,
        },
        createdAt: '2026-11-29T01:00:00.000Z',
        updatedAt: '2026-11-29T01:00:10.000Z',
      },
      'pt-busy-thr-002': {
        threadId: 'pt-busy-thr-002',
        localId: 'thr-002',
        projectSeq: 2,
        projectId: 'proj-24',
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        repoRoot: env.repoDir,
        coordinatorId: 'conv-coord-24',
        conversationId: 'codex:pt-busy-thr-002',
        engine: 'codex',
        title: 'Codex Busy WT',
        worktreePath: wtBusy,
        branch: 'thread/thr-002-codex-busy',
        baseRef: 'dev',
        // Deliberately seed stale IDLE in registry to prove real-time PID probe overrides stale cache!
        runState: 'RUN_STATE_IDLE',
        bucket: 'idle',
        archived: false,
        git: {
          branch: 'thread/thr-002-codex-busy',
          exists: true,
          clean: true,
          dirtyCount: 0,
          aheadCount: 0,
          merged: true,
        },
        codex: {
          pid: dummyChild.pid,
          runDir: busyEvents.runDir,
          eventsFile: busyEvents.eventsFile,
          turnSeq: 1,
          exitedTurnSeq: 0,
          exitedAt: '',
        },
        createdAt: '2026-11-29T01:05:00.000Z',
        updatedAt: '2026-11-29T01:05:01.000Z',
      },
    },
    decisions: {},
  };
  seedSqliteRegistry(env.stateDir, reg);

  const runnerScript = `
    import { pathToFileURL } from 'node:url';
    const store = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href)});
    const res = await store.requestBatchArchiveWorktreesToCoordinator({
      workspacePath: ${JSON.stringify(env.repoDir)},
      coordinatorId: 'conv-coord-24',
      locale: 'zh-CN',
    });
    console.log(JSON.stringify(res));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', runnerScript], {
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
        ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${port}`,
        ANTIGRAVITY_CSRF_TOKEN: 'test-token',
        ANTIGRAVITY_AGENTAPI_EXE: mockAgentExe,
      },
      { tempRoot: env.root },
    ),
    maxBuffer: 4 * 1024 * 1024,
  });

  const res = JSON.parse(stdout.trim());
  assert.equal(res.ok, true);
  assert.equal(res.action, 'coordinator_archive_worktrees');
  assert.equal(res.count, 1);
  assert.deepEqual(res.threadIds, ['pt-ready-thr-001']);
  assert.deepEqual(res.displayIds, ['thr-001']);

  const getConvCodexCalls = lsRequests.filter((r) => {
    if (r.body.includes('codex:') || r.body.includes('pt-ready-thr-001') || r.body.includes('pt-busy-thr-002')) {
      return true;
    }
    if (r.url.includes('GetConversation') && !r.body.includes('conv-coord-24')) {
      return true;
    }
    return false;
  });
  assert.equal(
    getConvCodexCalls.length,
    0,
    'refreshArchivableCandidateState must NEVER send GetConversation or codex:* IDs to Antigravity LS',
  );

  assert.ok(existsSync(captureFile));
  const sentArgs = readFileSync(captureFile, 'utf8');
  assert.ok(sentArgs.includes('[BOARD_ACTION]'));
  assert.ok(sentArgs.includes('thr-001'));
  assert.equal(sentArgs.includes('thr-002'), false);
});

test('v1.3.0 Codex Integration (#27+#19+#25): bypassCache:true contracts, getThreadMessages, cancelThread, and archiveThread freeze Codex duration cleanly', async (t) => {
  const env = makeEnv('pt-codex-integ3-');
  t.after(() => removeTestTempDir(env.root));

  const storeSrc = readFileSync(join(REPO_ROOT, 'lib', 'store.mjs'), 'utf8');
  for (const [fnMarker, expectedRe] of [
    ['export async function sendThreadMessage', /queryThreadById\(/],
    ['export async function installCodexFromScope', /loadRegistry\(\s*\{\s*bypassCache:\s*true\s*\}\s*\)/],
    ['async function handleCodexTurnExit', /queryThreadById\(/],
    ['export async function migrateProjectMemory', /loadRegistry\(\s*\{\s*bypassCache:\s*true\s*\}\s*\)/],
    ['export async function requestBatchArchiveWorktreesToCoordinator', /loadRegistry\(\s*\{\s*bypassCache:\s*true\s*\}\s*\)/],
  ]) {
    const idx = storeSrc.indexOf(fnMarker);
    assert.notEqual(idx, -1, `Expected ${fnMarker} in lib/store.mjs`);
    const nextIdx = storeSrc.indexOf('\nexport ', idx + 20);
    const block = storeSrc.slice(idx, nextIdx > idx ? nextIdx : storeSrc.length);
    assert.match(
      block,
      expectedRe,
      `${fnMarker} must bypass stale registry cache when reading live thread state`,
    );
  }

  const scopeKey =
    process.platform === 'win32' ? resolve(env.repoDir).toLowerCase() : resolve(env.repoDir);
  const ev1 = writeCodexEvents(env.stateDir, 'thr-dur-1', [
    { type: 'pt.turn_input', turn: 1, text: 'Task one', createdAt: '2026-11-29T03:00:00.000Z' },
    { type: 'turn.completed', createdAt: '2026-11-29T03:00:09.000Z' },
    { type: 'pt.turn_exit', turn: 1, exitCode: 0, endedAt: '2026-11-29T03:00:09.000Z' },
  ]);
  const ev2 = writeCodexEvents(env.stateDir, 'thr-dur-2', [
    { type: 'pt.turn_input', turn: 1, text: 'Task two', createdAt: '2026-11-29T03:10:00.000Z' },
    { type: 'turn.started', createdAt: '2026-11-29T03:10:01.000Z' },
  ]);
  const reg = {
    version: 1,
    activeCoordinatorId: 'conv-coord-25',
    coordinators: {
      [scopeKey]: {
        conversationId: 'conv-coord-25',
        projectId: 'proj-25',
        scopeKey,
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        defaultBranch: 'dev',
        registeredAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:00:00.000Z',
      },
    },
    projectSeqs: { [scopeKey]: 2 },
    threads: {
      'thr-dur-1': {
        threadId: 'thr-dur-1',
        localId: 'thr-001',
        projectSeq: 1,
        projectId: 'proj-25',
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-25',
        conversationId: 'codex:thr-dur-1',
        engine: 'codex',
        title: 'Dur Archive Codex',
        runState: 'RUN_STATE_IDLE',
        archived: false,
        codex: { runDir: ev1.runDir, eventsFile: ev1.eventsFile, turnSeq: 1, exitedTurnSeq: 1 },
        createdAt: '2026-11-29T03:00:00.000Z',
        updatedAt: '2026-11-29T03:00:09.000Z',
        lastCompletedAt: '2026-11-29T03:00:09.000Z',
      },
      'thr-dur-2': {
        threadId: 'thr-dur-2',
        localId: 'thr-002',
        projectSeq: 2,
        projectId: 'proj-25',
        workspacePath: env.repoDir,
        workspaceKey: scopeKey,
        coordinatorId: 'conv-coord-25',
        conversationId: 'codex:thr-dur-2',
        engine: 'codex',
        title: 'Dur Cancel Codex',
        runState: 'RUN_STATE_RUNNING',
        duration: {
          totalMs: 4_000,
          completedMs: 0,
          currentTurnMs: 4_000,
          activeRunStartedAt: Date.parse('2026-11-29T03:10:00.000Z'),
          turns: 1,
          source: 'codex-events',
        },
        archived: false,
        codex: { runDir: ev2.runDir, eventsFile: ev2.eventsFile, turnSeq: 1 },
        createdAt: '2026-11-29T03:10:00.000Z',
        updatedAt: '2026-11-29T03:10:01.000Z',
      },
    },
    decisions: {},
  };
  seedSqliteRegistry(env.stateDir, reg);

  const script = `
    import { pathToFileURL } from 'node:url';
    const store = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href)});
    const msgs1 = await store.getThreadMessages({
      threadId: 'thr-dur-1',
      workspacePath: ${JSON.stringify(env.repoDir)},
      coordinatorId: 'conv-coord-25',
    });
    const arch1 = await store.archiveThread('thr-dur-1', {
      workspacePath: ${JSON.stringify(env.repoDir)},
      coordinatorId: 'conv-coord-25',
      removeWorktree: false,
    });
    const cancel2 = await store.cancelThread(
      {
        threadId: 'thr-dur-2',
        workspacePath: ${JSON.stringify(env.repoDir)},
        coordinatorId: 'conv-coord-25',
      },
      {
        now: () => '2026-11-29T03:10:15.000Z',
      },
    );
    console.log(JSON.stringify({ msgs1Dur: msgs1.thread?.duration, arch1Dur: arch1.thread?.duration, cancel2Dur: cancel2.thread?.duration }));
  `;

  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      },
      { tempRoot: env.root },
    ),
    maxBuffer: 4 * 1024 * 1024,
  });

  const out = JSON.parse(stdout.trim());
  assert.equal(out.msgs1Dur?.totalMs, 9_000);
  assert.equal(out.msgs1Dur?.source, 'codex-events');
  assert.equal(out.arch1Dur?.totalMs, 9_000);
  assert.equal(out.arch1Dur?.activeRunStartedAt, null);
  assert.equal(out.cancel2Dur?.totalMs, 15_000);
  assert.equal(out.cancel2Dur?.activeRunStartedAt, null);

  // Verify UI / Skill / Rule coexistence & strict hygiene
  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'index.html'), 'utf8');
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'app.js'), 'utf8');
  const themeCss = readFileSync(join(REPO_ROOT, 'sidecars', 'threads', 'theme.css'), 'utf8');
  const skillMd = readFileSync(join(REPO_ROOT, 'skills', 'coord', 'SKILL.md'), 'utf8');
  for (const id of [
    'pt-modal-batch-list',
    'archived-filter-bar',
    'update-reload-banner',
    'f-engine-field',
    'settings-codex-card',
    'desc-codex-sandbox',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing #${id} in index.html`);
  }
  assert.ok(appJs.includes('btn-batch-archive-worktrees'));
  assert.ok(appJs.includes('supportsBatchArchiveWorktrees'));
  assert.ok(appJs.includes('supportsCodexEngine'));
  assert.ok(appJs.includes('hasPendingCleanupWorktree'));
  assert.ok(appJs.includes('split_legacy_topic'));
  assert.ok(themeCss.includes('.archived-filter-bar'));
  assert.ok(themeCss.includes('.codex-card'));
  assert.ok(skillMd.includes('[BOARD_ACTION]'));
  assert.ok(skillMd.includes('engine: "codex"'));
});
