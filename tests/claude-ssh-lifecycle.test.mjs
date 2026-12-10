import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  claimInFlightLockInDb,
  closeStoreDb,
  openStoreDb,
  queryActiveInFlightLockInDb,
} from '../lib/db.mjs';
import { buildClaudeStreamJsonUserMessage, resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { createClaudeEngineAdapter } from '../lib/engines/claude-engine.mjs';
import {
  appendClaudeHostEvent,
  getClaudeEventsPath,
  peekClaudeLiveActivity,
  reduceClaudeEvents,
  resetClaudeEventsCache,
  resolveClaudeToolFilePath,
} from '../lib/engines/claude-events.mjs';
import { resetClaudeSshProbeCache } from '../lib/engines/claude-ssh.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  cancelThread,
  dispatchThread,
  loadRegistry,
  manageTasks,
  maybeScheduleAutoDossierRefresh,
  normalizeKey,
  releaseClaudeSshSerialLock,
  saveRegistry,
  saveSettings,
  saveSettingsWithFastResponse,
  sendThreadMessage,
  syncThreads,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function unwrapExecShC(wrappedCmd) {
  if (typeof wrappedCmd === 'string' && wrappedCmd.startsWith("exec /bin/sh -c '") && wrappedCmd.endsWith("'")) {
    return wrappedCmd.slice("exec /bin/sh -c '".length, -1).replace(/'\\''/g, "'");
  }
  return String(wrappedCmd || '');
}

function makeEnv(t, prefix = 'pt-ssh-life-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const claudeDir = join(tempRoot, '.claude');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CLAUDE_CONFIG_DIR',
  ];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;

  closeStoreDb();
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetClaudeProbeCache();
  resetClaudeSshProbeCache();
  resetClaudeEventsCache();

  t.after(() => {
    closeStoreDb();
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetClaudeProbeCache();
    resetClaudeSshProbeCache();
    resetClaudeEventsCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, claudeDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# SSH Test\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'index.mjs'), 'export const hello = "world";\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  try {
    execFileSync('git', ['branch', '-M', 'dev'], { cwd: repoDir, stdio: 'ignore' });
  } catch {
    // Fallback if already dev
  }
}

function createFakeSshExe(dir, name = process.platform === 'win32' ? 'mock-ssh.exe' : 'mock-ssh') {
  const exePath = join(dir, name);
  writeFileSync(exePath, 'stub', 'utf8');
  return exePath;
}

test('stdin_review forbids Worktree & images (400 zero side-effect), trims stateless follow-ups, and enforces cross-process serial lock (409) with dead-PID self-healing', async (t) => {
  const env = makeEnv(t, 'pt-ssh-stdin-');
  const repoDir = join(env.tempRoot, 'repo-stdin');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);

  const mockSshExe = createFakeSshExe(env.tempRoot);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-ssh-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] SshStdin',
    directiveVersion: 24,
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'stdin_review',
        host: 'dev@review-vm',
        sshBinaryPath: mockSshExe,
        remoteBinaryPath: '~/.local/bin/claude',
        remoteCwd: '/tmp',
        maxPayloadBytes: 900,
      },
    },
  });

  // Track live mocked spawns
  const alivePids = new Set();
  const spawnLog = [];
  let nextPid = 61001;
  const mockSpawnTurn = ({ spawnTarget, args, cwd, promptText, eventsFilePath, onExit }) => {
    const pid = nextPid++;
    alivePids.add(pid);
    const wrappedRemoteCmd = args[args.length - 1] || '';
    const innerRemoteCmd = unwrapExecShC(wrappedRemoteCmd);
    assert.ok(wrappedRemoteCmd.startsWith("exec /bin/sh -c '"), 'SSH turn command must wrap /bin/sh -c');
    const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(innerRemoteCmd);
    const runToken = tokMatch ? tokMatch[1] : 'mocktoken1234';
    spawnLog.push({ pid, spawnTarget, args, wrappedRemoteCmd, innerRemoteCmd, cwd, promptText, eventsFilePath, runToken, onExit });
    appendClaudeHostEvent(eventsFilePath, {
      type: 'pt.ssh_meta',
      remotePid: 9000 + pid,
      runToken,
    });
    return {
      pid,
      pidStartedAt: new Date().toISOString(),
      spawnCommand: `${spawnTarget.command} ...`,
    };
  };

  const claudeDeps = {
    resolveSshExecutable: ({ configuredPath }) => ({
      found: true,
      binaryPath: configuredPath || mockSshExe,
      source: 'configured',
      spawnTarget: { command: configuredPath || mockSshExe, prefixArgs: [], resolvedType: 'native' },
    }),
    spawnClaudeTurn: mockSpawnTurn,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killRemoteClaudeProcess: async () => ({ ok: true, killed: true, status: 'killed' }),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true };
    },
  };

  // 1. Auto dossier refresh MUST refuse without dispatching when readonly=claude + transport=ssh
  const taskRes = await manageTasks({
    action: 'create',
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    title: 'SSH Feature',
  });
  const dossierSkip = await maybeScheduleAutoDossierRefresh({
    scopeKey: key,
    taskKey: taskRes.task.taskKey,
    reason: 'thread_completed',
  });
  assert.equal(dossierSkip.scheduled, false);
  assert.equal(dossierSkip.reason, 'claude_ssh_auto_refresh_forbidden');

  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-ssh-1',
        title: 'Direct Dossier Refresh',
        taskPrompt: 'refresh',
        createWorktree: false,
        engine: 'claude',
        purpose: 'task_dossier_refresh',
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_auto_refresh_forbidden',
  );

  // 2. stdin_review with createWorktree: true MUST fail 400 with ZERO filesystem, branch, lock, or registry side-effects
  const wtRootBefore = join(dirname(repoDir), '.worktrees', 'repo-stdin');
  const memFileBefore = join(repoDir, '.agents', 'rules', 'project-memory.md');
  assert.equal(existsSync(wtRootBefore), false);
  assert.equal(existsSync(memFileBefore), false);

  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-ssh-1',
        title: 'Illegal Worktree Review',
        taskPrompt: 'Review codebase.',
        createWorktree: true,
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_stdin_review_worktree_forbidden',
  );
  assert.equal(existsSync(wtRootBefore), false, 'Zero worktree dir created on 400 rejection');
  assert.equal(existsSync(memFileBefore), false, 'Zero project-memory written on 400 rejection');
  assert.equal(Object.keys(loadRegistry({ bypassCache: true }).threads).length, 0);
  assert.equal(spawnLog.length, 0);

  // 3. Clean stdin_review dispatch with reviewContext.files works & captures pt.ssh_meta silently
  const thr1 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    threadType: 'review',
    createWorktree: false,
    title: 'Isolated Review',
    taskPrompt: 'Check src/index.mjs for correctness.',
    reviewContext: { mode: 'files', files: ['src/index.mjs'] },
    rawPromptMode: true,
    claudeDeps,
  });
  assert.equal(thr1.claude.transport, 'ssh');
  assert.equal(thr1.claude.ssh.mode, 'stdin_review');
  assert.equal(thr1.claude.isWorktree, false);
  assert.equal(thr1.claude.ephemeral, true);
  assert.equal(spawnLog.length, 1);
  assert.match(spawnLog[0].promptText, /export const hello = "world";/);
  assert.equal(spawnLog[0].args.includes('--bare'), false);

  const act1 = peekClaudeLiveActivity(thr1, { overrideEventsPath: getClaudeEventsPath(thr1) });
  assert.equal(act1.sshRemotePid, 9000 + thr1.claude.pid);
  assert.equal(act1.sshRunToken, spawnLog[0].runToken);

  // 4. Concurrent dispatch to SAME host (case-insensitive hostname) is blocked with 409 claude_ssh_serial_busy
  saveSettings({
    scope: 'global',
    claude: { ssh: { host: 'dev@REVIEW-VM', port: null } },
  });
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-ssh-1',
        threadType: 'review',
        createWorktree: false,
        title: 'Concurrent Review Blocked',
        taskPrompt: 'Second turn.',
        claudeDeps,
      }),
    (err) => err.statusCode === 409 && err.code === 'claude_ssh_serial_busy',
  );

  // 5. Simulate process crash (owner PID dies WITHOUT firing exit callback) -> next dispatch self-heals immediately!
  alivePids.delete(thr1.claude.pid);
  saveSettings({
    scope: 'global',
    claude: { ssh: { host: 'dev@review-vm', port: null } },
  });
  const thr2 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    threadType: 'review',
    createWorktree: false,
    title: 'Self-Healed After Crash',
    taskPrompt: 'New review.',
    rawPromptMode: true,
    claudeDeps,
  });
  assert.equal(spawnLog.length, 2);

  // Finish Turn 1 of thr2 via exit callback -> lock releases
  const turn2Spawn = spawnLog[1];
  appendClaudeHostEvent(turn2Spawn.eventsFilePath, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Looks clean with zero issues.',
    session_id: '22222222-1111-1111-1111-111111111111',
  });
  alivePids.delete(turn2Spawn.pid);
  await turn2Spawn.onExit({ code: 0, signal: '' });
  assert.equal(
    queryActiveInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: thr2.claude.ssh.serialLockKey,
    }),
    null,
  );

  // Also test stale dead-PID lock row seeded directly in in_flight_locks -> self-heals cleanly
  claimInFlightLockInDb(openStoreDb(), {
    lockKind: 'claude_ssh_serial',
    lockKey: 'dev@review-vm:default',
    ownerPid: 999997,
    claimToken: 'dead-tok',
    state: 'active',
    nowMs: Date.now(),
    ttlMs: 60_000,
  });
  const thr3 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    threadType: 'review',
    createWorktree: false,
    title: 'Self-Healed Dead DB PID',
    taskPrompt: 'Direct DB dead PID test.',
    rawPromptMode: true,
    claudeDeps,
  });
  alivePids.delete(spawnLog[2].pid);
  await spawnLog[2].onExit({ code: 0, signal: '' });
  void thr3;

  // 6. Follow-up with image in stdin_review fails 400; text + workspace_file runs stateless without --resume & trims to maxPayloadBytes
  const validPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: thr2.threadId,
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-ssh-1',
        message: 'Check this screenshot.',
        attachments: [{ kind: 'image', dataBase64: validPngB64, mimeType: 'image/png', name: 'shot.png' }],
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_stdin_review_images_forbidden',
  );

  const followRes = await sendThreadMessage({
    threadId: thr2.threadId,
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    message: 'Check Follow-up.',
    attachments: [{ kind: 'workspace_file', path: 'src/index.mjs' }],
    claudeDeps,
  });
  assert.equal(followRes.ok, true);
  assert.equal(spawnLog.length, 4);
  const followSpawn = spawnLog[3];
  assert.equal(followSpawn.args[followSpawn.args.length - 1].includes('--resume'), false);
  assert.equal(followSpawn.args[followSpawn.args.length - 1].includes('--no-session-persistence'), true);
  assert.match(followSpawn.promptText, /export const hello = "world";/);
  assert.match(followSpawn.promptText, /Check Follow-up\./);
  assert.ok(Buffer.byteLength(followSpawn.promptText, 'utf8') <= 900);

  // Finish Turn 2 of thr2 so we can test empty-token P3-3 guard & P2-3 re-pack/redaction cleanly
  alivePids.delete(followSpawn.pid);
  await followSpawn.onExit({ code: 0, signal: '' });

  // 7. P3-3: releaseClaudeSshSerialLock refuses empty claimToken without deleting another holder's lock
  claimInFlightLockInDb(openStoreDb(), {
    lockKind: 'claude_ssh_serial',
    lockKey: 'dev@review-vm:default',
    ownerPid: process.pid,
    claimToken: 'holder-secret-tok',
    state: 'active',
    nowMs: Date.now(),
    ttlMs: 60_000,
  });
  assert.equal(
    releaseClaudeSshSerialLock({ hostKey: 'dev@review-vm:default', claimToken: '' }),
    false,
  );
  assert.ok(
    queryActiveInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: 'dev@review-vm:default',
    }),
    'Empty claimToken MUST NOT release an active serial lock',
  );
  assert.equal(
    releaseClaudeSshSerialLock({ hostKey: 'dev@review-vm:default', claimToken: 'holder-secret-tok' }),
    true,
  );

  // 8. P2-3: stdin_review dispatch with non-prompt_only reviewContext persists reviewContext,
  //    follow-up re-packs original reviewContext + redacts historical assistant secret examples without 400,
  //    while new secret in follow-up user input STILL fails closed with 400 claude_ssh_secret_detected.
  saveSettings({
    scope: 'global',
    claude: { ssh: { host: 'dev@review-vm', maxPayloadBytes: 4000 } },
  });
  const thrCtx = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    threadType: 'review',
    createWorktree: false,
    title: 'Review With Saved Context',
    taskPrompt: 'Audit src/index.mjs.',
    reviewContext: { mode: 'files', files: ['src/index.mjs'] },
    rawPromptMode: true,
    claudeDeps,
  });
  assert.deepEqual(thrCtx.claude.ssh.reviewContext, {
    mode: 'files',
    gitRange: '',
    files: ['src/index.mjs'],
    targetWorktreePath: '',
  });
  const ctxTurn1 = spawnLog[spawnLog.length - 1];
  const syntheticHistKey = `${'ghp_'}${'H1j2K3l4M5n6P7q8R9s0T1u2V3w4'}`;
  appendClaudeHostEvent(ctxTurn1.eventsFilePath, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: `Example warning: never hardcode ${'-----BEGIN '}${'RSA PRIVATE KEY-----'} or ${syntheticHistKey} or Bearer abcdef123456.`,
    session_id: '33333333-1111-1111-1111-111111111111',
  });
  alivePids.delete(ctxTurn1.pid);
  await ctxTurn1.onExit({ code: 0, signal: '' });

  const ctxFollow = await sendThreadMessage({
    threadId: thrCtx.threadId,
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ssh-1',
    message: 'Explain your finding on export const hello.',
    claudeDeps,
  });
  assert.equal(ctxFollow.ok, true);
  const ctxTurn2 = spawnLog[spawnLog.length - 1];
  assert.match(ctxTurn2.promptText, /Bundled Workspace Files \(files\)/);
  assert.match(ctxTurn2.promptText, /export const hello = "world";/);
  assert.equal(ctxTurn2.promptText.includes(syntheticHistKey), false);
  assert.match(ctxTurn2.promptText, /\[redacted-secret\]/);

  alivePids.delete(ctxTurn2.pid);
  await ctxTurn2.onExit({ code: 0, signal: '' });

  // New user follow-up containing a secret MUST still fail closed 400
  const freshSecret = `${'AKIA'}${'1122334455667788'}`;
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: thrCtx.threadId,
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-ssh-1',
        message: `Use ${freshSecret} here`,
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected',
  );
  assert.equal(
    queryActiveInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: thrCtx.claude.ssh.serialLockKey,
    }),
    null,
  );
});

test('remote_workspace prechecks sibling .worktrees mapping (400 zero worktree), supports 3-mode permissions, reverse fileUri mapping, --resume Base64 images, and 2-level anti-orphan cancel/race', async (t) => {
  const env = makeEnv(t, 'pt-ssh-rw-');
  const workspaceParent = join(env.tempRoot, 'projects');
  const repoDir = join(workspaceParent, 'app-repo');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);
  const mockSshExe = createFakeSshExe(env.tempRoot);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-rw',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] RemoteWs',
    directiveVersion: 24,
  };
  saveRegistry(reg);

  // Mapping covers repoDir only (misses sibling .worktrees/app-repo!) -> Worktree dispatch MUST fail 400 BEFORE creating worktree/branch
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      worktreePermissionMode: 'acceptEdits',
      ssh: {
        mode: 'remote_workspace',
        host: 'dev@dev-box',
        sshBinaryPath: mockSshExe,
        pathMappings: [{ localPrefix: repoDir, remotePrefix: '/home/dev/app-repo' }],
      },
    },
  });

  const alivePids = new Set();
  const spawns = [];
  const killEvents = [];
  let nextPid = 71001;
  const sessionUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  const claudeDeps = {
    resolveSshExecutable: ({ configuredPath }) => ({
      found: true,
      binaryPath: configuredPath || mockSshExe,
      source: 'configured',
      spawnTarget: { command: configuredPath || mockSshExe, prefixArgs: [], resolvedType: 'native' },
    }),
    spawnClaudeTurn: ({ args, cwd, promptText, images, inputFormat, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const remoteCmd = unwrapExecShC(args[args.length - 1] || '');
      const runToken = (/APT_SSH_RUN_TOKEN='([^']+)'/.exec(remoteCmd) || [])[1] || '';
      const entry = {
        pid,
        remoteCmd,
        cwd,
        promptText,
        images: images || [],
        inputFormat: inputFormat || '',
        eventsFilePath,
        runToken,
        onExit,
      };
      spawns.push(entry);
      return { pid, pidStartedAt: new Date().toISOString(), spawnCommand: `${mockSshExe} ...` };
    },
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killRemoteClaudeProcess: async (opts) => {
      killEvents.push({ type: 'remote', remotePid: opts.remotePid, runToken: opts.runToken });
      return { ok: true, killed: true, status: 'killed' };
    },
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      killEvents.push({ type: 'local', pid });
      return { killed: true };
    },
  };

  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: 'conv-coord-rw',
        title: 'Unmapped Sibling Worktree',
        taskPrompt: 'Edit file.',
        createWorktree: true,
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_path_unmapped',
  );
  assert.equal(existsSync(join(workspaceParent, '.worktrees', 'app-repo')), false);
  assert.equal(spawns.length, 0);

  // Now map parent directory so BOTH main repo and sibling .worktrees/app-repo map cleanly!
  saveSettings({
    scope: 'global',
    claude: {
      ssh: {
        mode: 'remote_workspace',
        host: 'dev@dev-box',
        sshBinaryPath: mockSshExe,
        pathMappings: [{ localPrefix: workspaceParent, remotePrefix: '/home/dev/projects' }],
      },
    },
  });

  const thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-rw',
    title: 'Implement Feature Remote',
    taskPrompt: 'Update src/index.mjs.',
    createWorktree: true,
    rawPromptMode: true,
    claudeDeps,
  });
  assert.equal(thr.claude.permissionMode, 'acceptEdits');
  assert.equal(thr.claude.ssh.mode, 'remote_workspace');
  assert.match(thr.claude.ssh.remoteWorkDir, /^\/home\/dev\/projects\/\.worktrees\/app-repo\//);
  assert.match(spawns[0].remoteCmd, /--permission-mode' 'acceptEdits'/);
  assert.equal(spawns[0].remoteCmd.includes('--bare'), false);

  // Emit remote Edit tool event with remote POSIX path & verify reverse local mapping + no pt.ssh_meta bubble!
  const remoteEditedPath = `${thr.claude.ssh.remoteWorkDir}/src/index.mjs`;
  const expectedLocalEditedPath = join(thr.worktreePath, 'src', 'index.mjs');
  const expectedFileUri = pathToFileURL(expectedLocalEditedPath).href;
  const mappedResolved = resolveClaudeToolFilePath(remoteEditedPath, {
    baseWorkDir: thr.worktreePath,
    transport: 'ssh',
    sshMode: 'remote_workspace',
    sshRemoteWorkDir: thr.claude.ssh.remoteWorkDir,
  });
  assert.equal(mappedResolved.path.toLowerCase(), expectedLocalEditedPath.toLowerCase());
  assert.equal(mappedResolved.fileUri.toLowerCase(), expectedFileUri.toLowerCase());

  appendClaudeHostEvent(spawns[0].eventsFilePath, {
    type: 'pt.ssh_meta',
    remotePid: 77889,
    runToken: spawns[0].runToken,
  });
  appendClaudeHostEvent(spawns[0].eventsFilePath, {
    type: 'system',
    subtype: 'init',
    session_id: sessionUuid,
  });
  appendClaudeHostEvent(spawns[0].eventsFilePath, {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: remoteEditedPath } },
      ],
    },
  });
  appendClaudeHostEvent(spawns[0].eventsFilePath, {
    type: 'result',
    subtype: 'success',
    is_error: false,
    session_id: sessionUuid,
    result: 'Updated src/index.mjs cleanly.',
  });

  const reduced = reduceClaudeEvents(
    [
      { type: 'pt.turn_input', turn: 1, text: 'Update src/index.mjs.' },
      { type: 'pt.ssh_meta', remotePid: 77889, runToken: spawns[0].runToken },
      {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Edit', input: { file_path: remoteEditedPath } }] },
      },
      { type: 'result', subtype: 'success', is_error: false, session_id: sessionUuid, result: 'Done' },
    ],
    { thread: thr },
  );
  assert.equal(reduced.sshRemotePid, 77889);
  assert.equal(reduced.items.some((s) => JSON.stringify(s).includes('pt.ssh_meta')), false);
  const allEntries = reduced.items.flatMap((it) => [
    it,
    ...(Array.isArray(it.entries) ? it.entries : []),
  ]);
  const editEntry = allEntries.find((e) => e?.kind === 'tool' && e?.name === 'Edit');
  assert.equal(editEntry?.fileUri?.toLowerCase(), expectedFileUri.toLowerCase());
  assert.equal(editEntry?.files?.[0]?.path?.toLowerCase(), expectedLocalEditedPath.toLowerCase());

  alivePids.delete(spawns[0].pid);
  await spawns[0].onExit({ code: 0, signal: '' });

  // Follow-up with image triggers --resume + --input-format stream-json Base64 stream payload
  const validPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await sendThreadMessage({
    threadId: thr.threadId,
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-rw',
    message: 'Verify UI screenshot.',
    attachments: [{ kind: 'image', dataBase64: validPngB64, mimeType: 'image/png', name: 'ui.png' }],
    claudeDeps,
  });
  assert.match(spawns[1].remoteCmd, /--resume' 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'/);
  assert.match(spawns[1].remoteCmd, /--input-format' 'stream-json'/);
  assert.equal(spawns[1].inputFormat, 'stream-json');
  assert.equal(spawns[1].images.length, 1);
  const streamLine = buildClaudeStreamJsonUserMessage({
    text: spawns[1].promptText,
    images: spawns[1].images,
  });
  const streamUserMsg = JSON.parse(streamLine.trim());
  assert.equal(streamUserMsg.type, 'user');
  assert.ok(streamUserMsg.message.content.some((b) => b.type === 'image' && b.source?.type === 'base64'));

  // Test 200ms early handshake race: pt.ssh_meta arrives 80ms AFTER cancelThread is called -> BOTH remote & local kill execute!
  setTimeout(() => {
    appendClaudeHostEvent(spawns[1].eventsFilePath, {
      type: 'pt.ssh_meta',
      remotePid: 88991,
      runToken: spawns[1].runToken,
    });
  }, 80);

  const cancelRes = await cancelThread(
    {
      threadId: thr.threadId,
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-rw',
    },
    {
      claudeDeps,
      killClaudeProcessTree: claudeDeps.killClaudeProcessTree,
    },
  );
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.canceled, true);
  assert.ok(killEvents.some((e) => e.type === 'remote' && e.remotePid === 88991 && e.runToken === spawns[1].runToken));
  assert.ok(killEvents.some((e) => e.type === 'local' && e.pid === spawns[1].pid));
  assert.equal(
    queryActiveInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: thr.claude.ssh.serialLockKey,
    }),
    null,
  );

  await archiveThread(thr.threadId, {
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-rw',
    removeWorktree: true,
    deleteBranch: true,
    claudeDeps,
  });
});

test('Settings fail-closed 400 guards, selective reset, archiveCleanup remote kill, and MCP dispatch_thread(reviewContext)', async (t) => {
  const env = makeEnv(t, 'pt-ssh-set-');
  const repoDir = join(env.tempRoot, 'mcp-repo');
  initGitRepo(repoDir);
  const key = normalizeKey(repoDir);
  const mockSshExe = createFakeSshExe(env.tempRoot);

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-mcp',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] McpSsh',
    directiveVersion: 24,
  };
  saveRegistry(reg);

  // 1. Settings fail-closed 400 on empty SSH host or stdin_review + serialOnly: false
  const emptyHostSave = await saveSettingsWithFastResponse({
    scope: 'global',
    claude: { transport: 'ssh', ssh: { mode: 'stdin_review', host: '' } },
  });
  assert.equal(emptyHostSave.ok, false);
  assert.equal(emptyHostSave.statusCode, 400);

  const nonSerialSave = await saveSettingsWithFastResponse({
    scope: 'global',
    claude: { transport: 'ssh', ssh: { mode: 'stdin_review', host: 'box', serialOnly: false } },
  });
  assert.equal(nonSerialSave.ok, false);
  assert.equal(nonSerialSave.statusCode, 400);

  // Valid global save + claude_runtime selective reset preserves non-runtime fields cleanly
  const okSave = await saveSettingsWithFastResponse({
    scope: 'global',
    defaultEngines: { review: 'claude' },
    claude: {
      transport: 'ssh',
      worktreePermissionMode: 'auto',
      ssh: { mode: 'stdin_review', host: 'dev@work-vm', sshBinaryPath: mockSshExe },
    },
  });
  assert.equal(okSave.ok, true);
  assert.equal(okSave.settings.claude.transport, 'ssh');

  const rtReset = await saveSettingsWithFastResponse({
    scope: 'global',
    section: 'claude_runtime',
    reset: true,
  });
  assert.equal(rtReset.ok, true);
  assert.equal(rtReset.settings.claude.transport, 'local');
  assert.equal(rtReset.settings.defaultEngines.review, 'claude');

  // Verify syncThreads releases stale SSH serial lock when an SSH thread transitions to IDLE without firing onExit
  claimInFlightLockInDb(openStoreDb(), {
    lockKind: 'claude_ssh_serial',
    lockKey: 'dev@work-vm:default',
    ownerPid: process.pid,
    claimToken: 'sync-release-tok',
    state: 'active',
    nowMs: Date.now(),
    ttlMs: 60_000,
  });
  const deadSyncReg = loadRegistry({ bypassCache: true });
  deadSyncReg.threads['thr-sync-dead-ssh'] = {
    threadId: 'thr-sync-dead-ssh',
    projectSeq: 99,
    localId: '#99',
    conversationId: 'claude:thr-sync-dead-ssh',
    coordinatorId: 'conv-coord-mcp',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    engine: 'claude',
    title: 'Dead SSH Sync Release',
    runState: 'RUN_STATE_RUNNING',
    bucket: 'working',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    claude: {
      pid: 999996,
      turnSeq: 1,
      transport: 'ssh',
      ssh: {
        mode: 'stdin_review',
        host: 'dev@work-vm',
        hostKey: 'dev@work-vm:default',
        serialLockKey: 'dev@work-vm:default',
        serialLockToken: 'sync-release-tok',
      },
    },
  };
  saveRegistry(deadSyncReg);
  await syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-mcp', skipGitInspect: true });
  assert.equal(
    queryActiveInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: 'dev@work-vm:default',
    }),
    null,
  );

  // Re-enable valid SSH for archiveCleanup + MCP test
  saveSettings({
    scope: 'global',
    defaultEngines: { review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: { mode: 'stdin_review', host: 'dev@work-vm', sshBinaryPath: mockSshExe },
    },
  });

  // 2. archiveCleanup invokes remote kill + local tree kill directly when running thread archived
  let remoteKilledOnArchive = false;
  let localKilledOnArchive = false;
  const aliveSet = new Set([95001]);
  const adapter = createClaudeEngineAdapter({
    killRemoteClaudeProcess: async ({ remotePid, runToken }) => {
      if (remotePid === 88555 && runToken === 'tok_archive_1234') {
        remoteKilledOnArchive = true;
      }
      return { ok: true, killed: true, status: 'killed' };
    },
    killClaudeProcessTree: async (pid) => {
      if (pid === 95001) localKilledOnArchive = true;
      aliveSet.delete(pid);
      return { killed: true };
    },
    isPidAlive: (pid) => aliveSet.has(Number(pid)),
  });
  const fakeArchThread = {
    threadId: 'thr-arch-ssh',
    runState: 'RUN_STATE_RUNNING',
    claude: {
      pid: 95001,
      turnSeq: 1,
      transport: 'ssh',
      ssh: {
        host: 'dev@work-vm',
        sshBinaryPath: mockSshExe,
        remotePid: 88555,
        runToken: 'tok_archive_1234',
      },
    },
  };
  const archRes = await adapter.archiveCleanup(fakeArchThread);
  assert.equal(archRes.killed, true);
  assert.equal(remoteKilledOnArchive, true);
  assert.equal(localKilledOnArchive, true);

  // 3. MCP server tools/list exposes reviewContext & dispatch_thread rejects stdin_review + createWorktree: true
  const rpcRes = spawnSync(process.execPath, ['mcp/server.mjs'], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      },
      { tempRoot: env.tempRoot },
    ),
    input:
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n` +
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'dispatch_thread',
          arguments: {
            workspacePath: repoDir,
            coordinatorId: 'conv-coord-mcp',
            title: 'Bad SSH Worktree via MCP',
            taskPrompt: 'Should fail cleanly.',
            createWorktree: true,
            engine: 'claude',
            reviewContext: { mode: 'prompt_only' },
          },
        },
      })}\n`,
    encoding: 'utf8',
  });
  assert.equal(rpcRes.status, 0, rpcRes.stderr);
  const msgs = rpcRes.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const dispatchTool = msgs.find((m) => m.id === 2)?.result?.tools?.find((x) => x.name === 'dispatch_thread');
  assert.ok(dispatchTool?.inputSchema?.properties?.reviewContext);
  assert.deepEqual(dispatchTool.inputSchema.properties.reviewContext.properties.mode.enum, [
    'prompt_only',
    'unstaged',
    'staged',
    'head',
    'range',
    'files',
  ]);
  assert.equal(
    dispatchTool.inputSchema.properties.reviewContext.properties.targetWorktreePath.type,
    'string',
  );
  const callRes = msgs.find((m) => m.id === 3)?.result;
  assert.equal(callRes?.isError, true);
  assert.match(callRes?.content?.[0]?.text || '', /stdin_review/);

  // 4. P3-7 & P2-2: cleanupClaudeSshProcess prioritizes host thread.claude.ssh.runToken over events.jsonl,
  //    and cancelThread retains serial lock & surfaces warning on remote token_mismatch!
  const remoteKillTokensSeen = [];
  let cancelMode = 'ok';
  const raceAlive = new Set([98001, 98002]);
  const cancelTestDeps = {
    resolveSshExecutable: () => ({
      found: true,
      binaryPath: mockSshExe,
      source: 'configured',
      spawnTarget: { command: mockSshExe, prefixArgs: [], resolvedType: 'native' },
    }),
    spawnClaudeTurn: ({ args, eventsFilePath }) => {
      const pid = cancelMode === 'token_mismatch' ? 98002 : 98001;
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tok = (/APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner) || [])[1] || '';
      // Inject a mismatched event runToken in events.jsonl to prove host ssh.runToken wins (P3-7)
      appendClaudeHostEvent(eventsFilePath, {
        type: 'pt.ssh_meta',
        remotePid: 77700 + (pid % 10),
        runToken: 'stale_or_tampered_ev_tok',
      });
      return { pid, pidStartedAt: new Date().toISOString(), spawnCommand: mockSshExe, _tok: tok };
    },
    isPidAlive: (pid) => raceAlive.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      raceAlive.delete(Number(pid));
      return { killed: true };
    },
    killRemoteClaudeProcess: async ({ runToken }) => {
      remoteKillTokensSeen.push(runToken);
      if (cancelMode === 'token_mismatch') {
        return {
          ok: false,
          killed: false,
          alreadyExited: false,
          verified: false,
          pidMismatch: true,
          status: 'token_mismatch',
          reason: 'token_mismatch',
          error: 'Remote PID 77702 did not match expected APT_SSH_RUN_TOKEN.',
        };
      }
      return { ok: true, killed: true, alreadyExited: false, verified: true, status: 'killed' };
    },
  };

  saveSettings({
    scope: 'global',
    defaultEngines: { review: 'claude' },
    claude: { transport: 'ssh', ssh: { mode: 'stdin_review', host: 'dev@cancel-vm', sshBinaryPath: mockSshExe } },
  });
  const thrTok = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-mcp',
    threadType: 'review',
    createWorktree: false,
    title: 'RunToken Priority Cancel',
    taskPrompt: 'Test token priority.',
    rawPromptMode: true,
    claudeDeps: cancelTestDeps,
  });
  const cancelOk = await cancelThread(
    { threadId: thrTok.threadId, workspacePath: repoDir, coordinatorId: 'conv-coord-mcp' },
    { claudeDeps: cancelTestDeps, killClaudeProcessTree: cancelTestDeps.killClaudeProcessTree },
  );
  assert.equal(cancelOk.ok, true);
  assert.equal(remoteKillTokensSeen[0], thrTok.claude.ssh.runToken);
  assert.notEqual(remoteKillTokensSeen[0], 'stale_or_tampered_ev_tok');

  cancelMode = 'token_mismatch';
  const thrMismatch = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-mcp',
    threadType: 'review',
    createWorktree: false,
    title: 'Token Mismatch Retain Lock',
    taskPrompt: 'Test token mismatch warning.',
    rawPromptMode: true,
    claudeDeps: cancelTestDeps,
  });
  const cancelMismatch = await cancelThread(
    { threadId: thrMismatch.threadId, workspacePath: repoDir, coordinatorId: 'conv-coord-mcp' },
    { claudeDeps: cancelTestDeps, killClaudeProcessTree: cancelTestDeps.killClaudeProcessTree },
  );
  assert.equal(cancelMismatch.ok, true);
  assert.equal(cancelMismatch.remoteVerificationFailed, true);
  assert.equal(cancelMismatch.remoteKillReason, 'token_mismatch');
  assert.match(cancelMismatch.warning || '', /APT_SSH_RUN_TOKEN/);
  assert.ok(
    queryActiveInFlightLockInDb(openStoreDb(), {
      lockKind: 'claude_ssh_serial',
      lockKey: thrMismatch.claude.ssh.serialLockKey,
    }),
    'Serial lock MUST stay held when remote PID verification reports token_mismatch',
  );
});
