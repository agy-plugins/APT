import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { loadRegistry, normalizeKey, saveRegistry } from '../lib/store.mjs';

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
  assert.equal(preToolEntries[0].matcher, 'invoke_subagent|run_workflow|edit_file|write_file');
  assert.equal(preToolEntries.some((entry) => String(entry?.matcher || '').includes('run_command')), false);

  // 2. DIRECTIVE_VERSION bumped to 22
  assert.match(hookMjs, /const\s+DIRECTIVE_VERSION\s*=\s*22\s*;/);

  // 3. Three-surface whitelist parity (hook-handler.mjs, rules/AGENTS.md, skills/coord/SKILL.md)
  for (const [name, src] of [
    ['scripts/hook-handler.mjs', hookMjs],
    ['rules/AGENTS.md', rulesMd],
    ['skills/coord/SKILL.md', skillMd],
  ]) {
    assert.match(src, /browser.*image-generator/i, `${name} must allow browser and image-generator`);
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
  }

  // 4. rules/AGENTS.md Section 2 clarifies worktree vs dedicated shared-workspace threads
  const sec2 = rulesMd.slice(rulesMd.indexOf('2. **Worker Thread Worktree Isolation**'));
  assert.match(sec2, /Only threads assigned an Isolated Worktree Path \(`createWorktree: true`\)/i);
  assert.match(sec2, /dedicated shared-workspace thread \(`createWorktree: false`\) for main-repo integration, regression verification, or release execution/i);

  // 5. buildCoordinatorDirective compacts [BOARD_ACTION] and [LEGACY_TOPIC_SPLIT_REQUEST]
  assert.match(hookMjs, /buildCoordinatorDirective[\s\S]*\[BOARD_ACTION\][\s\S]*\[LEGACY_TOPIC_SPLIT_REQUEST\][\s\S]*\[MEMORY_MIGRATION_REQUEST\]/);

  // 6. mcp/server.mjs dispatch_thread docs align createWorktree=false for tests & main-repo integration/release
  assert.match(serverMjs, /createWorktree=false for read-only investigations, test\/build\/regression runs, and main-repo integration\/release execution/);

  // 7. Strict LF on .mjs files & zero U+00B7 across all touched surfaces
  for (const rel of [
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
  assert.match(injected, /browser.*image-generator/i);
  assert.match(injected, /\.agents\/.*\.worktrees\//i);
  assert.match(injected, /Prohibited direct actions \(do NOT use `run_command` to bypass\)/i);
  assert.match(injected, /Read-only investigation, test\/build\/regression runs, main-repo integration & release execution/);
  assert.match(injected, /Code\/doc\/version changes, bug fixes, or release-prep commits/);
  assert.match(injected, /\[BOARD_ACTION\]/);
  assert.match(injected, /\[LEGACY_TOPIC_SPLIT_REQUEST\]/);
  assert.match(injected, /\[MEMORY_MIGRATION_REQUEST\]/);
  assert.equal(loadRegistry({ bypassCache: true }).coordinators[key].directiveVersion, 22);

  // 2. PreToolUse allows run_command (Plan B), browser, image-generator, .agents, .worktrees, and external Artifact
  for (const tc of [
    { name: 'run_command', args: { CommandLine: 'git status' } },
    { name: 'invoke_subagent', args: { TypeName: 'browser' } },
    { name: 'invoke_subagent', args: { TypeName: 'image-generator' } },
    { name: 'write_file', args: { Path: join(repoDir, '.agents', 'tasks', 'tsk-034.md') } },
    { name: 'edit_file', args: { Path: join(repoDir, '.worktrees', 'thr-497', 'hooks.json') } },
    { name: 'write_file', args: { Path: join(env.appDataDir, 'brain', coordConv, 'notes.md') } },
  ]) {
    const out = runHook('PreToolUse', { conversationId: coordConv, toolCall: tc }, env);
    assert.equal(out.decision, 'allow', `Expected allow for ${JSON.stringify(tc)}`);
  }

  // 3. PreToolUse denies research/self/run_workflow and bound-repo non-exempt files (plugin.json, README.md, hooks.json)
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
  assert.ok(dispatchTool);
  assert.match(dispatchTool.description, /createWorktree=false for read-only investigations, test\/build\/regression runs, and main-repo integration\/release execution/);
  assert.match(dispatchTool.inputSchema.properties.threadType.description, /main-repo integration\/release tasks/);
  assert.match(dispatchTool.inputSchema.properties.createWorktree.description, /bound-repo file\/version\/doc edits/);
});
