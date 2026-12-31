import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeStoreDb } from '../lib/db.mjs';
import {
  buildWorkerPrompt,
  buildWorkerThreadContextMarkdown,
  loadRegistry,
  normalizeKey,
  saveRegistry,
} from '../lib/store.mjs';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const WORKTREE_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_HANDLER_PATH = join(WORKTREE_ROOT, 'scripts', 'hook-handler.mjs');

function setupIsolatedEnv(t, prefix = 'pt-mcp-guard-') {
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
    try {
      closeStoreDb(stateDir);
    } catch {
      // Ignore cleanup errors
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir };
}

function runPreToolUse(payload, env) {
  const res = spawnSync(process.execPath, [HOOK_HANDLER_PATH, 'PreToolUse'], {
    cwd: WORKTREE_ROOT,
    env: buildTestChildEnv(
      {
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      },
      { tempRoot: env.tempRoot },
    ),
    input: JSON.stringify({ hookEventName: 'PreToolUse', ...payload }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `hook-handler PreToolUse failed: ${res.stderr}`);
  return JSON.parse(res.stdout.trim() || '{}');
}

test('Static contracts: hooks.json matcher, rules/AGENTS.md MCP cwd guardrail, LF, and zero U+00B7', () => {
  const hooksJson = JSON.parse(readFileSync(join(WORKTREE_ROOT, 'hooks.json'), 'utf8'));
  const preToolEntries = hooksJson?.['apt-lifecycle']?.PreToolUse || [];
  assert.equal(preToolEntries.length, 1);
  const matcher = preToolEntries[0].matcher;
  assert.equal(
    matcher,
    'invoke_subagent|run_workflow|edit_file|write_file|call_mcp_tool|mcp_agy-fast_fast_apply_edits|mcp_agy-fast_fast_run_checks',
  );

  const matcherRe = new RegExp(`^(?:${matcher})$`);
  for (const shouldMatch of [
    'invoke_subagent',
    'run_workflow',
    'edit_file',
    'write_file',
    'call_mcp_tool',
    'mcp_agy-fast_fast_apply_edits',
    'mcp_agy-fast_fast_run_checks',
  ]) {
    assert.equal(matcherRe.test(shouldMatch), true, `matcher must match ${shouldMatch}`);
  }
  for (const shouldSkip of [
    'run_command',
    'mcp_agy-fast_fast_batch_search',
    'mcp_agy-fast_fast_quick_outline',
    'mcp_agy-fast_fast_read_slices',
    'mcp_gemini-api_gemini-api-docs_gemini_search_docs',
  ]) {
    assert.equal(matcherRe.test(shouldSkip), false, `matcher must NOT match ${shouldSkip}`);
  }

  const rulesMd = readFileSync(join(WORKTREE_ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const sec2 = rulesMd.slice(rulesMd.indexOf('2. **Worker Thread Worktree Isolation**'));
  assert.match(sec2, /explicitly pass the assigned isolated worktree absolute path as `cwd`/i);
  assert.match(sec2, /agy-fast/);
  assert.match(sec2, /batch_search/);
  assert.match(sec2, /quick_outline/);
  assert.match(sec2, /read_slices/);
  assert.match(sec2, /apply_edits/);
  assert.match(sec2, /run_checks/);
  assert.match(sec2, /never omit `cwd`/i);

  // Strict LF on .gitattributes eol=lf (.mjs) files & zero U+00B7 across all touched surfaces
  for (const rel of [
    'scripts/hook-handler.mjs',
    'lib/store.mjs',
    'tests/third-party-mcp-guard-and-worktree-cwd.test.mjs',
  ]) {
    const raw = readFileSync(join(WORKTREE_ROOT, rel));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
    assert.equal(raw.toString('utf8').includes('\u00B7'), false, `${rel} must contain zero U+00B7`);
  }
  for (const rel of ['hooks.json', 'rules/AGENTS.md']) {
    const raw = readFileSync(join(WORKTREE_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\u00B7'), false, `${rel} must contain zero U+00B7`);
  }
});

test('PreToolUse matrix: blocks write/exec third-party MCP tools in Coordinator and task_dossier_refresh without blocking read-only MCP or Workers', (t) => {
  const env = setupIsolatedEnv(t, 'pt-mcp-matrix-');
  const repoDir = join(env.tempRoot, 'demo-repo');
  const wtDir = join(env.tempRoot, '.worktrees', 'demo-repo', 'thr-worker-001');
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(wtDir, { recursive: true });

  const key = normalizeKey(repoDir);
  const coordConv = 'conv-mcp-guard-coord';
  const retiredConv = 'conv-mcp-guard-retired';
  const refreshConv = 'conv-mcp-guard-refresh';
  const workerConv = 'conv-mcp-guard-worker';
  const plainConv = 'conv-mcp-guard-plain';

  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: coordConv,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] McpGuardTest',
    directiveVersion: 28,
    retiredCoordinatorIds: [retiredConv],
  };
  reg.threads['thr-refresh-042'] = {
    id: 'thr-refresh-042',
    threadId: 'thr-refresh-042',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    coordinatorId: coordConv,
    conversationId: refreshConv,
    purpose: 'task_dossier_refresh',
    dossierRefreshTaskLocalId: 'tsk-042',
    title: 'Refresh dossier tsk-042',
    status: 'running',
    archived: false,
  };
  reg.threads['thr-worker-001'] = {
    id: 'thr-worker-001',
    threadId: 'thr-worker-001',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    coordinatorId: coordConv,
    conversationId: workerConv,
    worktreePath: wtDir,
    title: 'Normal Worktree Worker',
    status: 'running',
    archived: false,
  };
  saveRegistry(reg);
  closeStoreDb(env.stateDir);

  // 1. Active Coordinator DENY cases
  const coordWriteDenies = [
    { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: repoDir, edits: [] } },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'apply_edits', Arguments: { edits: [] } },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: '"AGY-FAST_FAST"', ToolName: '"Apply_Edits"', Arguments: { edits: [] } },
    },
    {
      name: 'call_mcp_tool',
      args: JSON.stringify({ ServerName: 'agy-fast_fast', ToolName: 'apply_edits' }),
    },
  ];
  for (const tc of coordWriteDenies) {
    const out = runPreToolUse({ conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'deny', `Coordinator must be denied for ${JSON.stringify(tc)}`);
    assert.match(out.reason, /apt_coordinator/);
    assert.match(out.reason, /dispatch_thread/);
    assert.match(out.reason, /createWorktree:\s*true/);
  }

  const coordExecDenies = [
    { name: 'mcp_agy-fast_fast_run_checks', args: { cwd: repoDir, commands: [] } },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'run_checks', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { serverName: 'agy-fast_fast', toolName: 'run_checks', Arguments: {} },
    },
  ];
  for (const tc of coordExecDenies) {
    const out = runPreToolUse({ conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'deny', `Coordinator must be denied for ${JSON.stringify(tc)}`);
    assert.match(out.reason, /apt_coordinator/);
    assert.match(out.reason, /dispatch_thread/);
    assert.match(out.reason, /createWorktree:\s*false/);
  }

  // 2. Active Coordinator ALLOW cases (read-only & apt_coordinator)
  const coordAllows = [
    { name: 'mcp_agy-fast_fast_batch_search', args: { cwd: repoDir, queries: [] } },
    { name: 'mcp_agy-fast_fast_quick_outline', args: { cwd: repoDir, paths: [] } },
    { name: 'mcp_agy-fast_fast_read_slices', args: { cwd: repoDir } },
    { name: 'mcp_gemini-api_gemini-api-docs_gemini_search_docs', args: { query: 'gemini' } },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'apt_coordinator', ToolName: 'dispatch_thread', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'apt_coordinator', ToolName: 'manage_tasks', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'batch_search', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'quick_outline', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'read_slices', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'gemini-api_gemini-api-docs', ToolName: 'gemini_search_docs', Arguments: {} },
    },
  ];
  for (const tc of coordAllows) {
    const out = runPreToolUse({ conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'allow', `Coordinator must be allowed for ${JSON.stringify(tc)}`);
  }

  // 3. task_dossier_refresh DENY cases
  const refreshDenies = [
    { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: repoDir, edits: [] } },
    { name: 'mcp_agy-fast_fast_run_checks', args: { cwd: repoDir, commands: [] } },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'apply_edits', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'run_checks', Arguments: {} },
    },
  ];
  for (const tc of refreshDenies) {
    const out = runPreToolUse({ conversationId: refreshConv, toolCall: tc }, env);
    assert.equal(out.decision, 'deny', `task_dossier_refresh must be denied for ${JSON.stringify(tc)}`);
    assert.match(out.reason, /read-only background task dossier refresh/i);
    assert.match(out.reason, /tsk-042/);
    assert.match(out.reason, /APT_DOSSIER_BEGIN/);
  }

  // 4. task_dossier_refresh ALLOW cases
  for (const tc of [
    { name: 'mcp_agy-fast_fast_batch_search', args: { cwd: repoDir, queries: [] } },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'read_slices', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'apt_coordinator', ToolName: 'list_threads', Arguments: {} },
    },
  ]) {
    const out = runPreToolUse({ conversationId: refreshConv, toolCall: tc }, env);
    assert.equal(out.decision, 'allow', `task_dossier_refresh must allow ${JSON.stringify(tc)}`);
  }

  // 5. Worktree Worker, Retired Coordinator, and Plain Unbound Session ALLOW cases
  const writeExecTools = [
    { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: wtDir, edits: [] } },
    { name: 'mcp_agy-fast_fast_run_checks', args: { cwd: wtDir, commands: [] } },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'apply_edits', Arguments: {} },
    },
    {
      name: 'call_mcp_tool',
      args: { ServerName: 'agy-fast_fast', ToolName: 'run_checks', Arguments: {} },
    },
  ];
  for (const cid of [workerConv, retiredConv, plainConv]) {
    for (const tc of writeExecTools) {
      const out = runPreToolUse({ conversationId: cid, toolCall: tc }, env);
      assert.equal(out.decision, 'allow', `${cid} must be allowed for ${JSON.stringify(tc)}`);
    }
  }
});

test('Worktree prompt & worker-thread-context.md enforce explicit local MCP cwd path', () => {
  const wtZh = 'C:\\worktrees\\apt\\thr-901-zh';
  const wtEn = 'C:\\worktrees\\apt\\thr-902-en';
  const repoRoot = 'C:\\repos\\apt';
  const tools = ['agy-fast', 'batch_search', 'quick_outline', 'read_slices', 'apply_edits', 'run_checks'];

  const zhWtPrompt = buildWorkerPrompt({
    threadId: 'thr-901',
    title: '补充 MCP cwd 护栏',
    taskPrompt: '仅在隔离工作区修改代码并运行校验。',
    worktreePath: wtZh,
    repoRoot,
    branch: 'thread/thr-901',
    baseRef: 'dev',
    memoryText: '',
  });
  assert.ok(zhWtPrompt.includes(wtZh));
  assert.match(zhWtPrompt, /本地 MCP `cwd` 护栏/);
  for (const tok of tools) {
    assert.ok(zhWtPrompt.includes(tok), `zh worktree prompt missing ${tok}`);
  }

  const enWtPrompt = buildWorkerPrompt({
    threadId: 'thr-902',
    title: 'Add MCP cwd guard',
    taskPrompt: 'Modify files and run tests strictly inside the worktree.',
    worktreePath: wtEn,
    repoRoot,
    branch: 'thread/thr-902',
    baseRef: 'dev',
    memoryText: '',
  });
  assert.ok(enWtPrompt.includes(wtEn));
  assert.match(enWtPrompt, /Local MCP `cwd` Guard/);
  for (const tok of tools) {
    assert.ok(enWtPrompt.includes(tok), `en worktree prompt missing ${tok}`);
  }

  const zhRoPrompt = buildWorkerPrompt({
    threadId: 'thr-903',
    title: '只读排查问题',
    taskPrompt: '检查日志。',
    worktreePath: '',
    repoRoot,
    branch: '',
    baseRef: 'dev',
    memoryText: '',
  });
  assert.doesNotMatch(zhRoPrompt, /本地 MCP `cwd` 护栏/);

  const enRoPrompt = buildWorkerPrompt({
    threadId: 'thr-904',
    title: 'Inspect logs',
    taskPrompt: 'Inspect logs read-only.',
    worktreePath: '',
    repoRoot,
    branch: '',
    baseRef: 'dev',
    memoryText: '',
  });
  assert.doesNotMatch(enRoPrompt, /Local MCP `cwd` Guard/);

  // worker-thread-context.md generator (zh & en, with & without repoRoot)
  const zhCtxWithRepo = buildWorkerThreadContextMarkdown({
    thread: {
      threadId: 'thr-901',
      localId: 'thr-901',
      title: '补充 MCP cwd 护栏',
      branch: 'thread/thr-901',
      coordinatorId: 'conv-coord',
    },
    worktreePath: wtZh,
    repoRoot,
  });
  assert.match(zhCtxWithRepo, /^1\. /m);
  assert.match(zhCtxWithRepo, /^2\. /m);
  assert.match(zhCtxWithRepo, /^3\. 调用任何支持 `cwd` 参数的本地 MCP 工具/m);
  assert.match(zhCtxWithRepo, /^4\. 请使用与任务指令相同的语言/m);
  assert.ok(zhCtxWithRepo.includes(wtZh));
  for (const tok of tools) {
    assert.ok(zhCtxWithRepo.includes(tok), `zh context missing ${tok}`);
  }

  const zhCtxNoRepo = buildWorkerThreadContextMarkdown({
    thread: {
      threadId: 'thr-901',
      localId: 'thr-901',
      title: '补充 MCP cwd 护栏',
      branch: 'thread/thr-901',
    },
    worktreePath: wtZh,
    repoRoot: '',
  });
  assert.match(zhCtxNoRepo, /^1\. /m);
  assert.match(zhCtxNoRepo, /^2\. 调用任何支持 `cwd` 参数的本地 MCP 工具/m);
  assert.match(zhCtxNoRepo, /^3\. 请使用与任务指令相同的语言/m);
  assert.doesNotMatch(zhCtxNoRepo, /^4\. /m);

  const enCtxWithRepo = buildWorkerThreadContextMarkdown({
    thread: {
      threadId: 'thr-902',
      localId: 'thr-902',
      title: 'Add MCP cwd guard',
      branch: 'thread/thr-902',
      coordinatorId: 'conv-coord',
    },
    worktreePath: wtEn,
    repoRoot,
  });
  assert.match(enCtxWithRepo, /^1\. /m);
  assert.match(enCtxWithRepo, /^2\. /m);
  assert.match(enCtxWithRepo, /^3\. Whenever calling any local MCP tool that accepts a `cwd` parameter/m);
  assert.match(enCtxWithRepo, /^4\. Write your analysis and final summary/m);
  assert.ok(enCtxWithRepo.includes(wtEn));
  for (const tok of tools) {
    assert.ok(enCtxWithRepo.includes(tok), `en context missing ${tok}`);
  }

  const enCtxNoRepo = buildWorkerThreadContextMarkdown({
    thread: {
      threadId: 'thr-902',
      localId: 'thr-902',
      title: 'Add MCP cwd guard',
      branch: 'thread/thr-902',
    },
    worktreePath: wtEn,
    repoRoot: '',
  });
  assert.match(enCtxNoRepo, /^1\. /m);
  assert.match(enCtxNoRepo, /^2\. Whenever calling any local MCP tool that accepts a `cwd` parameter/m);
  assert.match(enCtxNoRepo, /^3\. Write your analysis and final summary/m);
  assert.doesNotMatch(enCtxNoRepo, /^4\. /m);
});
