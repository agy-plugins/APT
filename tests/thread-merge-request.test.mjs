import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import { closeStoreDb, openStoreDb } from '../lib/db.mjs';
import { resetLsEndpointCache } from '../lib/ls-client.mjs';
import {
  buildBoardDecisions,
  buildCachedStateSnapshot,
  inspectWorktreeGit,
  invalidateWorktreeGitCache,
  loadRegistry,
  mutateRegistry,
  normalizeKey,
  requestWorktreeMergeToCoordinator,
  saveRegistry,
  syncThreads,
  validateMergeTargetBranchName,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = join(import.meta.dirname, '..');

function createTempEnv(t, prefix = 'pt-wt-merge-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  mkdirSync(stateDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'APT_STATE_SYNC_BUDGET_MS',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.APT_STATE_SYNC_BUDGET_MS;
  resetLsEndpointCache();
  resetTranscriptCaches();

  t.after(() => {
    closeStoreDb();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetLsEndpointCache();
    resetTranscriptCaches();
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function initGitRepo(dir, initialBranch = 'dev') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', initialBranch], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function commitFile(dir, relPath, content, message, offsetSec = 10) {
  writeFileSync(join(dir, relPath), content, 'utf8');
  execFileSync('git', ['add', relPath], { cwd: dir, stdio: 'ignore' });
  const iso = new Date(1700000000000 + offsetSec * 1000).toISOString();
  execFileSync('git', ['commit', '-m', message], {
    cwd: dir,
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
  });
}

function createFakeAgentApi(
  dir,
  { exitCode = 0, stderrText = '', delayMs = 0, failWhenProjectId = false } = {},
) {
  const captureFile = join(dir, 'agentapi-capture.json');
  const countFile = join(dir, 'agentapi-calls.log');
  const runnerScript = join(dir, 'fake-agentapi.mjs');
  writeFileSync(
    runnerScript,
    [
      'import { appendFileSync, writeFileSync } from "node:fs";',
      `const capturePath = ${JSON.stringify(captureFile)};`,
      `const countPath = ${JSON.stringify(countFile)};`,
      `const delay = ${Math.max(0, Number(delayMs) || 0)};`,
      `const failWithProj = ${Boolean(failWhenProjectId)};`,
      'const finish = () => {',
      '  const proj = process.env.ANTIGRAVITY_PROJECT_ID || "";',
      '  const rec = { argv: process.argv.slice(2), env: { projectId: proj } };',
      '  writeFileSync(capturePath, JSON.stringify(rec, null, 2), "utf8");',
      '  appendFileSync(countPath, JSON.stringify(rec) + "\\n", "utf8");',
      '  if (failWithProj && proj) { process.stderr.write("projectId mismatch"); process.exit(1); }',
      stderrText ? `  process.stderr.write(${JSON.stringify(stderrText)});` : '',
      `  process.exit(${Number(exitCode) || 0});`,
      '};',
      'if (delay > 0) setTimeout(finish, delay); else finish();',
    ].join('\n'),
    'utf8',
  );

  let exePath;
  if (process.platform === 'win32') {
    exePath = join(dir, 'agentapi.cmd');
    writeFileSync(
      exePath,
      `@echo off\r\n"${process.execPath}" "${runnerScript}" %*\r\n`,
      'utf8',
    );
  } else {
    exePath = join(dir, 'agentapi');
    writeFileSync(
      exePath,
      `#!/usr/bin/env sh\nexec "${process.execPath}" "${runnerScript}" "$@"\n`,
      'utf8',
    );
    execFileSync('chmod', ['+x', exePath]);
  }
  return { exePath, captureFile, countFile };
}

function startMockLsServer(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let rawBody = '';
    req.on('data', (chunk) => {
      rawBody += chunk;
    });
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        parsed = {};
      }
      requests.push({ method: req.method, url: req.url, body: parsed });
      handler(req, res, parsed, requests);
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-wt-merge-test';
      resetLsEndpointCache();
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({ address, requests });
    });
  });
}

async function startSidecarHttpServer(
  t,
  { tempRoot, geminiDir, appDataDir, lsAddress = '', agentApiExe = '', syncBudgetMs = 7000 } = {},
) {
  const sdkStub = join(tempRoot, 'sdk-merge-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) {
    this.__isStubResponse = true;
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

  const loader = join(tempRoot, 'sdk-merge-loader.mjs');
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

  const driver = join(tempRoot, 'sidecar-merge-driver.mjs');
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
  const samePathRoutes = routes.filter((r) => r.path === u.pathname);
  if (samePathRoutes.length === 0) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 404, error: 'Not Found' }));
    return;
  }
  const route = samePathRoutes.find((r) => r.method === method);
  if (!route) {
    const allow = [...new Set(samePathRoutes.map((r) => r.method))].join(', ');
    res.statusCode = 405;
    res.setHeader('Allow', allow);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, statusCode: 405, error: 'Method Not Allowed' }));
    return;
  }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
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
    cwd: REPO_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: 'csrf-wt-merge-test',
        ANTIGRAVITY_AGENTAPI_EXE: agentApiExe,
        PROJECT_THREADS_PLUGIN_ROOT: REPO_ROOT,
        APT_STATE_SYNC_BUDGET_MS: String(syncBudgetMs),
      },
      { tempRoot },
    ),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const port = await new Promise((resolveReady, rejectReady) => {
    let buf = '';
    const timer = setTimeout(() => rejectReady(new Error('Sidecar driver startup timeout')), 12000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const m = /READY (\d+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolveReady(Number(m[1]));
      }
    });
    child.stderr.on('data', (chunk) => {
      buf += chunk.toString('utf8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Sidecar driver exited early (${code}): ${buf}`));
    });
  });

  t.after(async () => {
    try {
      child.stdin.end();
    } catch {
      // Ignore stdin close error
    }
    try {
      child.kill('SIGTERM');
    } catch {
      // Ignore kill error
    }
    await new Promise((r) => setTimeout(r, 120));
  });

  return {
    port,
    async request(path, { method = 'GET', body = undefined } = {}) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        ...(body !== undefined
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(body),
            }
          : {}),
      });
      const json = await res.json();
      return { status: res.status, json };
    },
  };
}

function readAgentCalls(countFile) {
  if (!existsSync(countFile)) return [];
  return readFileSync(countFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function writeTranscriptEvents(appDataDir, convId, events) {
  const dir = join(appDataDir, 'conversations');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${convId}.jsonl`),
    events.map((e) => JSON.stringify(e)).join('\n') + '\n',
    'utf8',
  );
}

test('1. Clean committed worktree merge delivery + 3-locale self-contained [BOARD_MERGE_REQUEST] + projectId retry', async (t) => {
  const env = createTempEnv(t, 'pt-wtm-clean-');
  const { exePath, captureFile, countFile } = createFakeAgentApi(env.tempRoot, {
    failWhenProjectId: true,
  });
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const repoDir = join(env.tempRoot, 'repo-clean');
  initGitRepo(repoDir, 'dev');
  execFileSync('git', ['branch', 'main'], { cwd: repoDir, stdio: 'ignore' });
  const wtClean = join(env.tempRoot, 'wt-thr-001');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-feat', wtClean, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  commitFile(wtClean, 'feat-a.js', 'export const a = 1;\n', 'feat: step one', 10);
  commitFile(wtClean, 'feat-b.js', 'export const b = 2;\n', 'feat: step two', 20);

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-clean',
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-clean',
    defaultBranch: 'dev',
    title: '[Coordinator] Clean Project',
  };
  reg.threads['pt-clean-thr-001'] = {
    threadId: 'pt-clean-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-wt-clean',
    coordinatorId: 'conv-coord-clean',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtClean,
    branch: 'thread/thr-001-feat',
    baseRef: 'dev',
    title: 'Implement Feature\nSafeTitle',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    git: { exists: true, aheadCount: 2, dirtyCount: 0, merged: false, lastCommit: 'init' },
  };
  saveRegistry(reg);

  // zh-CN
  const resZhCn = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-clean',
    threadId: 'thr-001',
    targetBranch: 'dev',
    mergeStrategy: 'cherry-pick',
    note: '请先验证单测\n再线性摘取',
    locale: 'zh-CN',
  });
  assert.equal(resZhCn.ok, true, JSON.stringify(resZhCn));
  assert.equal(resZhCn.action, 'thread_worktree_merge_request');
  assert.equal(resZhCn.displayId, 'thr-001');
  assert.equal(resZhCn.sourceBranch, 'thread/thr-001-feat');
  assert.equal(resZhCn.targetBranch, 'dev');
  assert.equal(resZhCn.mergeStrategy, 'cherry-pick');
  assert.equal(resZhCn.dirtyCount, 0);
  assert.equal(resZhCn.aheadCount, 2);
  assert.ok(resZhCn.sentAt);

  // failWhenProjectId=true -> first call with proj-clean fails, second retries with ''
  const callsAfterCn = readAgentCalls(countFile);
  assert.equal(callsAfterCn.length, 2);
  assert.equal(callsAfterCn[0].env.projectId, 'proj-clean');
  assert.equal(callsAfterCn[1].env.projectId, '');

  const msgCn = JSON.parse(readFileSync(captureFile, 'utf8')).argv.join(' ');
  assert.match(msgCn, /\[BOARD_MERGE_REQUEST\]/);
  assert.match(msgCn, /thr-001/);
  assert.match(msgCn, /Implement Feature SafeTitle/);
  assert.match(msgCn, /thread\/thr-001-feat/);
  assert.match(msgCn, /\+2/);
  assert.match(msgCn, /dev/);
  assert.match(msgCn, /cherry-pick/);
  assert.match(msgCn, /> 请先验证单测/);
  assert.match(msgCn, /git push/);
  assert.match(msgCn, /archive_thread/);
  assert.match(msgCn, /dispatch_thread/);
  assert.doesNotMatch(msgCn, /pt-clean-thr-001/);
  assert.equal(msgCn.includes('\u00B7'), false);

  // zh-TW (switch strategy to bypass cooldown)
  const resZhTw = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-clean',
    threadId: '#1',
    targetBranch: 'dev',
    mergeStrategy: 'merge',
    locale: 'zh-TW',
  });
  assert.equal(resZhTw.ok, true);
  const msgTw = JSON.parse(readFileSync(captureFile, 'utf8')).argv.join(' ');
  assert.match(msgTw, /\[BOARD_MERGE_REQUEST\]/);
  assert.match(msgTw, /嚴禁自動執行.*git push/);
  assert.match(msgTw, /archive_thread/);
  assert.match(msgTw, /dispatch_thread/);
  assert.equal(msgTw.includes('\u00B7'), false);

  // en (switch targetBranch to main to bypass cooldown)
  const resEn = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-clean',
    threadId: 'pt-clean-thr-001',
    targetBranch: 'main',
    mergeStrategy: 'auto',
    locale: 'en',
  });
  assert.equal(resEn.ok, true);
  const msgEn = JSON.parse(readFileSync(captureFile, 'utf8')).argv.join(' ');
  assert.match(msgEn, /\[BOARD_MERGE_REQUEST\]/);
  assert.match(msgEn, /NEVER run.*git push/i);
  assert.match(msgEn, /archive_thread/);
  assert.match(msgEn, /dispatch_thread/);
  assert.equal(msgEn.includes('\u00B7'), false);
});

test('2. Dirty worktrees (0 commits + N dirty, and M commits + N dirty) & dirty main repo include inspect-and-commit step', async (t) => {
  const env = createTempEnv(t, 'pt-wtm-dirty-');
  const { exePath, captureFile } = createFakeAgentApi(env.tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const repoDir = join(env.tempRoot, 'repo-dirty');
  initGitRepo(repoDir, 'dev');
  execFileSync('git', ['branch', 'main'], { cwd: repoDir, stdio: 'ignore' });
  // Main repo has dirty file and is on `main` while targetBranch is `dev`
  execFileSync('git', ['checkout', 'main'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'main-wip.txt'), 'keep me safe\n', 'utf8');

  const wtZeroCommit = join(env.tempRoot, 'wt-zero-dirty');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-wip', wtZeroCommit, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  writeFileSync(join(wtZeroCommit, 'wip1.txt'), 'uncommitted 1\n', 'utf8');
  writeFileSync(join(wtZeroCommit, 'wip2.txt'), 'uncommitted 2\n', 'utf8');

  const wtMixed = join(env.tempRoot, 'wt-mixed-dirty');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-mixed', wtMixed, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  commitFile(wtMixed, 'committed.js', 'export const ok = 1;\n', 'feat: committed part', 15);
  writeFileSync(join(wtMixed, 'extra-dirty.js'), 'export const wip = 2;\n', 'utf8');

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-dirty',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Dirty Repo',
  };
  reg.threads['pt-dirty-thr-001'] = {
    threadId: 'pt-dirty-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-wt-zero',
    coordinatorId: 'conv-coord-dirty',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtZeroCommit,
    branch: 'thread/thr-001-wip',
    baseRef: 'dev',
    title: 'Zero Commit Dirty',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  reg.threads['pt-dirty-thr-002'] = {
    threadId: 'pt-dirty-thr-002',
    projectSeq: 2,
    localId: 'thr-002',
    displayId: 'thr-002',
    conversationId: 'conv-wt-mixed',
    coordinatorId: 'conv-coord-dirty',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtMixed,
    branch: 'thread/thr-002-mixed',
    baseRef: 'dev',
    title: 'Mixed Commit Dirty',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  // Case A: 0 commits + 2 dirty files
  const resZero = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-dirty',
    threadId: 'thr-001',
    targetBranch: 'dev',
    locale: 'zh-CN',
  });
  assert.equal(resZero.ok, true, JSON.stringify(resZero));
  assert.equal(resZero.aheadCount, 0);
  assert.equal(resZero.dirtyCount, 2);
  const msgZero = JSON.parse(readFileSync(captureFile, 'utf8')).argv.join(' ');
  assert.match(msgZero, /先在隔离 Worktree 内用.*git status.*git diff.*审查全部 2 处未提交改动/);
  assert.match(msgZero, /严禁丢弃未提交改动/);
  assert.match(msgZero, /主仓当前分支.*main/);
  assert.match(msgZero, /存在 1 处未提交改动/);

  // Case B: 1 commit + 1 dirty file (en)
  const resMixed = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-dirty',
    threadId: 'thr-002',
    targetBranch: 'dev',
    locale: 'en',
  });
  assert.equal(resMixed.ok, true);
  assert.equal(resMixed.aheadCount, 1);
  assert.equal(resMixed.dirtyCount, 1);
  const msgMixed = JSON.parse(readFileSync(captureFile, 'utf8')).argv.join(' ');
  assert.match(msgMixed, /First inspect all 1 uncommitted change\(s\) inside the isolated Worktree/);
  assert.match(msgMixed, /NEVER discard uncommitted changes/);
  assert.match(msgMixed, /1 uncommitted change\(s\) \(do NOT overwrite\)/);
});

test('3. validateMergeTargetBranchName & real Git injection / ref validation matrix', async (t) => {
  const env = createTempEnv(t, 'pt-wtm-branch-');
  const { exePath, countFile } = createFakeAgentApi(env.tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  const invalidCases = [
    '',
    '   ',
    null,
    undefined,
    123,
    '-flag',
    '--upload-pack=evil',
    'dev;rm -rf /',
    'dev`id`',
    'dev$(whoami)',
    'dev&&echo',
    'dev|cat',
    'dev~1',
    'dev^2',
    'dev:ref',
    'dev?x',
    'dev*x',
    'dev[0]',
    'dev\\sub',
    'dev@{0}',
    'feat..dev',
    'feat//dev',
    'feat/.hidden',
    'feat/',
    'feat.',
    'feat./sub',
    'feat.lock',
    'feat.lock/sub',
    'HEAD',
    'head',
    'refs/heads/main',
    'REFS/heads/dev',
    'dev\nevil',
    'dev\r\nevil',
    'dev\x00evil',
    'dev space',
    'a'.repeat(121),
  ];
  for (const cand of invalidCases) {
    const check = validateMergeTargetBranchName(cand, 'thread/thr-001');
    assert.equal(check.ok, false, `Expected invalid branch rejection for ${JSON.stringify(cand)}`);
    assert.equal(check.errorCode, 'invalid_target_branch');
  }

  for (const valid of ['dev', 'main', 'release/v2.4.0', 'feat_1.2-rc1', 'a'.repeat(120)]) {
    const check = validateMergeTargetBranchName(valid, 'thread/thr-001');
    assert.equal(check.ok, true, `Expected valid branch ${valid}`);
    assert.equal(check.branch, valid);
  }

  const sameCheck = validateMergeTargetBranchName('thread/thr-001', 'thread/thr-001');
  assert.equal(sameCheck.ok, false);
  assert.equal(sameCheck.errorCode, 'same_branch');

  const repoDir = join(env.tempRoot, 'repo-ref');
  initGitRepo(repoDir, 'dev');
  const wtDir = join(env.tempRoot, 'wt-ref');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-ref', wtDir, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  commitFile(wtDir, 'x.js', 'export const x = 1;\n', 'feat: x', 10);

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-ref',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Ref Repo',
  };
  reg.threads['pt-ref-thr-001'] = {
    threadId: 'pt-ref-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-wt-ref',
    coordinatorId: 'conv-coord-ref',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtDir,
    branch: 'thread/thr-001-ref',
    baseRef: 'dev',
    title: 'Ref Check Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  // Injection strings, non-existent local branch, same_branch, invalid note (>300), invalid mergeStrategy
  for (const badTarget of ['-c', 'dev;id', 'HEAD', 'refs/heads/dev', 'feat..dev']) {
    const resBad = await requestWorktreeMergeToCoordinator({
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-ref',
      threadId: 'thr-001',
      targetBranch: badTarget,
    });
    assert.equal(resBad.ok, false);
    assert.equal(resBad.statusCode, 400);
    assert.equal(resBad.errorCode, 'invalid_target_branch');
  }

  const resMissingBranch = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ref',
    threadId: 'thr-001',
    targetBranch: 'release/does-not-exist',
  });
  assert.equal(resMissingBranch.ok, false);
  assert.equal(resMissingBranch.statusCode, 400);
  assert.equal(resMissingBranch.errorCode, 'target_branch_not_found');

  const resSame = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ref',
    threadId: 'thr-001',
    targetBranch: 'thread/thr-001-ref',
  });
  assert.equal(resSame.ok, false);
  assert.equal(resSame.statusCode, 400);
  assert.equal(resSame.errorCode, 'same_branch');

  const resLongNote = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ref',
    threadId: 'thr-001',
    targetBranch: 'dev',
    note: 'x'.repeat(301),
  });
  assert.equal(resLongNote.ok, false);
  assert.equal(resLongNote.statusCode, 400);
  assert.equal(resLongNote.errorCode, 'invalid_note');

  const resBadStrategy = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-ref',
    threadId: 'thr-001',
    targetBranch: 'dev',
    mergeStrategy: 'rebase',
  });
  assert.equal(resBadStrategy.ok, false);
  assert.equal(resBadStrategy.statusCode, 400);
  assert.equal(resBadStrategy.errorCode, 'invalid_merge_strategy');

  assert.equal(readAgentCalls(countFile).length, 0, 'No failed check may invoke agentapi');
});

test('4. State & lifecycle rejection matrix (running, LS missing runState, pending bg, archived, readonly, internal, missing wt, cherry-picked)', async (t) => {
  const env = createTempEnv(t, 'pt-wtm-state-');
  const { exePath, countFile } = createFakeAgentApi(env.tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  let lsMode = 'idle';
  await startMockLsServer(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/GetConversation')) {
      if (lsMode === 'running') {
        res.end(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_RUNNING' } } }));
        return;
      }
      if (lsMode === 'missing_state') {
        res.end(JSON.stringify({ conversation: {} }));
        return;
      }
      if (lsMode === 'error500') {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: 'internal error' }));
        return;
      }
      if (lsMode === 'archived') {
        res.end(
          JSON.stringify({
            conversation: {
              annotations: { archived: true },
              state: { runState: 'RUN_STATE_IDLE' },
            },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }));
      return;
    }
    res.end(JSON.stringify({}));
  });

  const repoDir = join(env.tempRoot, 'repo-state');
  initGitRepo(repoDir, 'dev');

  const wtNormal = join(env.tempRoot, 'wt-normal');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-norm', wtNormal, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  commitFile(wtNormal, 'n.js', 'export const n = 1;\n', 'feat: n', 10);

  const wtCleanMerged = join(env.tempRoot, 'wt-clean-merged');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-002-clean', wtCleanMerged, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });

  const wtCherry = join(env.tempRoot, 'wt-cherry');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-003-cherry', wtCherry, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  commitFile(wtCherry, 'cherry.js', 'export const ch = 1;\n', 'feat: cherry', 30);
  const cherrySha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: wtCherry,
    encoding: 'utf8',
  }).trim();
  const cpIso = new Date(1700000000000 + 40 * 1000).toISOString();
  execFileSync('git', ['cherry-pick', cherrySha], {
    cwd: repoDir,
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_DATE: cpIso, GIT_COMMITTER_DATE: cpIso },
  });

  const wtMissing = join(env.tempRoot, 'wt-does-not-exist');

  writeTranscriptEvents(env.appDataDir, 'conv-wt-bg', [
    { step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'run bg' },
    {
      step_index: 1,
      type: 'RUN_COMMAND',
      status: 'RUNNING',
      command: 'npm test',
    },
  ]);

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-state',
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] State Repo',
  };
  reg.threads = {
    'pt-st-thr-001': {
      threadId: 'pt-st-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      displayId: 'thr-001',
      conversationId: 'conv-wt-norm',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtNormal,
      branch: 'thread/thr-001-norm',
      baseRef: 'dev',
      title: 'Normal Worktree',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
    'pt-st-thr-002': {
      threadId: 'pt-st-thr-002',
      projectSeq: 2,
      localId: 'thr-002',
      displayId: 'thr-002',
      conversationId: 'conv-wt-clean',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtCleanMerged,
      branch: 'thread/thr-002-clean',
      baseRef: 'dev',
      title: 'Empty Clean Worktree',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
    'pt-st-thr-003': {
      threadId: 'pt-st-thr-003',
      projectSeq: 3,
      localId: 'thr-003',
      displayId: 'thr-003',
      conversationId: 'conv-wt-cherry',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtCherry,
      branch: 'thread/thr-003-cherry',
      baseRef: 'dev',
      title: 'Cherry Picked Worktree',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
    'pt-st-thr-004': {
      threadId: 'pt-st-thr-004',
      projectSeq: 4,
      localId: 'thr-004',
      displayId: 'thr-004',
      conversationId: 'conv-wt-missing',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtMissing,
      branch: 'thread/thr-004-missing',
      baseRef: 'dev',
      title: 'Missing Worktree Dir',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
    'pt-st-thr-005': {
      threadId: 'pt-st-thr-005',
      projectSeq: 5,
      localId: 'thr-005',
      displayId: 'thr-005',
      conversationId: 'conv-ro',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: '',
      branch: '',
      title: 'Readonly Investigation',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
    'pt-st-thr-006': {
      threadId: 'pt-st-thr-006',
      projectSeq: 6,
      localId: 'thr-006',
      displayId: 'thr-006',
      conversationId: 'conv-arch',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtNormal,
      branch: 'thread/thr-001-norm',
      title: 'Archived Thread',
      runState: 'RUN_STATE_IDLE',
      bucket: 'archived',
      archived: true,
    },
    'pt-st-thr-007': {
      threadId: 'pt-st-thr-007',
      projectSeq: 7,
      localId: 'thr-007',
      displayId: 'thr-007',
      conversationId: 'conv-internal',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtNormal,
      branch: 'thread/thr-001-norm',
      purpose: 'task_dossier_refresh',
      title: 'Internal Dossier Refresh',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
    'pt-st-thr-008': {
      threadId: 'pt-st-thr-008',
      projectSeq: 8,
      localId: 'thr-008',
      displayId: 'thr-008',
      conversationId: 'conv-wt-bg',
      coordinatorId: 'conv-coord-state',
      workspaceKey: key,
      workspacePath: repoDir,
      repoRoot: repoDir,
      worktreePath: wtNormal,
      branch: 'thread/thr-001-norm',
      title: 'Pending BG Task',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      hasPendingBgTask: true,
      archived: false,
    },
  };
  saveRegistry(reg);

  // LS running / missing_state / error500 -> thread_running (fail-closed)
  for (const mode of ['running', 'missing_state', 'error500']) {
    lsMode = mode;
    const r = await requestWorktreeMergeToCoordinator({
      workspacePath: repoDir,
      coordinatorId: 'conv-coord-state',
      threadId: 'thr-001',
      targetBranch: 'dev',
    });
    assert.equal(r.ok, false, `Expected fail-closed for LS mode ${mode}`);
    assert.equal(r.statusCode, 409);
    assert.equal(r.errorCode, 'thread_running');
  }

  // LS archived -> thread_archived
  lsMode = 'archived';
  const rLsArch = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rLsArch.ok, false);
  assert.equal(rLsArch.statusCode, 400);
  assert.equal(rLsArch.errorCode, 'thread_archived');

  lsMode = 'idle';

  // Pending background task -> thread_running
  const rBg = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-008',
    targetBranch: 'dev',
  });
  assert.equal(rBg.ok, false);
  assert.equal(rBg.statusCode, 409);
  assert.equal(rBg.errorCode, 'thread_running');

  // Readonly thread -> not_worktree_thread
  const rRo = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-005',
    targetBranch: 'dev',
  });
  assert.equal(rRo.ok, false);
  assert.equal(rRo.statusCode, 400);
  assert.equal(rRo.errorCode, 'not_worktree_thread');

  // Archived in DB -> thread_archived
  const rDbArch = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-006',
    targetBranch: 'dev',
  });
  assert.equal(rDbArch.ok, false);
  assert.equal(rDbArch.statusCode, 400);
  assert.equal(rDbArch.errorCode, 'thread_archived');

  // Internal task_dossier_refresh -> internal_thread
  const rInt = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-007',
    targetBranch: 'dev',
  });
  assert.equal(rInt.ok, false);
  assert.equal(rInt.statusCode, 403);
  assert.equal(rInt.errorCode, 'internal_thread');

  // Missing worktree -> worktree_missing
  const rMissing = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-004',
    targetBranch: 'dev',
  });
  assert.equal(rMissing.ok, false);
  assert.equal(rMissing.statusCode, 400);
  assert.equal(rMissing.errorCode, 'worktree_missing');

  // 0 ahead, 0 dirty -> nothing_to_merge with live git snapshot
  const rNothingClean = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-002',
    targetBranch: 'dev',
  });
  assert.equal(rNothingClean.ok, false);
  assert.equal(rNothingClean.statusCode, 400);
  assert.equal(rNothingClean.errorCode, 'nothing_to_merge');
  assert.equal(rNothingClean.git.exists, true);
  assert.equal(rNothingClean.git.dirtyCount, 0);

  // Cherry-pick merged (aheadCount > 0, merged: true, dirtyCount: 0) -> nothing_to_merge
  const rCherry = await requestWorktreeMergeToCoordinator({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-state',
    threadId: 'thr-003',
    targetBranch: 'dev',
  });
  assert.equal(rCherry.ok, false);
  assert.equal(rCherry.statusCode, 400);
  assert.equal(rCherry.errorCode, 'nothing_to_merge');
  assert.equal(rCherry.git.merged, true);
  assert.equal(rCherry.git.mergeMethod, 'cherry-pick');
  assert.ok(rCherry.git.aheadCount >= 1);

  assert.equal(readAgentCalls(countFile).length, 0);
});

test('5. Security, concurrency (in_progress / recently_requested), TOCTOU coordinator_changed, and auto worktree_merge_ready dismissal', async (t) => {
  const env = createTempEnv(t, 'pt-wtm-sec-');
  const { exePath, countFile } = createFakeAgentApi(env.tempRoot, { delayMs: 220 });
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  let lsDelayMs = 0;
  let onGetConv = null;
  await startMockLsServer(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.endsWith('/GetConversation')) {
      if (typeof onGetConv === 'function') onGetConv();
      const respond = () =>
        res.end(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }));
      if (lsDelayMs > 0) setTimeout(respond, lsDelayMs);
      else respond();
      return;
    }
    res.end(JSON.stringify({}));
  });

  const repoA = join(env.tempRoot, 'repo-a');
  const repoB = join(env.tempRoot, 'repo-b');
  const repoUnbound = join(env.tempRoot, 'repo-unbound');
  initGitRepo(repoA, 'dev');
  initGitRepo(repoB, 'dev');
  initGitRepo(repoUnbound, 'dev');

  const wtA = join(env.tempRoot, 'wt-a-1');
  const wtB = join(env.tempRoot, 'wt-b-1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-a', wtA, 'dev'], {
    cwd: repoA,
    stdio: 'ignore',
  });
  commitFile(wtA, 'a.js', 'export const a = 1;\n', 'feat: commit on A', 10);
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-b', wtB, 'dev'], {
    cwd: repoB,
    stdio: 'ignore',
  });
  commitFile(wtB, 'b.js', 'export const b = 1;\n', 'feat: commit on B', 20);

  invalidateWorktreeGitCache(wtA);
  const gitA = await inspectWorktreeGit(wtA, { baseRef: 'dev', repoRoot: repoA, force: true });

  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'conv-coord-a',
    workspacePath: repoA,
    repoRoot: repoA,
    projectId: 'proj-a',
    defaultBranch: 'dev',
    title: '[Coordinator] A',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'conv-coord-b',
    workspacePath: repoB,
    repoRoot: repoB,
    projectId: 'proj-b',
    defaultBranch: 'dev',
    title: '[Coordinator] B',
  };
  reg.retiredCoordinatorIds = {
    'conv-coord-retired-a': { retiredAt: '2026-12-01T00:00:00Z', key: keyA },
  };
  reg.threads = {
    'pt-a-thr-001': {
      threadId: 'pt-a-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      displayId: 'thr-001',
      conversationId: 'conv-worker-a1',
      coordinatorId: 'conv-coord-a',
      workspaceKey: keyA,
      workspacePath: repoA,
      repoRoot: repoA,
      worktreePath: wtA,
      branch: 'thread/thr-001-a',
      baseRef: 'dev',
      title: 'Feature A1',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
      git: gitA,
    },
    'pt-b-thr-001': {
      threadId: 'pt-b-thr-001',
      projectSeq: 1,
      localId: 'thr-001',
      displayId: 'thr-001',
      conversationId: 'conv-worker-b1',
      coordinatorId: 'conv-coord-b',
      workspaceKey: keyB,
      workspacePath: repoB,
      repoRoot: repoB,
      worktreePath: wtB,
      branch: 'thread/thr-001-b',
      baseRef: 'dev',
      title: 'Feature B1',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      archived: false,
    },
  };
  saveRegistry(reg);

  // Confirm worktree_merge_ready auto decision exists initially for pt-a-thr-001
  const decBefore = buildBoardDecisions({ workspacePath: repoA, coordinatorId: 'conv-coord-a' });
  assert.ok(
    decBefore.some(
      (d) => d.source === 'auto' && d.autoKind === 'worktree_merge_ready' && d.threadId === 'pt-a-thr-001',
    ),
    'worktree_merge_ready decision should appear before merge request',
  );

  // Security rejections
  const rEmpty = await requestWorktreeMergeToCoordinator({});
  assert.equal(rEmpty.ok, false);
  assert.equal(rEmpty.statusCode, 403);
  assert.equal(rEmpty.errorCode, 'scope_required');

  const rWild = await requestWorktreeMergeToCoordinator({ workspaceKey: '*', threadId: 'pt-a-thr-001', targetBranch: 'dev' });
  assert.equal(rWild.ok, false);
  assert.equal(rWild.errorCode, 'scope_required');

  const rProtoKey = await requestWorktreeMergeToCoordinator({ workspaceKey: '__proto__', threadId: 'pt-a-thr-001', targetBranch: 'dev' });
  assert.equal(rProtoKey.ok, false);
  assert.equal(rProtoKey.errorCode, 'scope_required');

  const rProtoTid = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    threadId: 'constructor',
    targetBranch: 'dev',
  });
  assert.equal(rProtoTid.ok, false);
  assert.equal(rProtoTid.errorCode, 'invalid_thread_id');

  const rCrossThread = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    threadId: 'pt-b-thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rCrossThread.ok, false);
  assert.equal(rCrossThread.statusCode, 403);
  assert.equal(rCrossThread.errorCode, 'forbidden_cross_project');

  const rCrossCoord = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-b',
    threadId: 'thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rCrossCoord.ok, false);
  assert.equal(rCrossCoord.statusCode, 403);
  assert.equal(rCrossCoord.errorCode, 'forbidden_cross_project');

  const rRetired = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-retired-a',
    threadId: 'thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rRetired.ok, false);
  assert.equal(rRetired.statusCode, 403);
  assert.equal(rRetired.errorCode, 'coordinator_retired');

  const rUnbound = await requestWorktreeMergeToCoordinator({
    workspacePath: repoUnbound,
    threadId: 'pt-a-thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rUnbound.ok, false);
  assert.equal(rUnbound.statusCode, 403);
  assert.equal(rUnbound.errorCode, 'no_coordinator');

  const rWorkerImpersonate = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-worker-a1',
    threadId: 'thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rWorkerImpersonate.ok, false);
  assert.equal(rWorkerImpersonate.statusCode, 403);
  assert.equal(rWorkerImpersonate.errorCode, 'worker_session_forbidden');

  const rBareWorker = await requestWorktreeMergeToCoordinator({
    conversationId: 'conv-worker-a1',
    threadId: 'thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rBareWorker.ok, false);
  assert.equal(rBareWorker.statusCode, 403);
  assert.equal(rBareWorker.errorCode, 'worker_session_forbidden');

  // Coordinator slot pointing directly to a worker conversationId (rejectWorkerTarget: true)
  const keyUnbound = normalizeKey(repoUnbound);
  mutateRegistry((fresh) => {
    fresh.coordinators[keyUnbound] = {
      key: keyUnbound,
      conversationId: 'conv-worker-a1',
      workspacePath: repoUnbound,
      repoRoot: repoUnbound,
    };
  });
  const rWorkerSlot = await requestWorktreeMergeToCoordinator({
    workspacePath: repoUnbound,
    threadId: 'pt-a-thr-001',
    targetBranch: 'dev',
  });
  assert.equal(rWorkerSlot.ok, false);
  assert.equal(rWorkerSlot.statusCode, 403);
  mutateRegistry((fresh) => {
    delete fresh.coordinators[keyUnbound];
  });

  // Concurrent double-click -> 1st succeeds, 2nd deduplicated with in_progress
  const p1 = requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    threadId: 'thr-001',
    targetBranch: 'dev',
    locale: 'zh-CN',
  });
  await new Promise((r) => setTimeout(r, 80));
  const p2 = requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    threadId: 'thr-001',
    targetBranch: 'dev',
    locale: 'zh-CN',
  });
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.ok, true, JSON.stringify(res1));
  assert.equal(res2.ok, false);
  assert.equal(res2.statusCode, 409);
  assert.equal(res2.deduplicated, true);
  assert.equal(res2.inProgress, true);
  assert.equal(res2.errorCode, 'in_progress');
  assert.equal(readAgentCalls(countFile).length, 1);

  // worktree_merge_ready auto decision must be quietly dismissed after delivery
  const decAfter = buildBoardDecisions({ workspacePath: repoA, coordinatorId: 'conv-coord-a' });
  assert.equal(
    decAfter.some(
      (d) => d.source === 'auto' && d.autoKind === 'worktree_merge_ready' && d.threadId === 'pt-a-thr-001',
    ),
    false,
    'worktree_merge_ready auto decision must be dismissed after merge request delivery',
  );

  // Cooldown sequential repeat -> recently_requested
  const resDup = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    threadId: 'thr-001',
    targetBranch: 'dev',
    locale: 'zh-CN',
  });
  assert.equal(resDup.ok, false);
  assert.equal(resDup.statusCode, 409);
  assert.equal(resDup.deduplicated, true);
  assert.equal(resDup.errorCode, 'recently_requested');
  assert.equal(readAgentCalls(countFile).length, 1);

  // Mid-verification Coordinator rebind -> 409 coordinator_changed (TOCTOU guard)
  let reboundTriggered = false;
  onGetConv = () => {
    if (reboundTriggered) return;
    reboundTriggered = true;
    mutateRegistry((fresh) => {
      const c = fresh.coordinators[keyA];
      if (c) {
        fresh.retiredCoordinatorIds = {
          ...(fresh.retiredCoordinatorIds || {}),
          [c.conversationId]: { retiredAt: new Date().toISOString(), key: keyA },
        };
        c.conversationId = 'conv-coord-a-new';
      }
    });
  };
  const rToctou = await requestWorktreeMergeToCoordinator({
    workspacePath: repoA,
    coordinatorId: 'conv-coord-a',
    threadId: 'thr-001',
    targetBranch: 'dev',
    mergeStrategy: 'merge', // bypass cooldown signature
    locale: 'zh-CN',
  });
  assert.equal(rToctou.ok, false);
  assert.equal(rToctou.statusCode, 409);
  assert.equal(rToctou.errorCode, 'coordinator_changed');
  assert.equal(readAgentCalls(countFile).length, 1, 'TOCTOU rebind must block agentapi delivery');
  onGetConv = null;
});

test('6. Sidecar HTTP E2E (/api/state currentBranch + git.baseRef, POST-only /api/thread_merge_request) & static hygiene', async (t) => {
  const env = createTempEnv(t, 'pt-wtm-http-');
  const { exePath, countFile } = createFakeAgentApi(env.tempRoot);
  process.env.ANTIGRAVITY_AGENTAPI_EXE = exePath;

  let lsDelayMs = 0;
  const ls = await startMockLsServer(t, (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const respond = () => {
      if (req.url.endsWith('/GetConversation')) {
        res.end(JSON.stringify({ conversation: { state: { runState: 'RUN_STATE_IDLE' } } }));
        return;
      }
      res.end(JSON.stringify({}));
    };
    if (lsDelayMs > 0) setTimeout(respond, lsDelayMs);
    else respond();
  });

  const repoDir = join(env.tempRoot, 'repo-http');
  initGitRepo(repoDir, 'dev');
  execFileSync('git', ['branch', 'release-v2'], { cwd: repoDir, stdio: 'ignore' });
  const wtHttp = join(env.tempRoot, 'wt-http-1');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-http', wtHttp, 'dev'], {
    cwd: repoDir,
    stdio: 'ignore',
  });
  commitFile(wtHttp, 'http.js', 'export const httpOk = true;\n', 'feat: http commit', 10);

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'conv-coord-http',
    workspacePath: repoDir,
    repoRoot: repoDir,
    projectId: 'proj-http',
    defaultBranch: 'dev',
    title: '[Coordinator] HTTP Repo',
  };
  reg.threads['pt-http-thr-001'] = {
    threadId: 'pt-http-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-wt-http',
    coordinatorId: 'conv-coord-http',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtHttp,
    branch: 'thread/thr-001-http',
    baseRef: 'dev',
    title: 'HTTP Worktree Merge',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  // Direct syncThreads & buildCachedStateSnapshot parity for currentBranch + git.baseRef
  const liveSnap = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-http',
  });
  assert.equal(liveSnap.currentBranch, 'dev');
  assert.equal(liveSnap.threads[0].git.baseRef, 'dev');

  const cachedSnap = buildCachedStateSnapshot({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-http',
    compact: true,
  });
  assert.equal(cachedSnap.currentBranch, 'dev');
  assert.equal(cachedSnap.threads[0].git.baseRef, 'dev');

  // Switch main repo to detached HEAD -> currentBranch must become '' in both
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: repoDir,
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['checkout', '--detach', headSha], { cwd: repoDir, stdio: 'ignore' });
  const liveDetached = await syncThreads({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-http',
  });
  assert.equal(liveDetached.currentBranch, '');
  const cachedDetached = buildCachedStateSnapshot({
    workspacePath: repoDir,
    coordinatorId: 'conv-coord-http',
    compact: true,
  });
  assert.equal(cachedDetached.currentBranch, '');
  execFileSync('git', ['checkout', 'dev'], { cwd: repoDir, stdio: 'ignore' });

  // Close DB handle before spawning child Sidecar process on Windows
  closeStoreDb();

  const sidecar = await startSidecarHttpServer(t, {
    tempRoot: env.tempRoot,
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    lsAddress: ls.address,
    agentApiExe: exePath,
    syncBudgetMs: 180,
  });

  const stateLive = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-http`,
  );
  assert.equal(stateLive.status, 200);
  assert.equal(stateLive.json.serverInfo.apiRevision, 36);
  assert.equal(stateLive.json.serverInfo.capabilities.length, 46);
  assert.equal(
    stateLive.json.serverInfo.capabilities.includes('thread_worktree_merge_request'),
    true,
  );
  assert.equal(stateLive.json.currentBranch, 'dev');
  assert.equal(stateLive.json.threads[0].git.baseRef, 'dev');

  lsDelayMs = 450;
  const stateDegraded = await sidecar.request(
    `/api/state?workspace=${encodeURIComponent(repoDir)}&coordinatorId=conv-coord-http`,
  );
  lsDelayMs = 0;
  assert.equal(stateDegraded.json.degraded, true);
  assert.equal(stateDegraded.json.currentBranch, 'dev');

  // GET /api/thread_merge_request must be rejected (405 Method Not Allowed)
  const getReject = await sidecar.request(
    `/api/thread_merge_request?workspace=${encodeURIComponent(repoDir)}&threadId=thr-001&targetBranch=dev`,
    { method: 'GET' },
  );
  assert.equal(getReject.status, 405);
  assert.equal(getReject.json.ok, false);

  // POST fail-closed matrix
  const postEmpty = await sidecar.request('/api/thread_merge_request', {
    method: 'POST',
    body: { threadId: 'thr-001', targetBranch: 'dev' },
  });
  assert.equal(postEmpty.json.ok, false);
  assert.equal(postEmpty.json.action, 'thread_worktree_merge_request');
  assert.equal(postEmpty.json.statusCode, 403);
  assert.equal(postEmpty.json.errorCode, 'scope_required');
  assert.equal(postEmpty.json.serverInfo.apiRevision, 36);
  assert.equal(postEmpty.json.serverInfo.capabilities.length, 46);

  const postMissingBranch = await sidecar.request('/api/thread_merge_request', {
    method: 'POST',
    body: {
      workspace: repoDir,
      coordinatorId: 'conv-coord-http',
      threadId: 'thr-001',
      targetBranch: 'no-such-branch',
    },
  });
  assert.equal(postMissingBranch.json.ok, false);
  assert.equal(postMissingBranch.json.statusCode, 400);
  assert.equal(postMissingBranch.json.errorCode, 'target_branch_not_found');

  // POST success
  const postOk = await sidecar.request('/api/thread_merge_request', {
    method: 'POST',
    body: {
      workspace: repoDir,
      coordinatorId: 'conv-coord-http',
      threadId: 'thr-001',
      targetBranch: 'release-v2',
      mergeStrategy: 'auto',
      note: 'Ship to release-v2',
      locale: 'en',
    },
  });
  assert.equal(postOk.status, 200);
  assert.equal(postOk.json.ok, true, JSON.stringify(postOk.json));
  assert.equal(postOk.json.action, 'thread_worktree_merge_request');
  assert.equal(postOk.json.displayId, 'thr-001');
  assert.equal(postOk.json.sourceBranch, 'thread/thr-001-http');
  assert.equal(postOk.json.targetBranch, 'release-v2');
  assert.equal(postOk.json.mergeStrategy, 'auto');
  assert.equal(postOk.json.dirtyCount, 0);
  assert.equal(postOk.json.aheadCount, 1);
  assert.ok(postOk.json.sentAt);
  assert.equal(postOk.json.serverInfo.apiRevision, 36);
  assert.equal(postOk.json.serverInfo.capabilities.length, 46);
  assert.equal(readAgentCalls(countFile).length, 1);

  // Static hygiene checks
  const mainSrc = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const storeSrc = readFileSync(join(REPO_ROOT, 'lib/store.mjs'), 'utf8');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');
  const extCodexSrc = readFileSync(join(REPO_ROOT, 'lib/engines/codex-external-sessions.mjs'), 'utf8');

  assert.doesNotMatch(mainSrc, /\bexecFileSync\b/, 'sidecars/threads/main.mjs must never use execFileSync');
  assert.doesNotMatch(
    extCodexSrc,
    /['"](?:node:)?child_process['"]/,
    'codex-external-sessions.mjs must have zero child_process',
  );
  assert.match(
    mainSrc,
    /app\.api\(\s*['"]\/api\/thread_merge_request['"]\s*,\s*handleThreadMergeRequest\s*,\s*['"]POST['"]\s*\)/,
  );
  assert.doesNotMatch(mainSrc, /\/api\/thread_merge_request_get/);
  for (const [label, src] of [
    ['lib/store.mjs', storeSrc],
    ['sidecars/threads/main.mjs', mainSrc],
    ['tests/thread-merge-request.test.mjs', selfSrc],
  ]) {
    assert.equal(src.includes('\u00B7'), false, `${label} must not contain U+00B7`);
    assert.equal(src.includes('\r'), false, `${label} must use strict LF line endings`);
  }
});
