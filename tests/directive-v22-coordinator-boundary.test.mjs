import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { buildWorkerPrompt, loadRegistry, normalizeKey, saveRegistry } from '../lib/store.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HOOK_HANDLER_PATH = join(REPO_ROOT, 'scripts', 'hook-handler.mjs');

function setupIsolatedEnv(t, prefix = 'pt-dv22-') {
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

function runHook(eventName, payload, env) {
  const res = spawnSync(process.execPath, [HOOK_HANDLER_PATH, eventName], {
    cwd: REPO_ROOT,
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

test('DIRECTIVE_VERSION=22 Plan B static alignment: hooks.json omits run_command, four surfaces align Coordinator test/release boundaries, and hygiene passes', () => {
  const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const hookMjs = readFileSync(HOOK_HANDLER_PATH, 'utf8');
  const rulesMd = readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8');
  const skillMd = readFileSync(join(REPO_ROOT, 'skills', 'coord', 'SKILL.md'), 'utf8');
  const serverMjs = readFileSync(join(REPO_ROOT, 'mcp', 'server.mjs'), 'utf8');

  // 1. Plan B hard constraint: hooks.json PreToolUse matcher MUST NOT include run_command
  const preToolEntries = hooksJson?.['apt-lifecycle']?.PreToolUse || [];
  assert.equal(preToolEntries.length, 1);
  assert.equal(
    preToolEntries[0].matcher,
    'invoke_subagent|run_workflow|edit_file|write_file|call_mcp_tool|mcp_agy-fast_fast_apply_edits|mcp_agy-fast_fast_run_checks',
  );
  assert.equal(preToolEntries.some((entry) => String(entry?.matcher || '').includes('run_command')), false);

  // 2. DIRECTIVE_VERSION bumped to 27
  assert.match(hookMjs, /const\s+DIRECTIVE_VERSION\s*=\s*28\s*;/);

  // 3. Three-surface whitelist parity (hook-handler.mjs, rules/AGENTS.md, skills/coord/SKILL.md)
  for (const [name, src] of [
    ['scripts/hook-handler.mjs', hookMjs],
    ['rules/AGENTS.md', rulesMd],
    ['skills/coord/SKILL.md', skillMd],
  ]) {
    assert.match(src, /ONLY\s+`?image-generator`?\s+is allowed via `?invoke_subagent`?/i, `${name} must allow only image-generator via invoke_subagent`);
    assert.match(src, /(?:never|forbidden)[^\n]*browser|browser[^\n]*(?:forbidden|never)/i, `${name} must forbid direct Coordinator browser subagent calls`);
    assert.match(src, /dispatch_thread[^\n]*antigravity[^\n]*Webview/i, `${name} must route browser tasks to antigravity Worker Threads and warn on Webview contention`);
    assert.match(src, /send_message[^\n]*legacy idle [`"']?browser[`"']? subagent/i, `${name} must forbid Coordinator send_message to legacy idle browser subagents`);
    assert.match(src, /selected mode\\?'?s default engine is [`"']?codex[`"']? or [`"']?claude[`"']?/i, `${name} must specify selected mode default engine for browser thread engine override`);
    assert.match(src, /omit [`"']?engine[`"']? when it already defaults to [`"']?antigravity[`"']?/i, `${name} must preserve omitting engine when already defaulting to antigravity`);
    assert.match(src, /\.agents\/.*\.worktrees\//s, `${name} must document .agents/ and .worktrees/ whitelist`);
    assert.match(src, /plugin\.json.*README\*\.md.*package\.json.*hooks\.json/i, `${name} must forbid direct Coordinator edits to repo metadata/docs`);
    assert.match(src, /git status.*git log.*git branch --list.*git worktree list.*gh issue\|pr\|release view\/list/i, `${name} must restrict run_command to lightweight read-only metadata queries`);
    assert.match(src, /node --test.*npm test.*pytest/i, `${name} must explicitly ban direct test runs`);
    assert.match(src, /git commit.*merge.*cherry-pick.*rebase.*tag.*push/i, `${name} must explicitly ban direct git write/integration commands`);
    assert.match(src, /gh pr create\|merge.*gh release create\|edit.*npm publish/i, `${name} must explicitly ban direct gh/npm release commands`);
    assert.match(src, /run_command[\s\S]*bypass/i, `${name} must explicitly ban run_command write-bypass`);
    assert.match(
      src,
      /(?:createWorktree:\s*false[\s\S]{0,240}main-repo integration|main-repo integration[\s\S]{0,240}createWorktree:\s*false)/i,
      `${name} must delegate main-repo integration/release via createWorktree: false`,
    );
    assert.match(src, /read-only`? sandbox.*createWorktree:\s*false.*readonly.*review/i, `${name} must document Codex read-only sandbox enforcement`);
    assert.match(src, /antigravity.*readonly.*codex.*ask the user/i, `${name} must instruct asking user before overriding engine when readonly defaults to codex`);
    assert.match(src, /only after confirming.*execution result.*reporting.*to the user/i, `${name} must require confirming and reporting execution results before archiving shared-workspace threads`);
  }
  assert.match(skillMd, /createWorktree:\s*false/, 'skills/coord/SKILL.md must include createWorktree: false example');

  // 4. rules/AGENTS.md Section 2 clarifies worktree vs dedicated shared-workspace threads
  const sec2 = rulesMd.slice(rulesMd.indexOf('2. **Worker Thread Worktree Isolation**'));
  assert.match(sec2, /Only threads assigned an Isolated Worktree Path \(`createWorktree: true`\)/i);
  assert.match(sec2, /dedicated shared-workspace thread \(`createWorktree: false`\) for main-repo integration, regression verification, or release execution/i);

  // 5. buildCoordinatorDirective compacts [BOARD_ACTION] and [LEGACY_TOPIC_SPLIT_REQUEST]
  assert.match(hookMjs, /buildCoordinatorDirective[\s\S]*\[BOARD_ACTION\][\s\S]*\[LEGACY_TOPIC_SPLIT_REQUEST\][\s\S]*\[MEMORY_MIGRATION_REQUEST\]/);

  // 6. mcp/server.mjs dispatch_thread docs align createWorktree=false & Codex read-only sandbox guard
  assert.match(serverMjs, /createWorktree=false for read-only investigations, test\/build\/regression runs, and main-repo integration\/release execution/);
  assert.match(serverMjs, /Codex enforces read-only sandbox on createWorktree=false\/readonly\/review threads.*Antigravity engine.*ask the user/i);

  // 6b. DIRECTIVE_VERSION=27 (dec-469): all four surfaces unambiguously allow .agents/tasks/ auxiliary notes
  //     (e.g. tsk-037-panorama.md, notes.md) directly and restrict MCP-only enforcement to exact ^tsk-\d+\.md$
  for (const [name, src] of [
    ['scripts/hook-handler.mjs', hookMjs],
    ['rules/AGENTS.md', rulesMd],
    ['skills/coord/SKILL.md', skillMd],
    ['mcp/server.mjs', serverMjs],
  ]) {
    assert.doesNotMatch(src, /non-tsk-NNN\.md/i, `${name} must NOT use ambiguous non-tsk-NNN.md wording`);
    assert.match(
      src,
      /tsk-037-panorama\.md[\s\S]{0,160}(?:allowed|permitted|directly)/i,
      `${name} must explicitly allow direct edits to auxiliary notes like tsk-037-panorama.md`,
    );
    assert.match(src, /notes\.md/i, `${name} must include auxiliary notes.md example`);
    assert.match(
      src,
      /ONLY exact[^\n]*?\^tsk-\\\\?d\+\\\\?\.md\$[\s\S]{0,160}tsk-037\.md[\s\S]{0,160}manage_tasks[\s\S]{0,60}manage_task_todos/i,
      `${name} must limit MCP-only dossier discipline to exact ^tsk-\\d+\\.md$ files like tsk-037.md`,
    );
  }
  assert.match(
    hookMjs,
    /evaluateCoordinatorRepoEditGuard[\s\S]*?tsk-037-panorama\.md[\s\S]*?\^tsk-\\\\d\+\\\\\.md\$[\s\S]*?tsk-037\.md[\s\S]*?manage_tasks\/manage_task_todos/,
    'PreToolUse deny hint must align with auxiliary notes vs exact tsk-NNN.md whitelist wording',
  );

  // 7. Strict LF on .mjs files & zero U+00B7 across all touched surfaces
  for (const rel of [
    'lib/store.mjs',
    'scripts/hook-handler.mjs',
    'mcp/server.mjs',
    'tests/directive-v22-coordinator-boundary.test.mjs',
  ]) {
    const raw = readFileSync(join(REPO_ROOT, rel));
    assert.equal(raw.includes(Buffer.from('\r')), false, `${rel} must use strict LF line endings`);
    assert.equal(raw.toString('utf8').includes('\u00B7'), false, `${rel} must contain zero U+00B7 middle dots`);
  }
  for (const rel of ['rules/AGENTS.md', 'skills/coord/SKILL.md']) {
    const raw = readFileSync(join(REPO_ROOT, rel), 'utf8');
    assert.equal(raw.includes('\u00B7'), false, `${rel} must contain zero U+00B7 middle dots`);
  }
});

test('DIRECTIVE_VERSION=22 runtime: PreInvocation upgrades v21 -> v22, PreToolUse enforces whitelists without blocking run_command, and MCP tools/list matches', (t) => {
  const env = setupIsolatedEnv(t, 'pt-dv22-rt-');
  const repoDir = join(env.tempRoot, 'demo-repo');
  mkdirSync(join(repoDir, '.agents', 'tasks'), { recursive: true });
  mkdirSync(join(repoDir, '.agents', 'memory'), { recursive: true });
  mkdirSync(join(repoDir, '.worktrees', 'thr-497'), { recursive: true });
  writeFileSync(join(repoDir, 'plugin.json'), '{"name":"apt","version":"2.5.0"}\n', 'utf8');
  writeFileSync(join(repoDir, 'README.md'), '# APT\n', 'utf8');

  const key = normalizeKey(repoDir);
  const coordConv = 'conv-dv22-coord';
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: coordConv,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] V22Test',
    directiveVersion: 21,
  };
  saveRegistry(reg);

  // 1. PreInvocation upgrades v21 -> v22 and injects updated directive
  const preInv = runHook(
    'PreInvocation',
    { conversationId: coordConv, initialNumSteps: 12 },
    env,
  );
  const injected = (preInv.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n');
  assert.match(injected, /Strict Coordinator Boundary/i);
  assert.match(injected, /ONLY\s+`?image-generator`?\s+is allowed via `?invoke_subagent`?/i);
  assert.match(injected, /`browser`,\s*`research`,\s*`self`.*strictly forbidden/i);
  assert.match(injected, /dispatch_thread[^\n]*antigravity[^\n]*Webview/i);
  assert.match(injected, /send_message[^\n]*legacy idle [`"']?browser[`"']? subagent/i);
  assert.match(injected, /selected mode'?s default engine is [`"']?codex[`"']? or [`"']?claude[`"']?/i);
  assert.match(injected, /omit [`"']?engine[`"']? when it already defaults to [`"']?antigravity[`"']?/i);
  assert.match(injected, /\.agents\/.*\.worktrees\//i);
  assert.match(injected, /Prohibited direct actions \(do NOT use `run_command` to bypass\)/i);
  assert.match(injected, /Read-only investigation, test\/build\/regression runs, main-repo integration & release execution/);
  assert.match(injected, /Code\/doc\/version changes, bug fixes, or release-prep commits/);
  assert.match(injected, /`codex` enforces a `read-only` sandbox on all `createWorktree: false` \/ `readonly` \/ `review` threads.*`antigravity` engine.*ask the user first/i);
  assert.match(injected, /only after confirming execution results and reporting them to the user.*autonomously decide.*archive_thread/i);
  assert.match(injected, /\[BOARD_ACTION\]/);
  assert.match(injected, /\[LEGACY_TOPIC_SPLIT_REQUEST\]/);
  assert.match(injected, /\[MEMORY_MIGRATION_REQUEST\]/);
  assert.doesNotMatch(injected, /non-tsk-NNN\.md/i);
  assert.match(injected, /tsk-037-panorama\.md[\s\S]{0,160}allowed for direct `edit_file` \/ `write_file`/i);
  assert.match(
    injected,
    /ONLY exact canonical `\^tsk-\\d\+\\\.md\$` task dossiers such as `\.agents\/tasks\/tsk-037\.md` MUST go through `manage_tasks` & `manage_task_todos`/i,
  );
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[key].directiveVersion, 28);

  // 2. PreToolUse allows run_command (Plan B), image-generator (plain & quoted), .agents, .worktrees, and external Artifact
  for (const tc of [
    { name: 'run_command', args: { CommandLine: 'git status' } },
    { name: 'invoke_subagent', args: { TypeName: 'image-generator' } },
    { name: 'invoke_subagent', args: { TypeName: '"image-generator"' } },
    { name: 'write_file', args: { Path: join(repoDir, '.agents', 'tasks', 'tsk-034.md') } },
    { name: 'write_file', args: { Path: join(repoDir, '.agents', 'tasks', 'tsk-037-panorama.md') } },
    { name: 'edit_file', args: { Path: join(repoDir, '.agents', 'tasks', 'notes.md') } },
    { name: 'edit_file', args: { Path: join(repoDir, '.worktrees', 'thr-497', 'hooks.json') } },
    { name: 'write_file', args: { Path: join(env.appDataDir, 'brain', coordConv, 'notes.md') } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'allow', `Expected allow for ${JSON.stringify(tc)}`);
  }

  // 3. PreToolUse hard-blocks browser (plain/quoted/case), research, self, run_workflow, and bound-repo non-exempt files
  for (const tc of [
    { name: 'invoke_subagent', args: { TypeName: 'browser' } },
    { name: 'invoke_subagent', args: { TypeName: '"Browser"' } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'deny', `Expected deny for ${JSON.stringify(tc)}`);
    assert.match(out.reason, /apt_coordinator/);
    assert.match(out.reason, /dispatch_thread/);
    assert.match(out.reason, /createWorktree:\s*false/);
    assert.match(out.reason, /"antigravity"/);
    assert.match(out.reason, /send_message[^\n]*legacy idle browser subagent/i);
    assert.match(out.reason, /selected mode's default engine is codex or claude.*ask the user/i);
    assert.match(out.reason, /omit engine when it already defaults to ["`']?antigravity["`']?/i);
    assert.match(out.reason, /Webview/i);
  }

  // 3b. Non-coordinator Worker Threads and plain sessions are allowed to invoke browser subagent
  {
    const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = env.appDataDir;
    try {
      const reg = loadRegistry();
      const wk = normalizeKey(repoDir);
      reg.threads['thr-worker-browser-allow'] = {
        id: 'thr-worker-browser-allow',
        threadId: 'thr-worker-browser-allow',
        title: 'Worker browser task',
        conversationId: 'conv-worker-browser-allow',
        coordinatorId: coordConv,
        workspaceKey: wk,
        workspacePath: repoDir,
        repoRoot: repoDir,
        status: 'running',
        archived: false,
      };
      saveRegistry(reg);
    } finally {
      if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    }
    for (const nonCoordConv of ['conv-worker-browser-allow', 'conv-plain-session-allow']) {
      const workerAllowOut = runHook(
        'PreToolUse',
        {
          conversationId: nonCoordConv,
          toolCall: { name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Web Inspector', Prompt: 'Inspect page' } },
        },
        env,
      );
      assert.equal(workerAllowOut.decision, 'allow', `Expected allow for non-coordinator ${nonCoordConv}`);
    }
  }
  for (const tc of [
    { name: 'invoke_subagent', args: { TypeName: 'research' } },
    { name: 'invoke_subagent', args: { TypeName: 'self' } },
    { name: 'run_workflow', args: { Description: 'fan out' } },
    { name: 'edit_file', args: { Path: join(repoDir, 'plugin.json') } },
    { name: 'edit_file', args: { Path: join(repoDir, 'README.md') } },
    { name: 'write_file', args: { Path: join(repoDir, 'hooks.json') } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'deny', `Expected deny for ${JSON.stringify(tc)}`);
    assert.match(out.reason, /apt_coordinator/);
    assert.match(out.reason, /dispatch_thread/);
  }

  // 4. MCP tools/list exposes updated dispatch_thread schema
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
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
    encoding: 'utf8',
  });
  assert.equal(rpcRes.status, 0, rpcRes.stderr);
  const msgs = rpcRes.stdout
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const dispatchTool = msgs
    .find((m) => m.id === 2)
    ?.result?.tools?.find((tool) => tool.name === 'dispatch_thread');
  const manageTasksTool = msgs
    .find((m) => m.id === 2)
    ?.result?.tools?.find((tool) => tool.name === 'manage_tasks');
  assert.ok(dispatchTool);
  assert.ok(manageTasksTool);
  assert.match(dispatchTool.description, /createWorktree=false for read-only investigations, test\/build\/regression runs, and main-repo integration\/release execution/);
  assert.match(dispatchTool.description, /Codex enforces read-only sandbox on createWorktree=false\/readonly\/review threads.*Antigravity engine.*ask the user/i);
  assert.match(dispatchTool.inputSchema.properties.engine.description, /"codex" enforces read-only sandbox on all createWorktree=false\/readonly\/review threads.*require "antigravity".*ask the user first/i);
  assert.match(dispatchTool.inputSchema.properties.threadType.description, /main-repo integration\/release tasks/);
  assert.match(dispatchTool.inputSchema.properties.createWorktree.description, /bound-repo file\/version\/doc edits/);
  assert.doesNotMatch(manageTasksTool.description, /non-tsk-NNN\.md/i);
  assert.match(manageTasksTool.description, /tsk-037-panorama\.md[\s\S]{0,120}allowed for direct `edit_file` \/ `write_file`/i);
  assert.match(
    manageTasksTool.description,
    /ONLY exact canonical `\.agents\/tasks\/tsk-NNN\.md` \(`\^tsk-\\d\+\\\.md\$`[\s\S]{0,80}\.agents\/tasks\/tsk-037\.md`\) task dossiers MUST be maintained via `manage_tasks` \/ `manage_task_todos`/i,
  );

  // 5. P2-1: buildWorkerPrompt shared-checkout guidance preserves default read-only guard while allowing Coordinator-authorized integration/verification/release
  const zhSharedPrompt = buildWorkerPrompt({
    threadId: 'thr-501',
    title: '执行主仓集成与全量验证',
    taskPrompt: '在主仓合入并通过全量测试。',
    worktreePath: '',
    repoRoot: repoDir,
    branch: '',
    baseRef: 'dev',
    memoryText: '',
  });
  assert.match(zhSharedPrompt, /## 工作区上下文（只读 \/ 共享检出）/);
  assert.match(zhSharedPrompt, /不要修改或覆盖受跟踪的文件——除非用户在本线程中明确要求，或下方总控任务指令明确授权执行主仓集成、验证或发版操作/);

  const enSharedPrompt = buildWorkerPrompt({
    threadId: 'thr-502',
    title: 'Integrate and verify main repo',
    taskPrompt: 'Merge dev into main and run full tests.',
    worktreePath: '',
    repoRoot: repoDir,
    branch: '',
    baseRef: 'main',
    memoryText: '',
  });
  assert.match(enSharedPrompt, /## Workspace Context \(Read-Only \/ Shared Checkout\)/);
  assert.match(enSharedPrompt, /do NOT edit or overwrite tracked files — unless explicitly instructed by the user in this thread or explicitly authorized in the Coordinator Task Instructions below for main-repo integration, verification, or release execution/);
});
