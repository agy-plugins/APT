import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import vm from 'node:vm';

const execFileAsync = promisify(execFile);

import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  discoverSlashCatalog,
  extractLeadingSlashCommand,
  formatSkillTriggerBlock,
  HOST_MAIN_WINDOW_COMMANDS,
  parseSkillFrontmatter,
  resetSlashCatalogCache,
  resolveAuthorizedSkill,
  SKILL_TRIGGER_END,
  SKILL_TRIGGER_START,
  stripSkillTriggerBlocks,
} from '../lib/slash-commands.mjs';
import {
  listScopedSlashCommands,
  loadRegistry,
  normalizeKey,
  saveRegistry,
  sendThreadMessage,
} from '../lib/store.mjs';
import { parseThreadTranscript, resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function createTempEnv(t, prefix = 'pt-slash-cmd-') {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(tempRoot, 'home');
  const geminiDir = join(homeDir, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'project-threads');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(join(appDataDir, 'builtin', 'skills'), { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetSlashCatalogCache();

  t.after(() => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetSlashCatalogCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // Ignore Windows temp lock
    }
  });

  return { tempRoot, homeDir, geminiDir, appDataDir, stateDir };
}

function writeSkill(baseSkillsDir, dirName, content) {
  const dir = join(baseSkillsDir, dirName);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  writeFileSync(file, content, 'utf8');
  return file;
}

function writePlugin(basePluginsDir, dirName, manifestObj, skills = {}) {
  const pluginDir = join(basePluginsDir, dirName);
  mkdirSync(pluginDir, { recursive: true });
  if (manifestObj !== null) {
    writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify(manifestObj, null, 2), 'utf8');
  }
  const skillsDir = join(pluginDir, 'skills');
  for (const [skillDirName, content] of Object.entries(skills)) {
    writeSkill(skillsDir, skillDirName, content);
  }
  return pluginDir;
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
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
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
      handler(req, res, parsed);
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const address = `127.0.0.1:${server.address().port}`;
      process.env.ANTIGRAVITY_LS_ADDRESS = address;
      process.env.ANTIGRAVITY_CSRF_TOKEN = 'csrf-slash-test';
      resetLsEndpointCache();
      t.after(() => new Promise((r) => server.close(r)));
      resolveListen({ address, requests });
    });
  });
}

function writeMockAgentApi(tempRoot, logFile) {
  const jsFile = join(tempRoot, 'mock-agentapi.mjs');
  writeFileSync(
    jsFile,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: 'ok' } } }));
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmdFile = join(tempRoot, 'mock-agentapi.cmd');
    writeFileSync(cmdFile, `@echo off\r\n"${process.execPath}" "${jsFile}" %*\r\n`, 'utf8');
    return cmdFile;
  }
  const shFile = join(tempRoot, 'mock-agentapi.sh');
  writeFileSync(shFile, `#!/bin/sh\nexec "${process.execPath}" "${jsFile}" "$@"\n`, 'utf8');
  chmodSync(shFile, 0o755);
  return shFile;
}

function writeTranscript(appDataDir, convId, steps) {
  const txDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(txDir, { recursive: true });
  const txPath = join(txDir, 'transcript.jsonl');
  writeFileSync(txPath, `${steps.map((s) => JSON.stringify(s)).join('\n')}\n`, 'utf8');
  return txPath;
}

function extractFunctionSource(source, fnName) {
  let start = source.indexOf(`async function ${fnName}(`);
  if (start === -1) start = source.indexOf(`function ${fnName}(`);
  assert.notEqual(start, -1, `${fnName} must exist in sidecars/threads/app.js`);
  const bodyStart = source.indexOf('{', source.indexOf(')', start));
  assert.notEqual(bodyStart, -1, `Could not find body brace for ${fnName}`);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

test('Issue #10 frontmatter parser: name fallback, multiline folded/literal description, disable-slash-command filtering, disable-model-invocation retention, and malformed degradation', () => {
  const folded = parseSkillFrontmatter(
    `\uFEFF---\r\nname: antigravity-guide\r\ndescription: >-\r\n  First folded line\r\n  second line.\r\n\r\n  Next paragraph.\r\nmetadata:\r\n  icon: hub\r\n---\r\n# Guide\r\n`,
    'antigravity_guide',
  );
  assert.equal(folded.name, 'antigravity-guide');
  assert.equal(folded.description, 'First folded line second line. Next paragraph.');
  assert.equal(folded.disableSlashCommand, false);
  assert.equal(folded.disableModelInvocation, false);

  const literal = parseSkillFrontmatter(
    `---\ndescription: |\n  Line one\n  Line two\ndisable-model-invocation: true\n---\nBody text\n`,
    'fallback_dir',
  );
  assert.equal(literal.name, 'fallback_dir');
  assert.equal(literal.description, 'Line one Line two');
  assert.equal(literal.disableSlashCommand, false);
  assert.equal(literal.disableModelInvocation, true);

  const disabledSlash = parseSkillFrontmatter(
    `---\nname: swarm_monitor\ndescription: Internal monitor\ndisable-slash-command: "true"\n---\n`,
    'swarm_monitor',
  );
  assert.equal(disabledSlash.disableSlashCommand, true);

  const malformed = parseSkillFrontmatter(
    `---\nname: broken\nno closing delimiter\n`,
    'broken_dir',
  );
  assert.equal(malformed.name, 'broken_dir');
  assert.equal(malformed.disableSlashCommand, false);

  const noFrontmatter = parseSkillFrontmatter(
    `# Plain Skill\n\nFirst plain summary line.\n`,
    'plain_dir',
  );
  assert.equal(noFrontmatter.name, 'plain_dir');
  assert.equal(noFrontmatter.description, 'First plain summary line.');
  assert.equal(noFrontmatter.disableSlashCommand, false);

  // P2-3: Unquoted scalars strip trailing whitespace + # comments while preserving quoted hashes & URL fragments
  const withYamlComments = parseSkillFrontmatter(
    `---\nname: my-cmd # internal alias\ndescription: "Quoted # kept" # trailing comment\ndisable-slash-command: true # internal\n---\nBody text\n`,
    'yaml_comment_dir',
  );
  assert.equal(withYamlComments.name, 'my-cmd');
  assert.equal(withYamlComments.description, 'Quoted # kept');
  assert.equal(withYamlComments.disableSlashCommand, true);

  const unquotedCommentAndFrag = parseSkillFrontmatter(
    `---\nname: url-skill # comment\ndescription: Docs at https://example.com#frag # trailing note\n---\n`,
    'url_skill_dir',
  );
  assert.equal(unquotedCommentAndFrag.name, 'url-skill');
  assert.equal(unquotedCommentAndFrag.description, 'Docs at https://example.com#frag');

  const foldedWithHeaderComment = parseSkillFrontmatter(
    `---\nname: folded-skill\ndescription: >- # folded header comment\n  Line one.\n  Line two.\n---\n`,
    'folded_dir',
  );
  assert.equal(foldedWithHeaderComment.name, 'folded-skill');
  assert.equal(foldedWithHeaderComment.description, 'Line one. Line two.');
});

test('Issue #10 5-level discovery priority, Worktree .git stop boundary, non-Git baseDir bound, plugin enablement override, JSON entries/inherits, and B-class commands', (t) => {
  const { tempRoot, homeDir, geminiDir, appDataDir } = createTempEnv(t, 'pt-slash-prio-');

  // Construct an outer parent ".agents/skills/outer-leak" OUTSIDE repo/worktree that MUST NEVER be discovered
  const outerLeakDir = join(tempRoot, '.agents', 'skills');
  writeSkill(
    outerLeakDir,
    'outer-leak',
    '---\nname: outer-leak\ndescription: Should never climb out of git or worktree boundary\n---\n',
  );

  // Main repo + worktree structure inside tempRoot/workspace
  const repoDir = join(tempRoot, 'workspace', 'my-app');
  const worktreeDir = join(tempRoot, 'workspace', '.worktrees', 'my-app', 'thr-135');
  mkdirSync(join(repoDir, '.git'), { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  writeFileSync(join(worktreeDir, '.git'), 'gitdir: ../../my-app/.git/worktrees/thr-135\n', 'utf8');
  // Put an outer .agents inside .worktrees/my-app to ensure worktree .git stops climbing into .worktrees/
  writeSkill(
    join(tempRoot, 'workspace', '.worktrees', 'my-app', '.agents', 'skills'),
    'wt-parent-leak',
    '---\nname: wt-parent-leak\ndescription: Must not climb past .git file\n---\n',
  );

  // L1 (worktree): overrides shared-skill & adds wt-only
  writeSkill(
    join(worktreeDir, '.agents', 'skills'),
    'shared-skill',
    '---\nname: shared-skill\ndescription: From L1 worktree\n---\n',
  );
  writeSkill(
    join(worktreeDir, '.agent', 'skills'),
    'compat-dotagent',
    '---\nname: compat-dotagent\ndescription: From .agent compat dir\n---\n',
  );
  // L1 worktree plugin
  writePlugin(
    join(worktreeDir, '_agents', 'plugins'),
    'wt-plugin',
    { name: 'wt-plugin', displayName: 'Worktree Plugin' },
    { 'wt-plug-skill': '---\nname: wt-plug-skill\ndescription: From worktree plugin\n---\n' },
  );

  // L2 (declarative workspace skills.json & plugins.json inside worktreeDir/.agents)
  const sharedDeclRoot = join(tempRoot, 'shared-team-skills');
  const inheritedDeclJson = join(tempRoot, 'inherited-skills.json');
  writeSkill(
    sharedDeclRoot,
    'shared-skill',
    '---\nname: shared-skill\ndescription: From L2 declared should lose to L1\n---\n',
  );
  writeSkill(
    sharedDeclRoot,
    'decl-only',
    '---\nname: decl-only\ndescription: From L2 skills.json entry\n---\n',
  );
  writeSkill(
    sharedDeclRoot,
    'experimental-beta',
    '---\nname: experimental-beta\ndescription: Should be excluded by regex\n---\n',
  );
  const inheritedFolder = join(tempRoot, 'inherited-skills-dir');
  writeSkill(
    inheritedFolder,
    'inh-keep',
    '---\nname: inh-keep\ndescription: Inherited included skill\n---\n',
  );
  writeSkill(
    inheritedFolder,
    'inh-drop',
    '---\nname: inh-drop\ndescription: Inherited excluded skill\n---\n',
  );
  writeFileSync(
    inheritedDeclJson,
    JSON.stringify({ entries: [{ path: inheritedFolder }] }),
    'utf8',
  );
  writeFileSync(
    join(worktreeDir, '.agents', 'skills.json'),
    JSON.stringify({
      inherits: [{ path: inheritedDeclJson, include_only: ['inh-keep'] }],
      entries: [{ path: sharedDeclRoot, exclude: ['experimental-.*'] }],
    }),
    'utf8',
  );

  // L3 (Global discovery ~/.gemini/config/skills)
  writeSkill(
    join(geminiDir, 'config', 'skills'),
    'decl-only',
    '---\nname: decl-only\ndescription: From L3 global should lose to L2\n---\n',
  );
  writeSkill(
    join(geminiDir, 'config', 'skills'),
    'global-only',
    '---\nname: global-only\ndescription: From L3 global\n---\n',
  );

  // L4 (Installed plugins ~/.gemini/config/plugins with config.json override rules)
  writePlugin(
    join(geminiDir, 'config', 'plugins'),
    'plug-enabled',
    { name: 'plug-enabled', displayName: 'Enabled Plugin', disabled: true },
    { 'plug-resurrected': '---\nname: plug-resurrected\ndescription: Enabled by config.json\n---\n' },
  );
  writePlugin(
    join(geminiDir, 'config', 'plugins'),
    'plug-disabled-cfg',
    { name: 'plug-disabled-cfg', disabled: false },
    { 'plug-hidden': '---\nname: plug-hidden\ndescription: Disabled by config.json\n---\n' },
  );
  writePlugin(
    join(geminiDir, 'config', 'plugins'),
    'plug-disabled-manifest',
    { name: 'plug-disabled-manifest', disabled: true },
    { 'plug-manifest-off': '---\nname: plug-manifest-off\ndescription: Disabled by manifest\n---\n' },
  );
  writeFileSync(
    join(geminiDir, 'config', 'config.json'),
    JSON.stringify({
      plugins: {
        'plug-enabled': { enabled: true },
        'plug-disabled-cfg': { enabled: false },
      },
    }),
    'utf8',
  );

  // L5 (Builtin skills & plugins)
  writeSkill(
    join(appDataDir, 'builtin', 'skills'),
    'global-only',
    '---\nname: global-only\ndescription: Builtin should lose to L3 global\n---\n',
  );
  writeSkill(
    join(appDataDir, 'builtin', 'skills'),
    'native_swarm',
    '---\nname: swarm\ndescription: Swarm skill\ndisable-model-invocation: true\n---\n',
  );
  writeSkill(
    join(appDataDir, 'builtin', 'skills'),
    'swarm_monitor',
    '---\nname: swarm_monitor\ndescription: Hidden internal\ndisable-slash-command: true\n---\n',
  );

  // L6 (Global declarative skills.json lowest priority)
  const globalDeclDir = join(tempRoot, 'global-decl-dir');
  writeSkill(
    globalDeclDir,
    'swarm',
    '---\nname: swarm\ndescription: Global skills.json should lose to L5 builtin\n---\n',
  );
  writeSkill(
    globalDeclDir,
    'global-json-only',
    '---\nname: global-json-only\ndescription: From L6 global skills.json\n---\n',
  );
  writeFileSync(
    join(geminiDir, 'config', 'skills.json'),
    JSON.stringify({ entries: [{ path: globalDeclDir }] }),
    'utf8',
  );

  const cat = discoverSlashCatalog({
    scopeKey: normalizeKey(repoDir),
    baseDir: repoDir,
    worktreePath: worktreeDir,
    repoRoot: repoDir,
    locale: 'zh-CN',
    geminiDir,
    appDataDir,
    homeDir,
  });

  const byName = new Map(cat.skills.map((s) => [s.name, s]));
  assert.equal(byName.get('shared-skill')?.description, 'From L1 worktree');
  assert.equal(byName.get('compat-dotagent')?.source, 'workspace');
  assert.equal(byName.get('wt-plug-skill')?.pluginName, 'Worktree Plugin');
  assert.equal(byName.get('decl-only')?.description, 'From L2 skills.json entry');
  assert.equal(byName.get('inh-keep')?.description, 'Inherited included skill');
  assert.equal(byName.has('inh-drop'), false);
  assert.equal(byName.has('experimental-beta'), false);
  assert.equal(byName.get('global-only')?.description, 'From L3 global');
  assert.equal(byName.get('plug-resurrected')?.pluginName, 'Enabled Plugin');
  assert.equal(byName.has('plug-hidden'), false);
  assert.equal(byName.has('plug-manifest-off'), false);
  assert.equal(byName.get('swarm')?.description, 'Swarm skill');
  assert.equal(byName.get('swarm')?.disableModelInvocation, true);
  assert.equal(byName.has('swarm_monitor'), false, 'disable-slash-command: true must be excluded');
  assert.equal(byName.get('global-json-only')?.description, 'From L6 global skills.json');
  assert.equal(byName.has('outer-leak'), false, 'must never climb past .git boundary');
  assert.equal(byName.has('wt-parent-leak'), false, 'worktree .git file must stop climbing into .worktrees/');

  // Public payload must NEVER leak host filePath or SKILL.md body
  for (const pub of cat.skills) {
    assert.equal('filePath' in pub, false);
  }

  // B-class host commands must contain all 9 required commands with zh-CN description
  assert.equal(cat.hostCommands.length, 9);
  assert.deepEqual(
    cat.hostCommands.map((c) => c.command).sort(),
    HOST_MAIN_WINDOW_COMMANDS.map((c) => c.command).sort(),
  );
  assert.ok(cat.hostCommands.every((c) => c.kind === 'host_command' && c.executionMode === 'main_window'));

  // Non-Git project hierarchy walks up to scopeBaseDir and stops there (never leaking outerLeakDir)
  const nonGitBase = join(tempRoot, 'nongit-proj');
  const nonGitSub = join(nonGitBase, 'packages', 'sub');
  mkdirSync(nonGitSub, { recursive: true });
  writeSkill(
    join(nonGitBase, '.agents', 'skills'),
    'nongit-root-skill',
    '---\nname: nongit-root-skill\ndescription: At baseDir\n---\n',
  );
  const nonGitCat = discoverSlashCatalog({
    scopeKey: normalizeKey(nonGitBase),
    baseDir: nonGitBase,
    effectiveWorkDir: nonGitSub,
    geminiDir,
    appDataDir,
    homeDir,
  });
  assert.equal(nonGitCat.skills.some((s) => s.name === 'nongit-root-skill'), true);
  assert.equal(nonGitCat.skills.some((s) => s.name === 'outer-leak'), false);
});

test('Issue #10 cache mtime invalidation, symlink escape rejection, and cross-project / retired coordinator fail-closed isolation', async (t) => {
  const { tempRoot, homeDir, geminiDir, appDataDir } = createTempEnv(t, 'pt-slash-sec-');

  const repoA = join(tempRoot, 'repo-a');
  const repoB = join(tempRoot, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const keyA = normalizeKey(repoA);
  const keyB = normalizeKey(repoB);

  const skillAFile = writeSkill(
    join(repoA, '.agents', 'skills'),
    'alpha-only',
    '---\nname: alpha-only\ndescription: Initial A desc\n---\n',
  );
  writeSkill(
    join(repoB, '.agents', 'skills'),
    'beta-secret',
    '---\nname: beta-secret\ndescription: Secret B desc\n---\n',
  );

  // Attempt symlink escape test if OS permits creating symlinks without elevated privilege
  const outsideSecret = join(tempRoot, 'outside-secret');
  mkdirSync(outsideSecret, { recursive: true });
  writeFileSync(
    join(outsideSecret, 'SKILL.md'),
    '---\nname: evil-symlink\ndescription: Should be rejected\n---\n',
    'utf8',
  );
  let symlinkCreated = false;
  try {
    symlinkSync(outsideSecret, join(repoA, '.agents', 'skills', 'evil-symlink'), 'junction');
    symlinkCreated = true;
  } catch {
    try {
      symlinkSync(outsideSecret, join(repoA, '.agents', 'skills', 'evil-symlink'), 'dir');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode cannot create symlinks; skip symlink sub-check safely
    }
  }

  // Register coordinators & threads
  const reg = loadRegistry();
  reg.coordinators[keyA] = {
    key: keyA,
    conversationId: 'coord-a-active',
    retiredCoordinatorIds: ['coord-a-retired'],
    projectId: 'proj-a',
    workspacePath: repoA,
    repoRoot: repoA,
    title: '[Coordinator] A',
  };
  reg.coordinators[keyB] = {
    key: keyB,
    conversationId: 'coord-b-active',
    projectId: 'proj-b',
    workspacePath: repoB,
    repoRoot: repoB,
    title: '[Coordinator] B',
  };
  reg.threads['pt-aaaa1111-thr-001'] = {
    threadId: 'pt-aaaa1111-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-a-1',
    coordinatorId: 'coord-a-active',
    workspaceKey: keyA,
    projectId: 'proj-a',
    workspacePath: repoA,
    repoRoot: repoA,
    title: 'Thread A1',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  reg.threads['pt-bbbb2222-thr-001'] = {
    threadId: 'pt-bbbb2222-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-b-1',
    coordinatorId: 'coord-b-active',
    workspaceKey: keyB,
    projectId: 'proj-b',
    workspacePath: repoB,
    repoRoot: repoB,
    title: 'Thread B1',
    runState: 'RUN_STATE_IDLE',
    archived: false,
  };
  saveRegistry(reg);

  const cat1 = discoverSlashCatalog({
    scopeKey: keyA,
    baseDir: repoA,
    geminiDir,
    appDataDir,
    homeDir,
  });
  assert.equal(cat1.skills.find((s) => s.name === 'alpha-only')?.description, 'Initial A desc');
  if (symlinkCreated) {
    assert.equal(
      cat1.skills.some((s) => s.name === 'evil-symlink'),
      false,
      'symlink escaping skillsRoot must be rejected',
    );
  }

  // Same reference returned on cache hit
  const catHit = discoverSlashCatalog({
    scopeKey: keyA,
    baseDir: repoA,
    geminiDir,
    appDataDir,
    homeDir,
  });
  assert.equal(catHit, cat1, 'should reuse cached catalog before mtime/TTL changes');

  // Update SKILL.md and advance mtime -> cache immediately invalidates without waiting 15s
  writeFileSync(skillAFile, '---\nname: alpha-only\ndescription: Updated A desc\n---\n', 'utf8');
  const nextTime = new Date(Date.now() + 5000);
  utimesSync(skillAFile, nextTime, nextTime);
  const cat2 = discoverSlashCatalog({
    scopeKey: keyA,
    baseDir: repoA,
    geminiDir,
    appDataDir,
    homeDir,
  });
  assert.notEqual(cat2, cat1);
  assert.equal(cat2.skills.find((s) => s.name === 'alpha-only')?.description, 'Updated A desc');

  // P2-2: Whole skillsRoot directory symlink/junction escaping parent boundary must be rejected
  if (symlinkCreated) {
    const outsideSkillsRoot = join(tempRoot, 'outside-skills-root');
    writeSkill(
      outsideSkillsRoot,
      'evil-root-dir',
      '---\nname: evil-root-dir\ndescription: Whole root escape\n---\n',
    );
    const repoDirEscape = join(tempRoot, 'repo-dir-escape');
    initGitRepo(repoDirEscape);
    mkdirSync(join(repoDirEscape, '.agents'), { recursive: true });
    let rootEscapeLinked = false;
    try {
      symlinkSync(outsideSkillsRoot, join(repoDirEscape, '.agents', 'skills'), 'junction');
      rootEscapeLinked = true;
    } catch {
      try {
        symlinkSync(outsideSkillsRoot, join(repoDirEscape, '.agents', 'skills'), 'dir');
        rootEscapeLinked = true;
      } catch {
        // Ignore if symlink creation unavailable
      }
    }
    if (rootEscapeLinked) {
      const catDirEscape = discoverSlashCatalog({
        scopeKey: normalizeKey(repoDirEscape),
        baseDir: repoDirEscape,
        geminiDir,
        appDataDir,
        homeDir,
      });
      assert.equal(
        catDirEscape.skills.some((s) => s.name === 'evil-root-dir'),
        false,
        'workspace .agents/skills symlink escaping repo boundary must be rejected',
      );
    }

    const pluginEscapeDir = join(geminiDir, 'config', 'plugins', 'escape-plugin');
    mkdirSync(pluginEscapeDir, { recursive: true });
    writeFileSync(join(pluginEscapeDir, 'plugin.json'), JSON.stringify({ name: 'escape-plugin' }), 'utf8');
    let pluginSkillsLinked = false;
    try {
      symlinkSync(outsideSkillsRoot, join(pluginEscapeDir, 'skills'), 'junction');
      pluginSkillsLinked = true;
    } catch {
      try {
        symlinkSync(outsideSkillsRoot, join(pluginEscapeDir, 'skills'), 'dir');
        pluginSkillsLinked = true;
      } catch {
        // Ignore if symlink creation unavailable
      }
    }
    if (pluginSkillsLinked) {
      resetSlashCatalogCache();
      const catPluginEscape = discoverSlashCatalog({
        scopeKey: normalizeKey(repoDirEscape),
        baseDir: repoDirEscape,
        geminiDir,
        appDataDir,
        homeDir,
      });
      assert.equal(
        catPluginEscape.skills.some((s) => s.name === 'evil-root-dir'),
        false,
        'plugin/skills symlink escaping plugin boundary must be rejected',
      );
      rmSync(pluginEscapeDir, { recursive: true, force: true });
      resetSlashCatalogCache();
    }
  }

  // Scoped listing isolation:
  const resA = await listScopedSlashCommands({
    threadId: 'thr-001',
    workspacePath: repoA,
    coordinatorId: 'coord-a-active',
  });
  assert.equal(resA.skills.some((s) => s.name === 'alpha-only'), true);
  assert.equal(resA.skills.some((s) => s.name === 'beta-secret'), false);

  // Cross-project threadId / coordinatorId / workspaceKey rejection (fail-closed)
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        threadId: 'pt-bbbb2222-thr-001',
        workspacePath: repoA,
        coordinatorId: 'coord-a-active',
      }),
    /Cross-project|does not match|different project/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        workspacePath: repoA,
        workspaceKey: keyB,
      }),
    /Cross-project|does not match/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        threadId: 'thr-001',
        workspacePath: repoA,
        coordinatorId: 'coord-a-retired',
      }),
    /retired/i,
  );

  // P1-2: Fail-closed empty / unresolvable / mixed cross-project scope isolation
  await assert.rejects(() => listScopedSlashCommands(), /Project scope is required/i);
  await assert.rejects(
    () => listScopedSlashCommands({ workspacePath: '   ' }),
    /Project scope is required/i,
  );
  await assert.rejects(
    () => listScopedSlashCommands({ projectId: 'outside-of-project' }),
    /Project scope is required/i,
  );
  await assert.rejects(
    () => listScopedSlashCommands({ coordinatorId: 'coord-unknown' }),
    /Unrecognized or out-of-scope coordinatorId/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        workspacePath: repoA,
        coordinatorId: 'coord-unknown',
      }),
    /Unrecognized or out-of-scope coordinatorId/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        workspacePath: repoA,
        coordinatorId: 'coord-b-active',
      }),
    /Unrecognized or out-of-scope coordinatorId/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        workspacePath: repoA,
        conversationId: 'conv-b-1',
      }),
    /Cross-project access denied/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        threadId: 'thr-001',
        workspacePath: repoA,
        coordinatorId: 'coord-b-active',
      }),
    /Unrecognized or out-of-scope coordinatorId/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        threadId: 'thr-001',
        workspacePath: repoA,
        conversationId: 'conv-b-1',
      }),
    /Cross-project access denied/i,
  );
  const repoUnreg = join(tempRoot, 'repo-unregistered');
  initGitRepo(repoUnreg);
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        workspacePath: repoUnreg,
        coordinatorId: 'coord-b-active',
      }),
    /Unrecognized or out-of-scope coordinatorId/i,
  );
  await assert.rejects(
    () =>
      listScopedSlashCommands({
        workspacePath: repoUnreg,
        conversationId: 'conv-b-1',
      }),
    /Cross-project access denied/i,
  );
  // Project-only scope without baseDir never scans workspace files
  const projOnlyRes = await listScopedSlashCommands({ projectId: 'proj-standalone' });
  assert.equal(projOnlyRes.ok, true);
  assert.equal(projOnlyRes.skills.length, 0);

  // sendThreadMessage also rejects cross-project caller coordinatorId / conversationId
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoA,
        coordinatorId: 'coord-b-active',
        message: 'cross project message',
      }),
    /Unrecognized or out-of-scope coordinatorId/i,
  );
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoA,
        conversationId: 'conv-b-1',
        message: 'cross project message',
      }),
    /Cross-project access denied/i,
  );

  // Path traversal / cross-project skillName rejection in resolveAuthorizedSkill
  assert.throws(
    () =>
      resolveAuthorizedSkill({
        skillName: '../../etc/passwd',
        scopeKey: keyA,
        baseDir: repoA,
        geminiDir,
        appDataDir,
        homeDir,
      }),
    /Invalid skill name/,
  );
  assert.throws(
    () =>
      resolveAuthorizedSkill({
        skillName: 'beta-secret',
        scopeKey: keyA,
        baseDir: repoA,
        geminiDir,
        appDataDir,
        homeDir,
      }),
    /Unauthorized or unavailable skill/,
  );
});

test('Issue #10 dual-channel sendThreadMessage (menu + leading slash), Windows trigger block safety, pendingUserMessages net text, and cleanUserContent() stripping', async (t) => {
  const { tempRoot, appDataDir } = createTempEnv(t, 'pt-slash-send-');

  const repoDir = join(tempRoot, 'repo-send');
  initGitRepo(repoDir);
  const wtDir = join(tempRoot, 'wt-send');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-001-wt', wtDir], { cwd: repoDir });

  // Place skill inside worktree (higher priority than main repo)
  const mainSkillPath = writeSkill(
    join(repoDir, '.agents', 'skills'),
    'deploy-check',
    '---\nname: deploy-check\ndescription: Main repo version\n---\n',
  );
  const wtSkillPath = writeSkill(
    join(wtDir, '.agents', 'skills'),
    'deploy-check',
    '---\nname: deploy-check\ndescription: Worktree version\n---\n',
  );
  assert.notEqual(resolve(mainSkillPath), resolve(wtSkillPath));

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-send-1',
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] Send Repo',
  };
  reg.threads['pt-send-thr-001'] = {
    threadId: 'pt-send-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-send-1',
    coordinatorId: 'coord-send-1',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    worktreePath: wtDir,
    title: 'Send Target',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  const sentToLs = [];
  let rejectLsSend = false;
  await startMockLsServer(t, (req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      if (rejectLsSend) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: 'LS temporarily unavailable' }));
        return;
      }
      sentToLs.push(body?.items?.[0]?.text || '');
      res.end(JSON.stringify({}));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  // 1. Channel A: Menu explicit skillName -> injects non-XML trigger block pointing to Worktree SKILL.md
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: '/deploy-check verify staging',
    skillName: 'deploy-check',
  });
  assert.equal(sentToLs.length, 1);
  const delivered1 = sentToLs[0];
  assert.ok(delivered1.startsWith('/deploy-check verify staging'));
  assert.ok(delivered1.includes(SKILL_TRIGGER_START));
  assert.ok(delivered1.includes(SKILL_TRIGGER_END));
  assert.ok(delivered1.includes(resolve(wtSkillPath)), 'must use worktree SKILL.md authoritative path');
  assert.equal(
    /[<>\"%!^]/.test(delivered1.slice(delivered1.indexOf(SKILL_TRIGGER_START))),
    false,
    'trigger block must avoid XML tags and Windows cmd metacharacters',
  );

  // pendingUserMessages MUST store only clean net text
  let freshReg = loadRegistry();
  const pending1 = freshReg.threads['pt-send-thr-001'].pendingUserMessages;
  assert.equal(pending1.at(-1).text, '/deploy-check verify staging');

  // 2. Channel B: Leading hand-typed /deploy-check without skillName -> auto-matched from scope whitelist
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: '/deploy-check run dry-run',
  });
  assert.equal(sentToLs.length, 2);
  assert.ok(sentToLs[1].includes(SKILL_TRIGGER_START));
  assert.ok(sentToLs[1].includes(resolve(wtSkillPath)));

  // 3. Unknown /foo or file path -> sent verbatim as plain text without error or injection
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: '/unknown-cmd hello',
  });
  assert.equal(sentToLs.length, 3);
  assert.equal(sentToLs[2], '/unknown-cmd hello');

  // 4. Unauthorized / traversal skillName rejected before LS send
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: 'thr-001',
        workspacePath: repoDir,
        message: 'hi',
        skillName: '../evil',
      }),
    /Invalid skill name/,
  );
  assert.equal(sentToLs.length, 3);

  // 5. Fallback agentapi send + Windows newline-collapsed cleaning in cleanUserContent() / parseThreadTranscript()
  rejectLsSend = true;
  const agentLog = join(tempRoot, 'agentapi-log.jsonl');
  process.env.ANTIGRAVITY_AGENTAPI_EXE = writeMockAgentApi(tempRoot, agentLog);

  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: '/deploy-check offline run',
    skillName: 'deploy-check',
  });
  const loggedLines = readFileSync(agentLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const sentViaAgentApi = loggedLines.at(-1).at(-1);
  assert.ok(sentViaAgentApi.includes(SKILL_TRIGGER_START));

  freshReg = loadRegistry();
  const latestPending = freshReg.threads['pt-send-thr-001'].pendingUserMessages;
  assert.equal(latestPending.at(-1).text, '/deploy-check offline run');

  // Verify cleanUserContent / parseThreadTranscript strips trigger block across ALL branches:
  // (a) <USER_REQUEST> early-return branch
  // (b) [Message] content= early-return branch (including Windows cmd.exe collapsed single-line spaces)
  // (c) plain raw text branch
  const collapsedTrigger = formatSkillTriggerBlock({
    name: 'deploy-check',
    filePath: wtSkillPath,
  }).replace(/\r?\n/g, ' ');
  assert.equal(
    stripSkillTriggerBlocks(`/deploy-check verify staging${collapsedTrigger}`),
    '/deploy-check verify staging',
  );

  writeTranscript(appDataDir, 'conv-send-1', [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: `<USER_REQUEST>\n/deploy-check verify staging${formatSkillTriggerBlock({ name: 'deploy-check', filePath: wtSkillPath })}\n</USER_REQUEST>`,
      created_at: '2026-11-29T03:00:00.000Z',
    },
    {
      step_index: 1,
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: `[Message] timestamp=2026-11-29T03:00:01Z sender=agentapi priority=MESSAGE_PRIORITY_NORMAL content=/deploy-check offline run${collapsedTrigger}</SYSTEM_MESSAGE>`,
      created_at: '2026-11-29T03:00:01.000Z',
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      content: `/deploy-check run dry-run${formatSkillTriggerBlock({ name: 'deploy-check', filePath: wtSkillPath })}`,
      created_at: '2026-11-29T03:00:02.000Z',
    },
  ]);

  const parsed = parseThreadTranscript('conv-send-1', latestPending);
  const userMsgs = parsed.items.filter((it) => it.kind === 'user');
  assert.deepEqual(
    userMsgs.map((u) => u.text),
    [
      '/deploy-check verify staging',
      '/deploy-check offline run',
      '/deploy-check run dry-run',
      '/unknown-cmd hello',
    ],
    'Transcript rendering must strip trigger blocks cleanly across all 3 branches and deduplicate pending messages',
  );
  assert.equal(userMsgs.slice(0, 3).every((u) => !u.pending), true);
  assert.equal(userMsgs[3].pending, true);

  // Also test extractLeadingSlashCommand edge boundaries (including multiline line-start parity)
  assert.equal(extractLeadingSlashCommand('/deploy-check arg')?.name, 'deploy-check');
  assert.equal(extractLeadingSlashCommand('lib/store.mjs'), null);
  assert.equal(extractLeadingSlashCommand('/usr/bin/node'), null);
  assert.deepEqual(extractLeadingSlashCommand('context line\n/deploy-check arg1\nsecond line'), {
    name: 'deploy-check',
    command: '/deploy-check',
    argsText: 'arg1',
  });
  assert.deepEqual(extractLeadingSlashCommand('context line\n  /deploy-check arg2'), {
    name: 'deploy-check',
    command: '/deploy-check',
    argsText: 'arg2',
  });
  assert.equal(extractLeadingSlashCommand('context line\n/usr/bin/node\nend'), null);

  // Channel B multiline \n/deploy-check send injects trigger block while preserving net text
  await sendThreadMessage({
    threadId: 'thr-001',
    workspacePath: repoDir,
    message: 'context line\n/deploy-check verify multiline',
  });
  const loggedMultiline = readFileSync(agentLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(loggedMultiline.at(-1).at(-1).includes(SKILL_TRIGGER_START));
  freshReg = loadRegistry();
  assert.equal(
    freshReg.threads['pt-send-thr-001'].pendingUserMessages.at(-1).text,
    'context line\n/deploy-check verify multiline',
  );
});

test('Issue #10 Sidecar /api/commands, /api/thread_send action/serverInfo hardening, Frontend VM (triggers, fuzzy sort, IME/Enter/Esc/polling, A/B flows, capability gate) & static hygiene', async (t) => {
  const mainMjs = readFileSync(join(REPO_ROOT, 'sidecars/threads/main.mjs'), 'utf8');
  const appJs = readFileSync(join(REPO_ROOT, 'sidecars/threads/app.js'), 'utf8');
  const indexHtml = readFileSync(join(REPO_ROOT, 'sidecars/threads/index.html'), 'utf8');
  const themeCss = readFileSync(join(REPO_ROOT, 'sidecars/threads/theme.css'), 'utf8');
  const slashMjs = readFileSync(join(REPO_ROOT, 'lib/slash-commands.mjs'), 'utf8');

  // 1. Static hygiene & API contract checks
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*14\s*;/);
  assert.match(mainMjs, /['"]slash_commands['"]/);
  assert.match(mainMjs, /registerDualApi\(['"]\/api\/commands['"],\s*handleCommands\)/);
  assert.match(mainMjs, /handleThreadSend[\s\S]*?action:\s*res\?\.action\s*\|\|\s*['"]send['"]/);
  assert.match(mainMjs, /handleThreadSend[\s\S]*?serverInfo:\s*buildServerInfo\(\)/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*14\s*;/);
  assert.match(appJs, /function\s+supportsSlashCommands\s*\(/);
  assert.match(appJs, /serverCapabilities\.has\(['"]slash_commands['"]\)/);
  assert.match(
    appJs,
    /postApi\(\s*['"]\/api\/thread_send['"][\s\S]*?timeoutMs:\s*0[\s\S]*?allowGetFallback:\s*false[\s\S]*?expectServerInfo:\s*true/,
  );
  assert.match(appJs, /!res\?\.ok\s*\|\|\s*res\.action\s*!==\s*['"]send['"]/);

  // DOM isolation: #pt-slash-menu inside .composer-wrap and outside #composer-meta; #f-prompt untouched
  const wrapStart = indexHtml.indexOf('<div class="composer-wrap">');
  const slashMenuPos = indexHtml.indexOf('id="pt-slash-menu"');
  const metaPos = indexHtml.indexOf('id="composer-meta"');
  assert.ok(wrapStart !== -1 && slashMenuPos > wrapStart && slashMenuPos < metaPos);
  assert.equal(/\b(?:window\.)?(?:confirm|alert|prompt)\s*\(/.test(appJs), false);

  // Zero U+00B7 middle dot across all changed source files
  for (const [name, src] of [
    ['lib/slash-commands.mjs', slashMjs],
    ['sidecars/threads/app.js', appJs],
    ['sidecars/threads/index.html', indexHtml],
    ['sidecars/threads/theme.css', themeCss],
    ['sidecars/threads/main.mjs', mainMjs],
  ]) {
    assert.equal(src.includes('\u00b7'), false, `${name} must contain zero U+00B7 middle dots`);
  }

  // Strict LF line endings on all .mjs files
  for (const dir of ['lib', 'mcp', 'scripts', 'sidecars/threads', 'tests']) {
    const fullDir = join(REPO_ROOT, dir);
    for (const ent of readdirSync(fullDir, { withFileTypes: true })) {
      if (ent.isFile() && ent.name.endsWith('.mjs')) {
        const raw = readFileSync(join(fullDir, ent.name));
        assert.equal(raw.includes(Buffer.from('\r')), false, `${dir}/${ent.name} must use LF`);
      }
    }
  }

  // All 3 locales define slash UI strings & composerPh mentions /
  for (const key of [
    'slashBtnTip',
    'slashMenuLoading',
    'slashMenuEmpty',
    'slashGroupSkills',
    'slashGroupHost',
    'slashHostBadge',
    'slashSkillChipLabel',
    'slashHostPopoutToast',
    'slashHostBannerTitle',
    'slashHostBannerSwitchBtn',
    'slashHostBannerSendPlainBtn',
    'slashSourceLabels',
    'slashSendInvalidActionErr',
  ]) {
    const matches = appJs.match(new RegExp(`\\b${key}:`, 'g')) || [];
    assert.equal(matches.length, 3, `${key} must be localized in en, zh-CN, and zh-TW`);
  }

  // 2. Execute Sidecar /api/commands & /api/thread_send via mocked sidecar_sdk
  const { tempRoot } = createTempEnv(t, 'pt-main-slash-');
  const repoDir = join(tempRoot, 'repo-sidecar');
  initGitRepo(repoDir);
  writeSkill(
    join(repoDir, '.agents', 'skills'),
    'sc-skill',
    '---\nname: sc-skill\ndescription: Sidecar skill\n---\nSECRET BODY CONTENT',
  );

  const key = normalizeKey(repoDir);
  const reg = loadRegistry();
  reg.coordinators[key] = {
    key,
    conversationId: 'coord-sc-active',
    retiredCoordinatorIds: ['coord-sc-retired'],
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: '[Coordinator] SC',
  };
  reg.threads['pt-sc-thr-001'] = {
    threadId: 'pt-sc-thr-001',
    projectSeq: 1,
    localId: 'thr-001',
    displayId: 'thr-001',
    conversationId: 'conv-sc-1',
    coordinatorId: 'coord-sc-active',
    workspaceKey: key,
    workspacePath: repoDir,
    repoRoot: repoDir,
    title: 'SC Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
  };
  saveRegistry(reg);

  const lsSent = [];
  await startMockLsServer(t, (req, res, body) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/exa.language_server_pb.LanguageServerService/SendUserCascadeMessage') {
      lsSent.push(body?.items?.[0]?.text || '');
      res.end(JSON.stringify({}));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const sdkShimPath = join(tempRoot, 'sidecar-sdk-stub.mjs');
  writeFileSync(
    sdkShimPath,
    `export class Response { constructor(body, init) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { this.routes = []; }
  page() {}
  api(path, handler, method) { this.routes.push({ path, handler, method }); globalThis.__PT_ROUTES = this.routes; }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const loaderHookPath = join(tempRoot, 'loader.mjs');
  writeFileSync(
    loaderHookPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'sidecar_sdk') {
    return { url: pathToFileURL(${JSON.stringify(sdkShimPath)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`,
    'utf8',
  );
  const driverPath = join(tempRoot, 'run-main-slash.mjs');
  writeFileSync(
    driverPath,
    `import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderHookPath)}).href);
await import(pathToFileURL(${JSON.stringify(join(REPO_ROOT, 'sidecars/threads/main.mjs'))}).href);
const routes = globalThis.__PT_ROUTES || [];
const getCommands = routes.find((r) => r.path === '/api/commands' && r.method === 'GET');
const postSend = routes.find((r) => r.path === '/api/thread_send' && r.method === 'POST');
const cmdOk = await getCommands.handler({ threadId: 'thr-001', workspace: ${JSON.stringify(repoDir)} });
const cmdRetired = await getCommands.handler({ threadId: 'thr-001', workspace: ${JSON.stringify(repoDir)}, coordinatorId: 'coord-sc-retired' });
const sendOk = await postSend.handler({ threadId: 'thr-001', workspace: ${JSON.stringify(repoDir)}, message: '/sc-skill test', skillName: 'sc-skill' });
const sendErr = await postSend.handler({ threadId: 'thr-001', workspace: ${JSON.stringify(repoDir)}, message: 'bad', skillName: '../escape' });
process.stdout.write(JSON.stringify({ hasCmdRoute: Boolean(getCommands), cmdOk, cmdRetired, sendOk, sendErr }));
process.exit(0);
`,
    'utf8',
  );
  const { stdout: routeRun } = await execFileAsync(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: process.env,
    encoding: 'utf8',
  });
  const rr = JSON.parse(routeRun);
  assert.equal(rr.hasCmdRoute, true);
  assert.equal(rr.cmdOk.ok, true);
  assert.equal(rr.cmdOk.serverInfo.apiRevision, 14);
  assert.equal(rr.cmdOk.serverInfo.capabilities.includes('slash_commands'), true);
  assert.equal(rr.cmdOk.skills.some((s) => s.name === 'sc-skill'), true);
  assert.equal(JSON.stringify(rr.cmdOk.skills).includes('SECRET BODY CONTENT'), false);
  assert.equal(JSON.stringify(rr.cmdOk.skills).includes('SKILL.md'), false);
  assert.equal(rr.cmdRetired.ok, false);
  assert.match(rr.cmdRetired.error, /retired/i);
  assert.equal(rr.sendOk.ok, true);
  assert.equal(rr.sendOk.action, 'send');
  assert.equal(rr.sendOk.serverInfo.apiRevision, 14);
  assert.equal(rr.sendErr.ok, false);
  assert.equal(rr.sendErr.action, 'send');
  assert.equal(rr.sendErr.serverInfo.apiRevision, 14);
  assert.ok(lsSent[0].includes(SKILL_TRIGGER_START));

  // 3. Frontend VM harness: triggers, fuzzy ranking, IME & Esc/Tab/Enter guards, 1.2s polling survival, A/B flows, capability gate, write safety
  const i18nStart = appJs.indexOf('const I18N = {');
  let depth = 0;
  let inBrace = false;
  let i18nEnd = -1;
  for (let i = i18nStart; i < appJs.length; i++) {
    if (appJs[i] === '{') {
      depth++;
      inBrace = true;
    } else if (appJs[i] === '}') {
      depth--;
      if (inBrace && depth === 0) {
        i18nEnd = i + 1;
        break;
      }
    }
  }
  const constStart = appJs.indexOf('const BOARD_POLL_MS');
  const constEnd = appJs.indexOf('const params =', constStart);
  const apiStart = appJs.indexOf('function createApiError(');
  const apiEnd = appJs.indexOf('// ---------- Rich Markdown', apiStart);
  const slashFnsStart = appJs.indexOf('// ---------- Inline Preview Slash Command & Skill Autocomplete ----------');
  const slashFnsEnd = appJs.indexOf('function isMemoryInputFocused(', slashFnsStart);
  assert.notEqual(slashFnsStart, -1);
  assert.notEqual(slashFnsEnd, -1);
  const docKeyStart = appJs.indexOf("  document.addEventListener('keydown', (e) => {");
  assert.notEqual(docKeyStart, -1);
  const docKeyCloseRel = appJs.slice(docKeyStart).search(/\r?\n  \}\);/);
  assert.notEqual(docKeyCloseRel, -1);
  const docKeyCloseMatch = appJs.slice(docKeyStart + docKeyCloseRel).match(/^\r?\n  \}\);/);
  const docKeydownBlock = appJs.slice(
    docKeyStart,
    docKeyStart + docKeyCloseRel + docKeyCloseMatch[0].length,
  );

  const extraFns = [
    'supportsSlashCommands',
    'renderThreadHeader',
    'sendChatFollowUp',
    'syncSendButtonState',
    'renderBoardToast',
    'scheduleBoardToastTimer',
    'clearToast',
    'flashToast',
    'handleChatInputKeydown',
  ]
    .map((n) => extractFunctionSource(appJs, n))
    .join('\n');

  const makeMockEl = (id = '') => {
    const classes = new Set();
    const attrs = {};
    let scrollCount = 0;
    return {
      id,
      className: '',
      textContent: '',
      innerHTML: '',
      title: '',
      value: '',
      selectionStart: 0,
      selectionEnd: 0,
      disabled: false,
      hidden: false,
      scrollTop: 0,
      scrollHeight: 100,
      focused: false,
      style: {},
      dataset: {},
      attrs,
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (n, force) => {
          if (force === undefined) {
            if (classes.has(n)) classes.delete(n);
            else classes.add(n);
          } else if (force) {
            classes.add(n);
          } else {
            classes.delete(n);
          }
        },
        contains: (n) => classes.has(n),
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
      },
      removeAttribute(k) {
        delete attrs[k];
      },
      setSelectionRange(s, e) {
        this.selectionStart = s;
        this.selectionEnd = e;
      },
      querySelector(sel) {
        if (sel === '.pt-slash-opt.active') {
          return this.innerHTML.includes('pt-slash-opt active')
            ? { scrollIntoView: () => { scrollCount++; } }
            : null;
        }
        if (sel === '.stop-sq') return this.innerHTML.includes('stop-sq') ? {} : null;
        if (sel === 'svg') return this.innerHTML.includes('<svg') ? {} : null;
        return null;
      },
      getScrollCount: () => scrollCount,
      appendChild() {},
      focus() {
        this.focused = true;
      },
    };
  };

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, makeMockEl(id));
    return elements.get(id);
  };
  for (const id of [
    'board-screen',
    'thread-screen',
    'settings-screen',
    'chat-input',
    'btn-send',
    'chat-stream',
    'live-bar',
    'composer-meta',
    'pt-slash-menu',
    'composer-skill-bar',
    'composer-host-cmd-banner',
    'chat-tid',
    'chat-title-text',
    'chat-status-dot',
    'btn-archive-cur',
    'btn-clean-wt-cur',
    'toast',
    'toast-detail',
    'toast-detail-msg',
    'toast-detail-copy',
    'toast-detail-close',
    'thread-toast-bar',
    'thread-toast',
    'thread-toast-detail',
    'thread-toast-detail-msg',
    'thread-toast-detail-copy',
    'thread-toast-detail-close',
    'settings-toast',
  ]) {
    getEl(id);
  }
  getEl('board-screen').hidden = true;
  getEl('thread-screen').hidden = false;
  getEl('settings-screen').hidden = true;
  getEl('pt-slash-menu').hidden = true;
  getEl('composer-skill-bar').hidden = true;
  getEl('composer-host-cmd-banner').hidden = true;
  getEl('thread-toast-bar').hidden = true;

  const fetchCalls = [];
  const copiedTexts = [];
  const popoutCalls = [];
  let nextResponseFactory = () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      JSON.stringify({
        ok: true,
        skills: [
          { command: '/coord', name: 'coord', description: 'Coordinate tasks', kind: 'skill', executionMode: 'inline_skill', source: 'workspace', sourceLabel: '工作区', pluginName: 'project-threads' },
          { command: '/code-review', name: 'code-review', description: 'Review PR changes', kind: 'skill', executionMode: 'inline_skill', source: 'plugin', sourceLabel: '插件', pluginName: 'reviewer' },
        ],
        hostCommands: [
          { command: '/compact', name: 'compact', description: 'Compact thread', descriptions: { 'zh-CN': '压缩上下文', en: 'Compact' }, kind: 'host_command', executionMode: 'main_window', source: 'host', sourceLabel: '主窗口', pluginName: '' },
          { command: '/plan', name: 'plan', description: 'Plan mode', descriptions: { 'zh-CN': '规划模式', en: 'Plan' }, kind: 'host_command', executionMode: 'main_window', source: 'host', sourceLabel: '主窗口', pluginName: '' },
        ],
        locale: 'zh-CN',
        serverInfo: {
          apiRevision: 14,
          capabilities: ['update_status', 'update_check', 'update_apply', 'thread_cancel', 'slash_commands'],
          versionDrifted: false,
        },
      }),
  });

  const docListeners = {};
  const vmCtx = {
    console,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    Date,
    Promise,
    Error,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    Math,
    JSON,
    RegExp,
    docListeners,
    document: {
      createElement: () => makeMockEl('tmp'),
      getElementById: getEl,
      addEventListener: (ev, fn) => {
        (docListeners[ev] ||= []).push(fn);
      },
    },
    doFetch: async (url, opts) => {
      fetchCalls.push({ url: String(url), opts });
      return nextResponseFactory(url, opts);
    },
    fetch: async (url, opts) => {
      fetchCalls.push({ url: String(url), opts });
      return nextResponseFactory(url, opts);
    },
    copiedTexts,
    popoutCalls,
  };

  vm.runInNewContext(
    `
    ${appJs.slice(constStart, constEnd)}
    ${appJs.slice(i18nStart, i18nEnd)}
    let curLocale = 'zh-CN';
    const L = () => I18N[curLocale] || I18N.en;
    const ICONS = { arrowUp: '<svg></svg>', plus: '+', close: 'x', folder: 'f', chevronDown: 'v' };
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    let scopeEpoch = 1;
    let workspace = '/demo/repo';
    let activeScopeKey = '/demo/repo';
    let settingsScreenOpen = false;
    let modelMenuOpen = false;
    let isImeComposing = false;
    let openThreadId = 'pt-ui-thr-001';
    let openThreadObj = {
      threadId: 'pt-ui-thr-001',
      localId: 'thr-001',
      conversationId: 'conv-ui-1',
      runState: 'RUN_STATE_RUNNING',
      hasPendingBgTask: false,
      archived: false,
      title: 'Demo',
      modelDisplayName: 'Gemini Pro',
    };
    let lastThreadStamp = 'st-1';
    let backendVersionMismatch = null;
    let serverCapabilities = new Set(['thread_cancel', 'slash_commands']);
    let sidecarFetchSupportsSignal = null;
    const pendingModelByThread = new Map();
    const cancelingThreadIds = new Set();
    let sendFollowUpInFlight = false;
    let slashCatalogState = { key: '', loading: false, loadedAt: 0, skills: [], hostCommands: [], error: '' };
    let slashCatalogPromise = null;
    let slashMenuOpen = false;
    let slashMenuQuery = '';
    let slashMenuReplaceRange = null;
    let slashMenuActiveIndex = 0;
    let slashMenuFilteredItems = [];
    let activeSlashSkill = null;
    let pendingHostCmdPrompt = null;
    const boardToastState = { text: '', tone: 'ok', timer: null, expiresAt: 0, remainingMs: 0, hoverPaused: false, detailOpen: false };
    const threadToastState = { text: '', tone: 'ok', timer: null, expiresAt: 0, remainingMs: 0, hoverPaused: false, detailOpen: false };
    const settingsToastState = { text: '', tone: 'ok', timer: null, expiresAt: 0 };
    let toastCopyResetTimer = null;
    let threadToastCopyResetTimer = null;
    const elBoardScreen = document.getElementById('board-screen');
    const elThreadScreen = document.getElementById('thread-screen');
    const elSettingsScreen = document.getElementById('settings-screen');
    const elChatInput = document.getElementById('chat-input');
    const elSendBtn = document.getElementById('btn-send');
    const elChatStream = document.getElementById('chat-stream');
    const elLiveBar = document.getElementById('live-bar');
    const elSlashMenu = document.getElementById('pt-slash-menu');
    const elComposerSkillBar = document.getElementById('composer-skill-bar');
    const elComposerHostCmdBanner = document.getElementById('composer-host-cmd-banner');
    const elToast = document.getElementById('toast');
    const elToastDetail = document.getElementById('toast-detail');
    const elToastDetailMsg = document.getElementById('toast-detail-msg');
    const elToastDetailCopy = document.getElementById('toast-detail-copy');
    const elToastDetailClose = document.getElementById('toast-detail-close');
    const elThreadToastBar = document.getElementById('thread-toast-bar');
    const elThreadToast = document.getElementById('thread-toast');
    const elThreadToastDetail = document.getElementById('thread-toast-detail');
    const elThreadToastDetailMsg = document.getElementById('thread-toast-detail-msg');
    const elThreadToastDetailCopy = document.getElementById('thread-toast-detail-copy');
    const elThreadToastDetailClose = document.getElementById('thread-toast-detail-close');
    const elSettingsToast = document.getElementById('settings-toast');
    const applyLocale = (loc) => { if (loc) curLocale = loc; };
    const closeModelMenu = () => {};
    const renderModelMenu = () => {};
    let activeModalCtx = null;
    let modelMenuFamilyKey = '';
    let modelMenuHoverFamilyKey = '';
    const stepBackModelMenuToLevel1 = () => {};
    const closePtModal = () => {};
    const toggleToastDetail = () => {};
    const closeSettingsScreen = () => {};
    const updateCoordinatorControls = () => {};
    const formatModelDisplay = (m) => m || 'Gemini Pro';
    const autoResizeInput = () => { syncSendButtonState(); };
    const buildScopePayload = (extra = {}) => ({ workspace: '/demo/repo', workspaceKey: '/demo/repo', ...extra });
    const refreshOpenThread = async () => {};
    const copyText = async (txt) => { copiedTexts.push(txt); };
    const popoutToMainCanvas = (cid) => { popoutCalls.push(cid); };
    ${appJs.slice(apiStart, apiEnd)}
    ${appJs.slice(slashFnsStart, slashFnsEnd)}
    ${extraFns}
    ${docKeydownBlock}
    this.api = {
      extractSlashTriggerAtCursor,
      filterAndSortSlashCommands,
      syncSlashMenuFromInput,
      loadSlashCatalog,
      moveSlashMenuSelection,
      selectSlashCommandItem,
      triggerSlashButtonEntry,
      clearActiveSlashSkill,
      syncActiveSlashSkillWithInput,
      clearHostCommandBanner,
      handleChatInputKeydown,
      sendChatFollowUp,
      renderThreadHeader,
      resetSlashCatalogState: () => {
        slashCatalogState = { key: '', loading: false, loadedAt: 0, skills: [], hostCommands: [], error: '' };
        slashCatalogPromise = null;
      },
      setCapabilities: (caps) => { serverCapabilities = new Set(caps); },
      setImeComposing: (v) => { isImeComposing = Boolean(v); },
      getState: () => ({
        slashMenuOpen,
        slashMenuQuery,
        slashMenuActiveIndex,
        slashMenuFilteredItems,
        activeSlashSkill,
        pendingHostCmdPrompt,
        threadToastText: threadToastState.text,
      }),
    };
    `,
    vmCtx,
  );

  // A. Trigger boundary tests
  const cloneVal = (v) => (v === null ? null : JSON.parse(JSON.stringify(v)));
  assert.deepEqual(cloneVal(vmCtx.api.extractSlashTriggerAtCursor('/', 1, 1)), { query: '', replaceStart: 0, replaceEnd: 1 });
  assert.deepEqual(cloneVal(vmCtx.api.extractSlashTriggerAtCursor('hi\n/co', 6, 6)), { query: 'co', replaceStart: 3, replaceEnd: 6 });
  assert.deepEqual(cloneVal(vmCtx.api.extractSlashTriggerAtCursor('  /pl', 5, 5)), { query: 'pl', replaceStart: 2, replaceEnd: 5 });
  assert.equal(vmCtx.api.extractSlashTriggerAtCursor('lib/store.mjs', 13, 13), null);
  assert.equal(vmCtx.api.extractSlashTriggerAtCursor('https://example.com/a', 21, 21), null);
  assert.equal(vmCtx.api.extractSlashTriggerAtCursor('/usr/bin', 8, 8), null);
  assert.equal(vmCtx.api.extractSlashTriggerAtCursor('/coord arg', 10, 10), null);

  // B. Fuzzy ranking & group separation
  const ranked = vmCtx.api.filterAndSortSlashCommands(
    [
      { name: 'code-review', pluginName: 'reviewer', description: 'Check code' },
      { name: 'coord', pluginName: 'project-threads', description: 'Coordinate' },
      { name: 'my-co-helper', pluginName: 'misc', description: 'Helper' },
    ],
    [{ name: 'compact', description: 'Compact' }],
    'co',
  );
  assert.equal(ranked.skills[0].name, 'coord', 'prefix match should rank before segment/substring');
  assert.equal(ranked.hostCommands[0].name, 'compact');

  // C. Capability gate: disabled capability suppresses /api/commands and renders static + icon instead of #btn-comp-slash
  fetchCalls.length = 0;
  vmCtx.api.setCapabilities([]);
  vmCtx.api.renderThreadHeader({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  });
  assert.equal(getEl('composer-meta').innerHTML.includes('btn-comp-slash'), false);
  await vmCtx.api.loadSlashCatalog(true);
  assert.equal(fetchCalls.length, 0);

  // Enable capability -> #btn-comp-slash renders, clicking it inserts / and loads /api/commands
  vmCtx.api.setCapabilities(['thread_cancel', 'slash_commands']);
  vmCtx.api.renderThreadHeader({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_RUNNING',
    archived: false,
  });
  assert.equal(getEl('composer-meta').innerHTML.includes('id="btn-comp-slash"'), true);

  const chatInput = getEl('chat-input');
  chatInput.value = '';
  chatInput.setSelectionRange(0, 0);
  vmCtx.api.triggerSlashButtonEntry();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(chatInput.value, '/');
  assert.equal(fetchCalls.some((c) => c.url.startsWith('/api/commands?')), true);
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  assert.equal(getEl('pt-slash-menu').hidden, false);

  // Type '/co', navigate ArrowDown, ensure 1.2s polling renderThreadHeader does NOT close menu or lose index
  chatInput.value = '/co';
  chatInput.setSelectionRange(3, 3);
  vmCtx.api.syncSlashMenuFromInput();
  const keyDownCalls = [];
  const mkKeyEvt = (key, extra = {}) => {
    const evt = {
      key,
      shiftKey: false,
      isComposing: false,
      keyCode: 0,
      preventDefault: () => keyDownCalls.push(`prevent:${key}`),
      stopPropagation: () => keyDownCalls.push(`stop:${key}`),
      ...extra,
    };
    return evt;
  };
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('ArrowDown'));
  assert.equal(vmCtx.api.getState().slashMenuActiveIndex, 1);
  // Simulate 1.2s polling update of header (#composer-meta)
  vmCtx.api.renderThreadHeader({
    threadId: 'pt-ui-thr-001',
    localId: 'thr-001',
    conversationId: 'conv-ui-1',
    runState: 'RUN_STATE_RUNNING',
    toolStepCount: 3,
    archived: false,
  });
  assert.equal(vmCtx.api.getState().slashMenuOpen, true, '1.2s polling must keep slash menu open');
  assert.equal(vmCtx.api.getState().slashMenuActiveIndex, 1, '1.2s polling must preserve active index');

  // IME composition guard: Enter / ArrowDown while composing MUST be ignored (no selection, no send)
  vmCtx.api.setImeComposing(true);
  const preSendCalls = fetchCalls.length;
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('Enter', { isComposing: true, keyCode: 229 }));
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  assert.equal(fetchCalls.length, preSendCalls);
  vmCtx.api.setImeComposing(false);

  // Move back to index 0 (/coord) and press Tab -> selects A-class skill WITHOUT sending
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('ArrowUp'));
  assert.equal(vmCtx.api.getState().slashMenuActiveIndex, 0);
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('Tab'));
  assert.equal(vmCtx.api.getState().slashMenuOpen, false);
  assert.equal(chatInput.value, '/coord ');
  assert.equal(vmCtx.api.getState().activeSlashSkill?.name, 'coord');
  assert.equal(getEl('composer-skill-bar').hidden, false);
  assert.equal(fetchCalls.length, preSendCalls, 'Tab selection must not submit message');

  // Esc closes menu while preserving input focus
  chatInput.value = '/co';
  chatInput.setSelectionRange(3, 3);
  vmCtx.api.syncSlashMenuFromInput();
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  chatInput.focused = false;
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('Escape'));
  assert.equal(vmCtx.api.getState().slashMenuOpen, false);
  assert.equal(chatInput.focused, true);

  // Empty input Enter does NOT trigger stop or send
  fetchCalls.length = 0;
  chatInput.value = '   ';
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('Enter'));
  assert.equal(fetchCalls.length, 0);

  // D. Selecting B-class host command copies, pops out to main window, shows toast, and NEVER sends to model
  chatInput.value = '/com';
  chatInput.setSelectionRange(4, 4);
  vmCtx.api.syncSlashMenuFromInput();
  const compactItem = vmCtx.api.getState().slashMenuFilteredItems.find((x) => x.name === 'compact');
  assert.ok(compactItem);
  vmCtx.api.selectSlashCommandItem(compactItem);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(copiedTexts, ['/compact']);
  assert.deepEqual(popoutCalls, ['conv-ui-1']);
  assert.match(vmCtx.api.getState().threadToastText, /\/compact/);
  assert.equal(fetchCalls.length, 0);

  // E. Hand-typing B-class command /compact + Enter -> shows inline banner without sending
  chatInput.value = '/compact now';
  await vmCtx.api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 0);
  assert.equal(getEl('composer-host-cmd-banner').hidden, false);
  assert.equal(vmCtx.api.getState().pendingHostCmdPrompt?.name, 'compact');

  // Clicking "Send as Plain Text" (bypassHostCmdCheck: true) triggers /api/thread_send with strict write options
  // First verify missing action='send' is rejected safely without GET fallback
  nextResponseFactory = () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ ok: true, thread: { threadId: 'pt-ui-thr-001' } }),
  });
  await vmCtx.api.sendChatFollowUp({ bypassHostCmdCheck: true });
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, '/api/thread_send');
  assert.equal(fetchCalls[0].opts.method, 'POST');
  assert.match(getEl('chat-stream').innerHTML || '', /^$/);

  // Missing serverInfo triggers stale-backend downgrade; restore capabilities for healthy server send
  vmCtx.api.setCapabilities(['thread_cancel', 'slash_commands']);
  fetchCalls.length = 0;
  chatInput.value = '/coord ';
  chatInput.setSelectionRange(7, 7);
  vmCtx.api.selectSlashCommandItem({ name: 'coord', command: '/coord', kind: 'skill', source: 'workspace' });
  chatInput.value = '/coord execute check';
  nextResponseFactory = () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      JSON.stringify({
        ok: true,
        action: 'send',
        locale: 'zh-CN',
        serverInfo: {
          apiRevision: 14,
          capabilities: ['update_status', 'update_check', 'update_apply', 'thread_cancel', 'slash_commands'],
          versionDrifted: false,
        },
        thread: { threadId: 'pt-ui-thr-001', runState: 'RUN_STATE_RUNNING', archived: false },
      }),
  });
  await vmCtx.api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 1);
  const sentBody = JSON.parse(fetchCalls[0].opts.body);
  assert.equal(sentBody.skillName, 'coord');
  assert.equal(sentBody.message, '/coord execute check');
  assert.equal(vmCtx.api.getState().activeSlashSkill, null);
  assert.equal(getEl('composer-skill-bar').hidden, true);

  // F. P1-1: Multiline slash parity across '/', chip sync, clearActiveSlashSkill, send, and B-class host command interception
  nextResponseFactory = (url) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      JSON.stringify(
        String(url).startsWith('/api/commands')
          ? {
              ok: true,
              skills: [
                { command: '/coord', name: 'coord', description: 'Coordinate tasks', kind: 'skill', executionMode: 'inline_skill', source: 'workspace', sourceLabel: '工作区', pluginName: 'project-threads' },
                { command: '/code-review', name: 'code-review', description: 'Review PR changes', kind: 'skill', executionMode: 'inline_skill', source: 'plugin', sourceLabel: '插件', pluginName: 'reviewer' },
              ],
              hostCommands: [
                { command: '/compact', name: 'compact', description: 'Compact thread', descriptions: { 'zh-CN': '压缩上下文', en: 'Compact' }, kind: 'host_command', executionMode: 'main_window', source: 'host', sourceLabel: '主窗口', pluginName: '' },
                { command: '/plan', name: 'plan', description: 'Plan mode', descriptions: { 'zh-CN': '规划模式', en: 'Plan' }, kind: 'host_command', executionMode: 'main_window', source: 'host', sourceLabel: '主窗口', pluginName: '' },
              ],
              locale: 'zh-CN',
              serverInfo: {
                apiRevision: 14,
                capabilities: ['update_status', 'update_check', 'update_apply', 'thread_cancel', 'slash_commands'],
                versionDrifted: false,
              },
            }
          : {
              ok: true,
              action: 'send',
              locale: 'zh-CN',
              serverInfo: {
                apiRevision: 14,
                capabilities: ['update_status', 'update_check', 'update_apply', 'thread_cancel', 'slash_commands'],
                versionDrifted: false,
              },
              thread: { threadId: 'pt-ui-thr-001', runState: 'RUN_STATE_RUNNING', archived: false },
            },
      ),
  });
  chatInput.value = 'context line';
  chatInput.setSelectionRange(12, 12);
  vmCtx.api.triggerSlashButtonEntry();
  await new Promise((r) => setTimeout(r, 20));
  fetchCalls.length = 0;
  assert.equal(chatInput.value, 'context line\n/');
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  assert.equal(vmCtx.api.getState().slashMenuQuery, '');

  const coordItem = vmCtx.api.getState().slashMenuFilteredItems.find((x) => x.name === 'coord');
  assert.ok(coordItem);
  vmCtx.api.selectSlashCommandItem(coordItem);
  assert.equal(chatInput.value, 'context line\n/coord ');
  assert.equal(vmCtx.api.getState().activeSlashSkill?.name, 'coord');
  assert.equal(getEl('composer-skill-bar').hidden, false);

  // Typing arguments after multiline /coord preserves active skill chip instead of dropping it
  chatInput.value = 'context line\n/coord run now';
  vmCtx.api.syncActiveSlashSkillWithInput();
  assert.equal(vmCtx.api.getState().activeSlashSkill?.name, 'coord');
  assert.equal(getEl('composer-skill-bar').hidden, false);

  // Submitting multiline input sends authorized skillName alongside original multiline text
  await vmCtx.api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 1);
  const multiSentBody = JSON.parse(fetchCalls[0].opts.body);
  assert.equal(multiSentBody.skillName, 'coord');
  assert.equal(multiSentBody.message, 'context line\n/coord run now');
  assert.equal(vmCtx.api.getState().activeSlashSkill, null);

  // clearActiveSlashSkill({ stripPrefix: true }) strips second-line /cmd and leading spaces cleanly
  vmCtx.api.setCapabilities(['thread_cancel', 'slash_commands']);
  chatInput.value = 'context line\n/coord ';
  chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
  vmCtx.api.selectSlashCommandItem(coordItem);
  chatInput.value = 'context line\n/coord check';
  vmCtx.api.clearActiveSlashSkill({ stripPrefix: true });
  assert.equal(chatInput.value, 'context line\ncheck');

  chatInput.value = '  /coord ';
  chatInput.setSelectionRange(chatInput.value.length, chatInput.value.length);
  vmCtx.api.selectSlashCommandItem(coordItem);
  chatInput.value = '  /coord   check';
  vmCtx.api.clearActiveSlashSkill({ stripPrefix: true });
  assert.equal(chatInput.value, 'check');

  // Multiline B-class command \n/compact triggers host banner without sending, while \n/usr/bin/node sends normally
  fetchCalls.length = 0;
  chatInput.value = 'context line\n/compact';
  await vmCtx.api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 0);
  assert.equal(getEl('composer-host-cmd-banner').hidden, false);
  assert.equal(vmCtx.api.getState().pendingHostCmdPrompt?.name, 'compact');
  vmCtx.api.clearHostCommandBanner();
  assert.equal(getEl('composer-host-cmd-banner').hidden, true);

  chatInput.value = 'context line\n/usr/bin/node';
  await vmCtx.api.sendChatFollowUp();
  assert.equal(fetchCalls.length, 1);
  assert.equal(JSON.parse(fetchCalls[0].opts.body).message, 'context line\n/usr/bin/node');

  // G. P2-1: Initial loading Enter guard, zero-match Tab focus guard, and document-level Escape IME guard
  let resolveSlowCatalog = null;
  vmCtx.api.resetSlashCatalogState();
  nextResponseFactory = () =>
    new Promise((resolve) => {
      resolveSlowCatalog = resolve;
    });
  fetchCalls.length = 0;
  keyDownCalls.length = 0;
  chatInput.value = '/';
  chatInput.setSelectionRange(1, 1);
  vmCtx.api.syncSlashMenuFromInput();
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  assert.equal(vmCtx.api.getState().slashMenuFilteredItems.length, 0);
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('Enter'));
  assert.equal(
    fetchCalls.some((c) => c.url === '/api/thread_send'),
    false,
    'Enter while initial catalog is loading must NOT submit premature "/"',
  );
  assert.ok(keyDownCalls.includes('prevent:Enter'));
  assert.ok(keyDownCalls.includes('stop:Enter'));

  resolveSlowCatalog({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () =>
      JSON.stringify({
        ok: true,
        skills: [
          { command: '/coord', name: 'coord', description: 'Coordinate tasks', kind: 'skill', executionMode: 'inline_skill', source: 'workspace', sourceLabel: '工作区', pluginName: 'project-threads' },
        ],
        hostCommands: [
          { command: '/compact', name: 'compact', description: 'Compact thread', descriptions: { 'zh-CN': '压缩上下文', en: 'Compact' }, kind: 'host_command', executionMode: 'main_window', source: 'host', sourceLabel: '主窗口', pluginName: '' },
        ],
        locale: 'zh-CN',
        serverInfo: {
          apiRevision: 14,
          capabilities: ['update_status', 'update_check', 'update_apply', 'thread_cancel', 'slash_commands'],
          versionDrifted: false,
        },
      }),
  });
  await new Promise((r) => setTimeout(r, 20));

  // Tab while menu is open with 0 matches still prevents focus escape
  chatInput.value = '/zzzz-nomatch';
  chatInput.setSelectionRange(13, 13);
  vmCtx.api.syncSlashMenuFromInput();
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  assert.equal(vmCtx.api.getState().slashMenuFilteredItems.length, 0);
  keyDownCalls.length = 0;
  vmCtx.api.handleChatInputKeydown(mkKeyEvt('Tab'));
  assert.ok(keyDownCalls.includes('prevent:Tab'), 'Tab with zero matches must call preventDefault');
  assert.ok(keyDownCalls.includes('stop:Tab'));
  assert.equal(chatInput.value, '/zzzz-nomatch');

  // Document-level Escape honors IME composition guards before closing slash menu
  assert.equal(docListeners.keydown?.length > 0, true);
  keyDownCalls.length = 0;
  vmCtx.api.setImeComposing(true);
  docListeners.keydown[0](mkKeyEvt('Escape', { isComposing: true, keyCode: 229 }));
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);
  assert.equal(keyDownCalls.includes('prevent:Escape'), false);

  vmCtx.api.setImeComposing(false);
  docListeners.keydown[0](mkKeyEvt('Escape', { keyCode: 229 }));
  assert.equal(vmCtx.api.getState().slashMenuOpen, true);

  chatInput.focused = false;
  docListeners.keydown[0](mkKeyEvt('Escape'));
  assert.equal(vmCtx.api.getState().slashMenuOpen, false);
  assert.ok(keyDownCalls.includes('prevent:Escape'));
  assert.equal(chatInput.focused, true);
});
