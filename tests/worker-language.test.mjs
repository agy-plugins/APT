import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

import {
  buildWorkerPrompt,
  detectPromptLanguage,
  loadRegistry,
  saveRegistry,
} from '../lib/store.mjs';
import {
  extractLatestAssistantText,
  extractThreadCompletion,
  FINAL_SUMMARY_HEADING_RE,
  parseThreadTranscript,
  scanPendingBackgroundTasks,
} from '../lib/transcript.mjs';

function createTempEnv(t, prefix = 'pt-lang-') {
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

function writeTranscript(appDataDir, convId, steps) {
  const txDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const txPath = join(txDir, 'transcript.jsonl');
  writeFileSync(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return txPath;
}

test('hook-handler v18 directive, SKILL.md, rules/AGENTS.md, and MCP schema enforce user-language matching and mode-based archiving policy', (t) => {
  const hookHandler = readFileSync(new URL('../scripts/hook-handler.mjs', import.meta.url), 'utf8');
  const skillMd = readFileSync(new URL('../skills/coord/SKILL.md', import.meta.url), 'utf8');
  const rulesMd = readFileSync(new URL('../rules/AGENTS.md', import.meta.url), 'utf8');
  const serverMjs = readFileSync(new URL('../mcp/server.mjs', import.meta.url), 'utf8');

  assert.match(hookHandler, /const\s+DIRECTIVE_VERSION\s*=\s*28\s*;/);
  assert.match(skillMd, /Follow the User's Language/i);
  assert.match(skillMd, /title.*taskPrompt.*active conversation language/i);
  assert.match(skillMd, /Read-only.*`createWorktree:\s*false`.*autonomously decide.*`archive_thread`.*without asking the user/i);
  assert.match(
    skillMd,
    /Worktree threads.*`createWorktree:\s*true`.*NOT.*auto-archive before user acceptance.*once the user confirms acceptance.*automatically call `archive_thread`/i,
  );
  assert.doesNotMatch(skillMd, /NEVER auto-archive/i);
  assert.doesNotMatch(skillMd, /archive Worktree code threads once confirmed merged/i);
  assert.match(rulesMd, /title.*taskPrompt.*active conversation language/i);
  assert.match(rulesMd, /read-only.*`createWorktree:\s*false`.*autonomously decide.*`archive_thread`.*without asking the user/i);
  assert.match(
    rulesMd,
    /Worktree threads.*`createWorktree:\s*true`.*NOT.*auto-archive before user acceptance.*once the user confirms acceptance.*automatically call `archive_thread`/i,
  );
  assert.doesNotMatch(rulesMd, /NEVER auto-archive/i);
  assert.doesNotMatch(rulesMd, /archive Worktree code threads once confirmed merged/i);
  assert.match(rulesMd, /### Thread Summary.*### 线程总结/);
  assert.match(serverMjs, /user\\'s active language|user's active language/i);

  const env = createTempEnv(t, 'pt-lang-hook-');
  const ws = join(env.tempRoot, 'repo');
  const reg = loadRegistry();
  reg.coordinators['__lang_hook__'] = {
    key: '__lang_hook__',
    conversationId: 'conv-lang-coord-001',
    workspacePath: ws,
    repoRoot: ws,
    title: '[Coordinator] LangTest',
    directiveVersion: 15,
  };
  saveRegistry(reg);

  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const res = spawnSync(
    process.execPath,
    ['scripts/hook-handler.mjs', 'PreInvocation'],
    {
      cwd: repoRoot,
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      }),
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-lang-coord-001',
        initialNumSteps: 6,
      }),
      encoding: 'utf8',
    },
  );

  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  const directive = out?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.match(directive, /Match the user's language/i);
  assert.match(directive, /`title` and `taskPrompt`/);
  assert.match(directive, /same language/i);
  assert.match(directive, /Read-only.*`createWorktree: false`.*autonomously decide.*`archive_thread`.*without asking the user/i);
  assert.match(
    directive,
    /Worktree threads.*`createWorktree: true`.*NOT.*auto-archive before user acceptance.*once the user confirms acceptance.*automatically call `archive_thread`/i,
  );
  assert.doesNotMatch(directive, /NEVER auto-archive/i);
  assert.doesNotMatch(directive, /archive Worktree code threads once confirmed merged/i);
  assert.equal(loadRegistry().coordinators['__lang_hook__'].directiveVersion, 28);
});

test('detectPromptLanguage and buildWorkerPrompt localize Chinese tasks and preserve English templates', () => {
  assert.equal(detectPromptLanguage('修复 OAuth 刷新竞态', '请排查 lib/auth.mjs'), 'zh');
  assert.equal(detectPromptLanguage('Fix OAuth race', '请在 worktree 中修复并提交'), 'zh');
  assert.equal(detectPromptLanguage('Fix OAuth race', 'Inspect lib/auth.mjs and add unit tests.'), 'en');
  assert.equal(detectPromptLanguage('バグ修正', 'テストを追加してください'), 'en');

  const zhWorktreePrompt = buildWorkerPrompt({
    threadId: 'thr-020',
    title: '固化子线程语言跟随',
    taskPrompt: '请更新提示模板并补充单元测试。',
    worktreePath: 'C:\\worktrees\\repo\\thr-020',
    repoRoot: 'C:\\repo',
    branch: 'thread/thr-020',
    baseRef: 'main',
    memoryText: '- 共享约定 A',
  });
  assert.match(zhWorktreePrompt, /^# 子线程任务分配: \[thr-020\] 固化子线程语言跟随/);
  assert.match(zhWorktreePrompt, /## 隔离工作区与 Git 分支/);
  assert.match(zhWorktreePrompt, /## 进度清单与首轮并行调用/);
  assert.match(zhWorktreePrompt, /## 继承的项目共享记忆/);
  assert.match(zhWorktreePrompt, /## 任务指令\n请更新提示模板并补充单元测试。/);
  assert.match(zhWorktreePrompt, /## 完成与汇报规范/);
  assert.match(zhWorktreePrompt, /与上方任务指令相同的语言/);
  assert.match(zhWorktreePrompt, /本地 MCP `cwd` 护栏[\s\S]*agy-fast[\s\S]*batch_search[\s\S]*quick_outline[\s\S]*read_slices[\s\S]*apply_edits[\s\S]*run_checks[\s\S]*C:\\worktrees\\repo\\thr-020/);
  assert.match(
    zhWorktreePrompt,
    /可用工具列表包含 `update_steps` 且任务含 3 个及以上独立步骤.*首轮即与首个读\/查工具并行调用 `update_steps`（3-6 步）.*阶段切换及收尾时更新状态/,
  );
  assert.match(
    zhWorktreePrompt,
    /没有 `update_steps` 则忽略.*切勿凭空臆造调用/,
  );
  assert.match(zhWorktreePrompt, /### 线程总结/);

  const zhReadOnlyPrompt = buildWorkerPrompt({
    threadId: 'thr-021',
    title: '排查定时任务阻塞',
    taskPrompt: '只读检查调度器为什么没有触发。',
    worktreePath: '',
    repoRoot: 'C:\\repo',
    branch: '',
    baseRef: 'main',
    memoryText: '',
  });
  assert.match(zhReadOnlyPrompt, /^# 子线程任务分配: \[thr-021\] 排查定时任务阻塞/);
  assert.match(zhReadOnlyPrompt, /## 工作区上下文（只读 \/ 共享检出）/);
  assert.doesNotMatch(zhReadOnlyPrompt, /## 隔离工作区与 Git 分支/);
  assert.doesNotMatch(zhReadOnlyPrompt, /本地 MCP `cwd` 护栏/);
  assert.match(
    zhReadOnlyPrompt,
    /首轮即与首个读\/查工具并行调用 `update_steps`（3-6 步）/,
  );

  const enWorktreePrompt = buildWorkerPrompt({
    threadId: 'thr-022',
    title: 'Fix OAuth refresh race',
    taskPrompt: 'Fix token refresh locking and add unit tests.',
    worktreePath: 'C:\\worktrees\\repo\\thr-022',
    repoRoot: 'C:\\repo',
    branch: 'thread/thr-022',
    baseRef: 'main',
    memoryText: '- Shared rule A',
  });
  assert.match(enWorktreePrompt, /^# Worker Thread Assignment: \[thr-022\] Fix OAuth refresh race/);
  assert.match(enWorktreePrompt, /## Isolated Workspace & Git Branch/);
  assert.match(enWorktreePrompt, /## Progress Checklist & Initial-Turn Parallelism/);
  assert.match(enWorktreePrompt, /## Inherited Project Memory/);
  assert.match(enWorktreePrompt, /## Task Instructions\nFix token refresh locking and add unit tests\./);
  assert.match(enWorktreePrompt, /## Completion & Handback Protocol/);
  assert.match(enWorktreePrompt, /same language as the Task Instructions above/);
  assert.match(enWorktreePrompt, /Local MCP `cwd` Guard[\s\S]*agy-fast[\s\S]*batch_search[\s\S]*quick_outline[\s\S]*read_slices[\s\S]*apply_edits[\s\S]*run_checks[\s\S]*C:\\worktrees\\repo\\thr-022/);
  assert.match(
    enWorktreePrompt,
    /If `update_steps` is available in your tool list and the task involves 3 or more distinct steps, invoke it in parallel with your first read\/search tool call on the initial turn \(3-6 steps\), and update step statuses on stage transitions and completion/,
  );
  assert.match(
    enWorktreePrompt,
    /If `update_steps` is not present in your tool list, ignore this instruction and never fabricate or hallucinate a call\./,
  );
  assert.match(enWorktreePrompt, /### Thread Summary/);

  const enReadOnlyPrompt = buildWorkerPrompt({
    threadId: 'thr-023',
    title: 'Inspect scheduler stall',
    taskPrompt: 'Inspect why the scheduler does not trigger.',
    worktreePath: '',
    repoRoot: 'C:\\repo',
    branch: '',
    baseRef: 'main',
    memoryText: '',
  });
  assert.match(enReadOnlyPrompt, /^# Worker Thread Assignment: \[thr-023\] Inspect scheduler stall/);
  assert.match(enReadOnlyPrompt, /## Workspace Context \(Read-Only \/ Shared Checkout\)/);
  assert.doesNotMatch(enReadOnlyPrompt, /Local MCP `cwd` Guard/);
  assert.match(
    enReadOnlyPrompt,
    /invoke it in parallel with your first read\/search tool call on the initial turn \(3-6 steps\)/,
  );
});

test('buildWorkerPrompt front-loads unique update_steps guidance with tool-availability guard across all workspace modes', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-lang-order-');
  const nowIso = new Date().toISOString();

  const cases = [
    {
      label: 'zh-worktree',
      input: {
        threadId: 'thr-143-a',
        title: '重构任务模板',
        taskPrompt: '调整提示词顺序并运行全量测试。',
        worktreePath: 'C:\\worktrees\\repo\\thr-143-a',
        repoRoot: 'C:\\repo',
        branch: 'thread/thr-143-a',
        baseRef: 'dev',
        memoryText: '- 共享约束',
      },
      roleHeading: '## 隔离工作区与 Git 分支',
      guidanceHeading: '## 进度清单与首轮并行调用',
      memoryHeading: '## 继承的项目共享记忆',
      taskHeading: '## 任务指令',
      completionHeading: '## 完成与汇报规范',
      parallelRe: /首轮即与首个读\/查工具并行调用 `update_steps`（3-6 步）/,
      guardRe: /没有 `update_steps` 则忽略.*切勿凭空臆造调用/,
    },
    {
      label: 'zh-readonly-with-root',
      input: {
        threadId: 'thr-143-b',
        title: '只读核查构建脚本',
        taskPrompt: '检查构建配置是否存在路径问题。',
        worktreePath: '',
        repoRoot: 'C:\\repo',
        branch: '',
        baseRef: 'dev',
        memoryText: '- 共享约束',
      },
      roleHeading: '## 工作区上下文（只读 / 共享检出）',
      guidanceHeading: '## 进度清单与首轮并行调用',
      memoryHeading: '## 继承的项目共享记忆',
      taskHeading: '## 任务指令',
      completionHeading: '## 完成与汇报规范',
      parallelRe: /首轮即与首个读\/查工具并行调用 `update_steps`（3-6 步）/,
      guardRe: /没有 `update_steps` 则忽略.*切勿凭空臆造调用/,
    },
    {
      label: 'zh-readonly-no-root',
      input: {
        threadId: 'thr-143-c',
        title: '纯设计方案评审',
        taskPrompt: '评估接口协议兼容性并给出结论。',
        worktreePath: '',
        repoRoot: '',
        branch: '',
        baseRef: '',
        memoryText: '',
      },
      roleHeading: '# 子线程任务分配: [thr-143-c] 纯设计方案评审',
      guidanceHeading: '## 进度清单与首轮并行调用',
      memoryHeading: '',
      taskHeading: '## 任务指令',
      completionHeading: '## 完成与汇报规范',
      parallelRe: /首轮即与首个读\/查工具并行调用 `update_steps`（3-6 步）/,
      guardRe: /没有 `update_steps` 则忽略.*切勿凭空臆造调用/,
    },
    {
      label: 'en-worktree',
      input: {
        threadId: 'thr-143-d',
        title: 'Reorder prompt sections',
        taskPrompt: 'Move checklist guidance near the top and verify tests.',
        worktreePath: 'C:\\worktrees\\repo\\thr-143-d',
        repoRoot: 'C:\\repo',
        branch: 'thread/thr-143-d',
        baseRef: 'dev',
        memoryText: '- Shared rule',
      },
      roleHeading: '## Isolated Workspace & Git Branch',
      guidanceHeading: '## Progress Checklist & Initial-Turn Parallelism',
      memoryHeading: '## Inherited Project Memory',
      taskHeading: '## Task Instructions',
      completionHeading: '## Completion & Handback Protocol',
      parallelRe: /invoke it in parallel with your first read\/search tool call on the initial turn \(3-6 steps\)/,
      guardRe: /If `update_steps` is not present in your tool list, ignore this instruction and never fabricate or hallucinate a call\./,
    },
    {
      label: 'en-readonly-with-root',
      input: {
        threadId: 'thr-143-e',
        title: 'Inspect build config',
        taskPrompt: 'Review package scripts in read-only mode.',
        worktreePath: '',
        repoRoot: 'C:\\repo',
        branch: '',
        baseRef: 'dev',
        memoryText: '- Shared rule',
      },
      roleHeading: '## Workspace Context (Read-Only / Shared Checkout)',
      guidanceHeading: '## Progress Checklist & Initial-Turn Parallelism',
      memoryHeading: '## Inherited Project Memory',
      taskHeading: '## Task Instructions',
      completionHeading: '## Completion & Handback Protocol',
      parallelRe: /invoke it in parallel with your first read\/search tool call on the initial turn \(3-6 steps\)/,
      guardRe: /If `update_steps` is not present in your tool list, ignore this instruction and never fabricate or hallucinate a call\./,
    },
    {
      label: 'en-readonly-no-root',
      input: {
        threadId: 'thr-143-f',
        title: 'Review API contract',
        taskPrompt: 'Evaluate backward compatibility of the payload.',
        worktreePath: '',
        repoRoot: '',
        branch: '',
        baseRef: '',
        memoryText: '',
      },
      roleHeading: '# Worker Thread Assignment: [thr-143-f] Review API contract',
      guidanceHeading: '## Progress Checklist & Initial-Turn Parallelism',
      memoryHeading: '',
      taskHeading: '## Task Instructions',
      completionHeading: '## Completion & Handback Protocol',
      parallelRe: /invoke it in parallel with your first read\/search tool call on the initial turn \(3-6 steps\)/,
      guardRe: /If `update_steps` is not present in your tool list, ignore this instruction and never fabricate or hallucinate a call\./,
    },
  ];

  for (const [idx, c] of cases.entries()) {
    const prompt = buildWorkerPrompt(c.input);

    // 1. Strict top-to-bottom ordering: role/isolation < guidance < (memory if present) < task < completion
    const roleIdx = prompt.indexOf(c.roleHeading);
    const guidanceIdx = prompt.indexOf(c.guidanceHeading);
    const taskIdx = prompt.indexOf(c.taskHeading);
    const compIdx = prompt.indexOf(c.completionHeading);
    assert.ok(roleIdx >= 0, `${c.label}: missing role heading`);
    assert.ok(guidanceIdx > roleIdx, `${c.label}: guidance must come after role/isolation section`);
    assert.ok(taskIdx > guidanceIdx, `${c.label}: guidance must come before task instructions`);
    assert.ok(compIdx > taskIdx, `${c.label}: completion protocol must follow task instructions`);
    if (c.memoryHeading) {
      const memIdx = prompt.indexOf(c.memoryHeading);
      assert.ok(memIdx > guidanceIdx && memIdx < taskIdx, `${c.label}: memory must sit between guidance and task`);
    }

    // 2. Deduplication & clean completion renumbering (no leftover update_steps in completion protocol)
    const guidanceOccurrences = prompt.split(c.guidanceHeading).length - 1;
    assert.equal(guidanceOccurrences, 1, `${c.label}: guidance heading must appear exactly once`);
    const completionSection = prompt.slice(compIdx);
    assert.doesNotMatch(completionSection, /update_steps/, `${c.label}: completion section must not contain update_steps`);
    assert.match(completionSection, /^1\. /m, `${c.label}: completion item 1 missing`);
    assert.match(completionSection, /^2\. /m, `${c.label}: completion item 2 missing`);
    assert.match(completionSection, /^3\. /m, `${c.label}: completion item 3 missing`);
    assert.doesNotMatch(completionSection, /^4\. /m, `${c.label}: completion item 4 must be removed`);

    // 3. Parallel 3-6 steps + tool-availability guard
    assert.match(prompt, c.parallelRe, `${c.label}: missing 3-6 step initial-turn parallel requirement`);
    assert.match(prompt, c.guardRe, `${c.label}: missing tool-availability guard`);

    // 4. Backward-compatible transcript brief split: guidance stays in contextText, taskText stays pure
    const convId = `conv-lang-order-${idx}`;
    writeTranscript(appDataDir, convId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
      },
    ]);
    const timeline = parseThreadTranscript(convId);
    assert.equal(timeline.items[0]?.kind, 'task_brief', `${c.label}: expected task_brief`);
    assert.equal(timeline.items[0]?.taskText, c.input.taskPrompt, `${c.label}: taskText must stay unpolluted`);
    assert.doesNotMatch(timeline.items[0]?.taskText || '', /update_steps/, `${c.label}: taskText leaked update_steps`);
    assert.match(
      timeline.items[0]?.contextText || '',
      new RegExp(c.guidanceHeading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      `${c.label}: contextText must preserve front-loaded guidance`,
    );
  }
});

test('transcript parser splits Chinese & English worker briefs and extracts summaries without breaking clearOnFinalSummary', (t) => {
  const { appDataDir } = createTempEnv(t, 'pt-lang-tx-');
  const nowIso = new Date().toISOString();

  // 1. Verify FINAL_SUMMARY_HEADING_RE matches English, Simplified Chinese, and Traditional Chinese headings
  for (const heading of [
    '### Thread Summary',
    '### 线程总结',
    '### 線程總結',
    '### 任务总结',
    '### 核心结论',
    '## 总结',
  ]) {
    assert.equal(FINAL_SUMMARY_HEADING_RE.test(heading), true, `should match ${heading}`);
  }

  // 2. Chinese worker prompt + orphaned bg task + ### 线程总结
  const zhConvId = 'conv-lang-zh-12345678';
  const zhPrompt = buildWorkerPrompt({
    threadId: 'thr-030',
    title: '中文任务测试',
    taskPrompt: '分析日志并修复解析问题。',
    worktreePath: 'C:\\worktrees\\repo\\thr-030',
    repoRoot: 'C:\\repo',
    branch: 'thread/thr-030',
    baseRef: 'main',
    memoryText: '- 共享记忆内容',
  });
  const zhSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: `<USER_REQUEST>\n${zhPrompt}\n</USER_REQUEST>`,
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      tool_calls: [
        { name: 'run_command', args: { CommandLine: '"node --test"', toolSummary: '"Run tests"' } },
      ],
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: nowIso,
      content: `Tool is running as a background task with task id: ${zhConvId}/task-1`,
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      content: '已完成全部排查。\n\n### 线程总结\n- **根因**：中文模板未被拆分识别\n- **修改文件**：`lib/transcript.mjs`',
    },
  ];
  const zhTxPath = writeTranscript(appDataDir, zhConvId, zhSteps);

  const zhTimeline = parseThreadTranscript(zhConvId);
  assert.equal(zhTimeline.items[0]?.kind, 'task_brief');
  assert.equal(zhTimeline.items[0]?.taskText, '分析日志并修复解析问题。');
  assert.match(zhTimeline.items[0]?.contextText || '', /# 子线程任务分配: \[thr-030\] 中文任务测试/);
  const zhFinalAssistant = zhTimeline.items.find((it) => it.kind === 'assistant');
  assert.equal(zhFinalAssistant?.isFinalReply, true);

  assert.equal(
    scanPendingBackgroundTasks(zhSteps, 45 * 60 * 1000, {
      conversationId: zhConvId,
      clearOnFinalSummary: true,
    }).length,
    0,
  );
  const zhComp = extractThreadCompletion(zhConvId, zhTxPath);
  assert.equal(zhComp.waitingOnBackgroundTask, false);
  assert.match(zhComp.cardSummary, /中文模板未被拆分识别/);
  assert.doesNotMatch(zhComp.cardSummary, /已完成全部排查/);

  const zhLatest = extractLatestAssistantText(zhConvId, zhTxPath);
  assert.match(zhLatest.cardSummary, /中文模板未被拆分识别/);

  // 3. English worker prompt + ### Thread Summary regression check
  const enConvId = 'conv-lang-en-12345678';
  const enPrompt = buildWorkerPrompt({
    threadId: 'thr-031',
    title: 'English task test',
    taskPrompt: 'Analyze logs and fix parser.',
    worktreePath: 'C:\\worktrees\\repo\\thr-031',
    repoRoot: 'C:\\repo',
    branch: 'thread/thr-031',
    baseRef: 'main',
    memoryText: '- Shared note',
  });
  const enSteps = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: nowIso,
      content: `<USER_REQUEST>\n${enPrompt}\n</USER_REQUEST>`,
    },
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: nowIso,
      content: 'All checks passed.\n\n### Thread Summary\n- Fixed parser edge case in lib/transcript.mjs.',
    },
  ];
  const enTxPath = writeTranscript(appDataDir, enConvId, enSteps);

  const enTimeline = parseThreadTranscript(enConvId);
  assert.equal(enTimeline.items[0]?.kind, 'task_brief');
  assert.equal(enTimeline.items[0]?.taskText, 'Analyze logs and fix parser.');
  assert.match(enTimeline.items[0]?.contextText || '', /# Worker Thread Assignment: \[thr-031\] English task test/);

  const enComp = extractThreadCompletion(enConvId, enTxPath);
  assert.equal(enComp.waitingOnBackgroundTask, false);
  assert.match(enComp.cardSummary, /Fixed parser edge case/);
  assert.doesNotMatch(enComp.cardSummary, /All checks passed/);

  // 4. LF line endings check for all modified/added .mjs files
  for (const rel of [
    '../scripts/hook-handler.mjs',
    '../lib/store.mjs',
    '../lib/transcript.mjs',
    '../mcp/server.mjs',
    '../tests/worker-language.test.mjs',
    '../tests/settings-default-model.test.mjs',
  ]) {
    const raw = readFileSync(new URL(rel, import.meta.url));
    assert.ok(!raw.includes(Buffer.from('\r')), `${rel} must use LF line endings`);
  }
});
