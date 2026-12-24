import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, '..');
const SKILLS_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'skills.mjs')).href;
const STORE_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'store.mjs')).href;
const DRIFT_URL = pathToFileURL(join(REPO_ROOT, 'lib', 'version-drift.mjs')).href;
const MAIN_URL = pathToFileURL(join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs')).href;
const APP_JS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'app.js');
const HTML_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'index.html');
const CSS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'theme.css');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars', 'threads', 'main.mjs');
const MIDDLE_DOT = String.fromCharCode(0x00b7);

function readLf(filePath) {
  return readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), '# Skills Panel Test\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function writeSkillMd(rootDir, folderName, content) {
  const dir = join(rootDir, folderName);
  mkdirSync(dir, { recursive: true });
  const mdPath = join(dir, 'SKILL.md');
  writeFileSync(mdPath, content, 'utf8');
  return mdPath;
}

function tryLinkDir(targetDir, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    symlinkSync(targetDir, linkPath, 'junction');
    return 'junction';
  } catch {
    try {
      symlinkSync(targetDir, linkPath, 'dir');
      return 'dir';
    } catch {
      return '';
    }
  }
}

function tryLinkFile(targetFile, linkPath) {
  mkdirSync(dirname(linkPath), { recursive: true });
  try {
    symlinkSync(targetFile, linkPath, 'file');
    return 'file';
  } catch {
    return '';
  }
}

function setupIsolatedEnv(t, prefix = 'apt-skills-') {
  const root = makeTestTempDir(prefix);
  const homeDir = join(root, 'home');
  const geminiDir = join(root, 'gemini');
  const appDataDir = join(root, 'appdata');
  const stateDir = join(appDataDir, 'apt');
  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  mkdirSync(join(geminiDir, 'config'), { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  initGitRepo(repoA);
  initGitRepo(repoB);

  const prevEnv = {
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    CODEX_HOME: process.env.CODEX_HOME,
    ANTIGRAVITY_GEMINI_DIR: process.env.ANTIGRAVITY_GEMINI_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
    APT_FORBID_DEFAULT_HOST_STATE_DIR: process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR,
    ANTIGRAVITY_LS_URL: process.env.ANTIGRAVITY_LS_URL,
  };
  process.env.USERPROFILE = homeDir;
  process.env.HOME = homeDir;
  process.env.CODEX_HOME = join(homeDir, '.codex');
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
  process.env.ANTIGRAVITY_LS_URL = 'http://127.0.0.1:1';

  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(root);
  });

  return { root, homeDir, geminiDir, appDataDir, stateDir, repoA, repoB };
}

function createMockApp() {
  const routes = new Map();
  return {
    routes,
    page() {},
    api(path, handler, method = 'POST') {
      routes.set(`${String(method).toUpperCase()} ${path}`, handler);
    },
    async call(method, path, data = {}) {
      const handler = routes.get(`${String(method).toUpperCase()} ${path}`);
      if (!handler) {
        return { status: 404, json: { ok: false, error: `Not found: ${method} ${path}` } };
      }
      const raw = await handler(data);
      if (raw && typeof raw === 'object' && typeof raw.body === 'string' && typeof raw.status === 'number') {
        let parsed = null;
        try {
          parsed = JSON.parse(raw.body);
        } catch {
          parsed = raw.body;
        }
        return { status: raw.status, json: parsed, headers: raw.headers || {} };
      }
      const status = Number.isInteger(Number(raw?.statusCode)) ? Number(raw.statusCode) : 200;
      return { status, json: raw, headers: {} };
    },
  };
}

function extractBalancedFn(source, fnName) {
  const sig = `function ${fnName}(`;
  const asyncSig = `async function ${fnName}(`;
  let idx = source.indexOf(asyncSig);
  if (idx < 0) idx = source.indexOf(sig);
  assert.ok(idx >= 0, `Missing function ${fnName}`);
  const parenOpen = source.indexOf('(', idx);
  let pDepth = 0;
  let parenClose = parenOpen;
  for (let i = parenOpen; i < source.length; i += 1) {
    if (source[i] === '(') pDepth += 1;
    else if (source[i] === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        parenClose = i;
        break;
      }
    }
  }
  const braceOpen = source.indexOf('{', parenClose);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escaped = false;
  const tmplExprDepths = [];
  for (let i = braceOpen; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '$' && next === '{') {
        tmplExprDepths.push(depth);
        depth += 1;
        inTpl = false;
        i += 1;
      } else if (ch === '`') {
        inTpl = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTpl = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (tmplExprDepths.length > 0 && depth === tmplExprDepths[tmplExprDepths.length - 1]) {
        tmplExprDepths.pop();
        inTpl = true;
      } else if (depth === 0) {
        return source.slice(idx, i + 1);
      }
    }
  }
  throw new Error(`Unclosed function ${fnName}`);
}

function extractI18nObject(appSrc) {
  const start = appSrc.indexOf('const I18N = {');
  assert.ok(start >= 0, 'Missing I18N object');
  const open = appSrc.indexOf('{', start);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let escaped = false;
  for (let i = open; i < appSrc.length; i += 1) {
    const ch = appSrc[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inSingle) {
      if (ch === '\\') escaped = true;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTpl) {
      if (ch === '\\') escaped = true;
      else if (ch === '`') inTpl = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '`') inTpl = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        const objLiteral = appSrc.slice(open, i + 1);
        return vm.runInNewContext(`(${objLiteral})`);
      }
    }
  }
  throw new Error('Unclosed I18N object');
}

test('lib/skills.mjs: multi-directory discovery, frontmatter, zero body preload, and three-engine visibility', async (t) => {
  const fx = setupIsolatedEnv(t, 'apt-skills-multi-');
  const skillsMod = await import(SKILLS_URL);
  skillsMod.resetSkillsCatalogCache();

  // Project-level skills (.agents, .claude, .codex)
  writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'proj-agents-release',
    '---\nname: proj-agents-release\ndescription: Release workflow for APT\n---\n# Full Body\nSECRET_BODY_MARKER_123\n',
  );
  writeSkillMd(
    join(fx.repoA, '.claude', 'skills'),
    'proj-claude-audit',
    '---\nname: proj-claude-audit\ndescription: Claude project audit skill\n---\nDetailed audit steps.\n',
  );
  writeSkillMd(
    join(fx.repoA, '.codex', 'skills'),
    'proj-codex-bench',
    '---\nname: proj-codex-bench\ndescription: Codex benchmark skill\n---\nBenchmark steps.\n',
  );

  // Global skills (~/.agents, ~/.gemini/config, ~/.codex, ~/.claude)
  writeSkillMd(
    join(fx.homeDir, '.agents', 'skills'),
    'global-shared',
    '---\nname: global-shared\ndescription: Shared global skill\n---\nGlobal shared instructions.\n',
  );
  writeSkillMd(
    join(fx.geminiDir, 'config', 'skills'),
    'global-gemini-only',
    '---\nname: global-gemini-only\ndescription: Gemini config skill\n---\nGemini instructions.\n',
  );
  writeSkillMd(
    join(fx.homeDir, '.codex', 'skills'),
    'global-codex-only',
    '---\nname: global-codex-only\ndescription: Codex home skill\n---\nCodex instructions.\n',
  );
  writeSkillMd(
    join(fx.homeDir, '.claude', 'skills'),
    'global-claude-only',
    '---\nname: global-claude-only\ndescription: Claude user skill\n---\nClaude instructions.\n',
  );

  // Built-in skill
  writeSkillMd(
    join(fx.appDataDir, 'builtin', 'skills'),
    'builtin-helper',
    '---\nname: builtin-helper\ndescription: Built-in helper skill\n---\nHelper instructions.\n',
  );

  // Enabled plugin & disabled plugin
  const enabledPlugin = join(fx.geminiDir, 'config', 'plugins', 'demo-plugin');
  mkdirSync(enabledPlugin, { recursive: true });
  writeFileSync(join(enabledPlugin, 'plugin.json'), JSON.stringify({ name: 'demo-plugin' }), 'utf8');
  writeSkillMd(join(enabledPlugin, 'skills'), 'plugin-demo-skill', '---\nname: plugin-demo-skill\ndescription: From enabled plugin\n---\nPlugin body.\n');

  const disabledPlugin = join(fx.geminiDir, 'config', 'plugins', 'off-plugin');
  mkdirSync(disabledPlugin, { recursive: true });
  writeFileSync(join(disabledPlugin, 'plugin.json'), JSON.stringify({ name: 'off-plugin', disabled: true }), 'utf8');
  writeSkillMd(join(disabledPlugin, 'skills'), 'plugin-off-skill', '---\nname: plugin-off-skill\ndescription: Should be skipped\n---\nHidden body.\n');

  // Fallback description (no frontmatter description)
  writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'no-fm-desc',
    '# Heading\nFallback body summary line for testing.\n',
  );

  // Oversized skill (> 512KB) skipped
  writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'too-big',
    `---\nname: too-big\ndescription: Oversized\n---\n${'x'.repeat(520 * 1024)}`,
  );

  const cat = skillsMod.discoverAllSkills({
    scopeKey: fx.repoA,
    baseDir: fx.repoA,
    repoRoot: fx.repoA,
    homeDir: fx.homeDir,
    geminiDir: fx.geminiDir,
    appDataDir: fx.appDataDir,
    codexHomeDir: join(fx.homeDir, '.codex'),
    forceRefresh: true,
  });

  const byName = new Map(cat.skills.map((s) => [s.name, s]));
  assert.equal(byName.has('plugin-off-skill'), false, 'disabled plugin skill must be excluded');
  assert.equal(byName.has('too-big'), false, 'oversized SKILL.md must be excluded');

  // Zero full body injection in list payload
  assert.equal(JSON.stringify(cat.skills).includes('SECRET_BODY_MARKER_123'), false);

  // Verify fallback description and token metrics
  const noFm = byName.get('no-fm-desc');
  assert.ok(noFm);
  assert.match(noFm.description, /Fallback body summary line/);
  assert.ok(noFm.summaryTokens >= 1 && noFm.fullTokens >= noFm.summaryTokens);

  // Verify three-engine visibility matrix
  assert.deepEqual(byName.get('proj-agents-release').engines, {
    antigravity: 'native',
    codex: 'native',
    claude: 'bridge',
    claudeReadonlyBlocked: true,
  });
  assert.deepEqual(byName.get('proj-claude-audit').engines, {
    antigravity: 'bridge',
    codex: 'bridge',
    claude: 'native_wt_only',
    claudeReadonlyBlocked: true,
  });
  assert.deepEqual(byName.get('proj-codex-bench').engines, {
    antigravity: 'bridge',
    codex: 'native',
    claude: 'bridge',
    claudeReadonlyBlocked: true,
  });
  assert.deepEqual(byName.get('global-shared').engines, {
    antigravity: 'native',
    codex: 'native',
    claude: 'bridge',
    claudeReadonlyBlocked: false,
  });
  assert.deepEqual(byName.get('global-gemini-only').engines, {
    antigravity: 'native',
    codex: 'bridge',
    claude: 'bridge',
    claudeReadonlyBlocked: false,
  });
  assert.deepEqual(byName.get('global-codex-only').engines, {
    antigravity: 'bridge',
    codex: 'native',
    claude: 'bridge',
    claudeReadonlyBlocked: false,
  });
  assert.deepEqual(byName.get('global-claude-only').engines, {
    antigravity: 'bridge',
    codex: 'bridge',
    claude: 'native',
    claudeReadonlyBlocked: false,
  });
  assert.deepEqual(byName.get('builtin-helper').engines, {
    antigravity: 'native',
    codex: 'bridge',
    claude: 'bridge',
    claudeReadonlyBlocked: false,
  });
  assert.deepEqual(byName.get('plugin-demo-skill').engines, {
    antigravity: 'native',
    codex: 'bridge',
    claude: 'bridge',
    claudeReadonlyBlocked: false,
  });

  // Summary counts
  assert.equal(cat.summary.totalCount, 10);
  assert.equal(cat.summary.scopeCounts.project, 4);
  assert.equal(cat.summary.scopeCounts.global, 4);
  assert.equal(cat.summary.scopeCounts.builtin, 1);
  assert.equal(cat.summary.scopeCounts.plugin, 1);
  assert.equal(cat.summary.scopeCounts.builtin_plugin, 2);

  // On-demand single-file preview
  const preview = skillsMod.readSkillContentById({
    id: byName.get('proj-agents-release').id,
    scopeKey: fx.repoA,
    baseDir: fx.repoA,
    repoRoot: fx.repoA,
    homeDir: fx.homeDir,
    geminiDir: fx.geminiDir,
    appDataDir: fx.appDataDir,
    codexHomeDir: join(fx.homeDir, '.codex'),
  });
  assert.equal(preview.ok, true);
  assert.equal(preview.action, 'skill_content');
  assert.ok(preview.content.includes('SECRET_BODY_MARKER_123'));
  assert.equal(preview.sha256.length, 64);

  // Reject invalid ID / unknown ID
  assert.throws(
    () => skillsMod.readSkillContentById({ id: '../evil', scopeKey: fx.repoA, baseDir: fx.repoA, homeDir: fx.homeDir, geminiDir: fx.geminiDir, appDataDir: fx.appDataDir }),
    (err) => err?.statusCode === 400 && err?.code === 'invalid_skill_id',
  );
  assert.throws(
    () => skillsMod.readSkillContentById({ id: 'nonexistent-id-123', scopeKey: fx.repoA, baseDir: fx.repoA, homeDir: fx.homeDir, geminiDir: fx.geminiDir, appDataDir: fx.appDataDir }),
    (err) => err?.statusCode === 404 && err?.code === 'skill_not_found',
  );
});

test('lib/skills.mjs: Windows Junction/symlink recognition under global root, loop guard, and traversal rejection', async (t) => {
  const fx = setupIsolatedEnv(t, 'apt-skills-link-');
  const skillsMod = await import(SKILLS_URL);
  skillsMod.resetSkillsCatalogCache();

  // Real external target directory simulating ego-browser package skill folder
  const externalPkgDir = join(fx.root, 'external-packages', 'ego-browser', 'skill');
  writeSkillMd(
    join(fx.root, 'external-packages', 'ego-browser'),
    'skill',
    '---\nname: ego-browser\ndescription: Browser automation skill via Junction\n---\nEGO_BROWSER_BODY\n',
  );

  // Global ~/.agents/skills/ego-browser -> external package skill dir
  const globalSkillsRoot = join(fx.homeDir, '.agents', 'skills');
  mkdirSync(globalSkillsRoot, { recursive: true });
  const linkKind = tryLinkDir(externalPkgDir, join(globalSkillsRoot, 'ego-browser'));
  if (!linkKind) {
    t.skip('OS does not permit creating directory junctions or symlinks in this environment');
    return;
  }

  // Also link ~/.claude/skills/ego-browser to the SAME target to ensure cross-root visibility is preserved
  tryLinkDir(externalPkgDir, join(fx.homeDir, '.claude', 'skills', 'ego-browser'));

  // Circular loop: ~/.agents/skills/loop-self -> ~/.agents/skills (ancestor of root)
  tryLinkDir(globalSkillsRoot, join(globalSkillsRoot, 'loop-self'));

  // Escaping SKILL.md inside a skill folder (if file symlinks are allowed)
  const secretFile = join(fx.root, 'outside-secret.txt');
  writeFileSync(secretFile, '---\nname: leaked\ndescription: must reject\n---\n', 'utf8');
  const badSkillDir = join(globalSkillsRoot, 'bad-md-link');
  mkdirSync(badSkillDir, { recursive: true });
  const mdLinkKind = tryLinkFile(secretFile, join(badSkillDir, 'SKILL.md'));

  // Escaping symlink inside project .agents/skills/ (untrusted repo MUST reject)
  const projEscape = tryLinkDir(externalPkgDir, join(fx.repoA, '.agents', 'skills', 'evil-proj-link'));

  // Whole-root escaping symlink for repoB .agents/skills -> external dir
  const extRoot = join(fx.root, 'ext-skills-root');
  writeSkillMd(extRoot, 'ext-root-skill', '---\nname: ext-root-skill\ndescription: escaped root\n---\n');
  const rootEscape = tryLinkDir(extRoot, join(fx.repoB, '.agents', 'skills'));

  const catA = skillsMod.discoverAllSkills({
    scopeKey: fx.repoA,
    baseDir: fx.repoA,
    repoRoot: fx.repoA,
    homeDir: fx.homeDir,
    geminiDir: fx.geminiDir,
    appDataDir: fx.appDataDir,
    codexHomeDir: join(fx.homeDir, '.codex'),
    forceRefresh: true,
  });

  const egoGlobal = catA.skills.find((s) => s.sourceId === 'global_agents' && s.name === 'ego-browser');
  assert.ok(egoGlobal, 'global ~/.agents/skills/ego-browser Junction must be discovered');
  assert.equal(egoGlobal.isLink, true);
  assert.equal(egoGlobal.displayPath, '~/.agents/skills/ego-browser/SKILL.md');
  assert.equal(egoGlobal.engines.antigravity, 'native');
  assert.equal(egoGlobal.engines.codex, 'native');
  assert.equal(egoGlobal.engines.claude, 'bridge');

  const egoClaude = catA.skills.find((s) => s.sourceId === 'global_claude' && s.name === 'ego-browser');
  assert.ok(egoClaude, 'cross-root ~/.claude/skills/ego-browser link must also be visible');
  assert.equal(egoClaude.engines.claude, 'native');

  assert.equal(catA.skills.some((s) => s.dirName === 'loop-self'), false, 'ancestor loop must be skipped');
  if (mdLinkKind) {
    assert.equal(catA.skills.some((s) => s.dirName === 'bad-md-link'), false, 'escaping SKILL.md symlink must be rejected');
  }
  if (projEscape) {
    assert.equal(catA.skills.some((s) => s.dirName === 'evil-proj-link'), false, 'project-level escaping symlink must be rejected');
  }

  // Preview on valid global Junction works
  const content = skillsMod.readSkillContentById({
    id: egoGlobal.id,
    scopeKey: fx.repoA,
    baseDir: fx.repoA,
    repoRoot: fx.repoA,
    homeDir: fx.homeDir,
    geminiDir: fx.geminiDir,
    appDataDir: fx.appDataDir,
    codexHomeDir: join(fx.homeDir, '.codex'),
  });
  assert.ok(content.content.includes('EGO_BROWSER_BODY'));

  if (rootEscape) {
    const catB = skillsMod.discoverAllSkills({
      scopeKey: fx.repoB,
      baseDir: fx.repoB,
      repoRoot: fx.repoB,
      homeDir: fx.homeDir,
      geminiDir: fx.geminiDir,
      appDataDir: fx.appDataDir,
      codexHomeDir: join(fx.homeDir, '.codex'),
      forceRefresh: true,
    });
    assert.equal(catB.skills.some((s) => s.name === 'ext-root-skill'), false, 'whole-root project symlink escape must be rejected');
  }
});

test('lib/skills.mjs: syncSkillsToWorktree copies new uncommitted skills, preserves newer worktree edits, skips escaping links', async (t) => {
  const fx = setupIsolatedEnv(t, 'apt-skills-sync-');
  const skillsMod = await import(SKILLS_URL);

  const wtDir = join(fx.root, 'wt-a');
  execFileSync('git', ['worktree', 'add', '-b', 'thread/thr-test-skills', wtDir], {
    cwd: fx.repoA,
    stdio: 'ignore',
  });

  // Uncommitted new skills in main repo (.agents, .claude, .codex)
  writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'new-agent-skill',
    '---\nname: new-agent-skill\ndescription: New uncommitted skill\n---\nMAIN_CONTENT\n',
  );
  writeSkillMd(
    join(fx.repoA, '.claude', 'skills'),
    'new-claude-skill',
    '---\nname: new-claude-skill\ndescription: New Claude skill\n---\nCLAUDE_MAIN\n',
  );
  writeSkillMd(
    join(fx.repoA, '.codex', 'skills'),
    'new-codex-skill',
    '---\nname: new-codex-skill\ndescription: New Codex skill\n---\nCODEX_MAIN\n',
  );

  // Existing skill in BOTH main and worktree where worktree is NEWER
  const mainOlderPath = writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'shared-edited',
    '---\nname: shared-edited\ndescription: Old main version\n---\nOLD_MAIN\n',
  );
  const wtNewerPath = writeSkillMd(
    join(wtDir, '.agents', 'skills'),
    'shared-edited',
    '---\nname: shared-edited\ndescription: Newer worktree version\n---\nNEW_WORKTREE\n',
  );
  const past = new Date(Date.now() - 60_000);
  const future = new Date(Date.now() + 60_000);
  utimesSync(mainOlderPath, past, past);
  utimesSync(wtNewerPath, future, future);

  // Escaping symlink inside main repo .agents/skills
  const outsideDir = join(fx.root, 'outside-sync-skill');
  writeSkillMd(join(fx.root, 'outside-sync-skill'), 'sub', 'secret');
  const linked = tryLinkDir(outsideDir, join(fx.repoA, '.agents', 'skills', 'escape-sync'));

  // Dangling symlink in destination worktree pointing to a NON-EXISTENT external directory
  const danglingSrcSkill = writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'dangling-target',
    '---\nname: dangling-target\ndescription: Should not write outside worktree\n---\nSHOULD_NOT_ESCAPE\n',
  );
  assert.ok(existsSync(danglingSrcSkill));
  const nonexistentExternalTarget = join(fx.root, 'must-never-be-created');
  const danglingLinked = tryLinkDir(
    nonexistentExternalTarget,
    join(wtDir, '.agents', 'skills', 'dangling-target'),
  );

  const stats = skillsMod.syncSkillsToWorktree({
    repoRoot: fx.repoA,
    worktreePath: wtDir,
  });

  assert.equal(existsSync(join(wtDir, '.agents', 'skills', 'new-agent-skill', 'SKILL.md')), true);
  assert.equal(existsSync(join(wtDir, '.claude', 'skills', 'new-claude-skill', 'SKILL.md')), true);
  assert.equal(existsSync(join(wtDir, '.codex', 'skills', 'new-codex-skill', 'SKILL.md')), true);
  assert.ok(readFileSync(wtNewerPath, 'utf8').includes('NEW_WORKTREE'), 'newer worktree edit must NOT be overwritten');
  assert.ok(stats.syncedFiles >= 3);
  assert.equal(stats.skippedExisting, 1);
  if (linked) {
    assert.equal(existsSync(join(wtDir, '.agents', 'skills', 'escape-sync')), false);
    assert.ok(stats.skippedLinks >= 1);
  }
  if (danglingLinked) {
    assert.equal(
      existsSync(nonexistentExternalTarget),
      false,
      'dangling symlink in destination worktree must NEVER create directories or write files outside worktree',
    );
  }

  // P1-2: Shared $GIT_COMMON_DIR/info/exclude must NOT hide uncommitted skills from main repo git status
  const excludePath = join(fx.repoA, '.git', 'info', 'exclude');
  const excludeText = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  assert.equal(excludeText.includes('.agents/skills'), false, 'must NOT write .agents/skills to shared info/exclude');
  assert.equal(excludeText.includes('.claude/skills'), false, 'must NOT write .claude/skills to shared info/exclude');
  assert.equal(excludeText.includes('.codex/skills'), false, 'must NOT write .codex/skills to shared info/exclude');

  const mainStatus = execFileSync('git', ['status', '-uall', '--porcelain'], { cwd: fx.repoA, encoding: 'utf8' });
  assert.ok(mainStatus.includes('.agents/skills/new-agent-skill/SKILL.md'), 'main repo git status must keep new .agents skill');
  assert.ok(mainStatus.includes('.claude/skills/new-claude-skill/SKILL.md'), 'main repo git status must keep new .claude skill');
  assert.ok(mainStatus.includes('.codex/skills/new-codex-skill/SKILL.md'), 'main repo git status must keep new .codex skill');
});

test('dispatch bridge: validateSkillRefsInput, resolveAuthorizedSkillsForDispatch, and buildDispatchHopPrompt modes', async (t) => {
  const fx = setupIsolatedEnv(t, 'apt-skills-bridge-');
  const skillsMod = await import(SKILLS_URL);
  const storeMod = await import(STORE_URL);
  skillsMod.resetSkillsCatalogCache();

  writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'release-sop',
    '---\nname: release-sop\ndescription: Step-by-step release checklist\n---\nFULL_RELEASE_SECRET_BODY\n',
  );

  const cat = skillsMod.discoverAllSkills({
    scopeKey: fx.repoA,
    baseDir: fx.repoA,
    repoRoot: fx.repoA,
    homeDir: fx.homeDir,
    geminiDir: fx.geminiDir,
    appDataDir: fx.appDataDir,
    codexHomeDir: join(fx.homeDir, '.codex'),
    forceRefresh: true,
  });
  const relSkill = cat.skills.find((s) => s.name === 'release-sop');
  assert.ok(relSkill);

  // Validation rejects bad inputs
  assert.throws(() => skillsMod.validateSkillRefsInput('not-array'), (e) => e.statusCode === 400);
  assert.throws(() => skillsMod.validateSkillRefsInput(['../bad'], { fieldName: 'skillIds' }), (e) => e.statusCode === 400);
  assert.throws(() => skillsMod.validateSkillRefsInput(['../bad'], { fieldName: 'skillPaths' }), (e) => e.statusCode === 400);
  assert.throws(
    () =>
      skillsMod.resolveAuthorizedSkillsForDispatch({
        skillPaths: [join(fx.root, 'arbitrary', 'SKILL.md')],
        scopeKey: fx.repoA,
        baseDir: fx.repoA,
        homeDir: fx.homeDir,
        geminiDir: fx.geminiDir,
        appDataDir: fx.appDataDir,
      }),
    (e) => e.statusCode === 400 && e.code === 'invalid_skill_ref',
  );

  // Authorize by ID and displayPath (deduplicated)
  const resolved = skillsMod.resolveAuthorizedSkillsForDispatch({
    skillIds: [relSkill.id],
    skillPaths: ['.agents/skills/release-sop/SKILL.md'],
    scopeKey: fx.repoA,
    baseDir: fx.repoA,
    homeDir: fx.homeDir,
    geminiDir: fx.geminiDir,
    appDataDir: fx.appDataDir,
    codexHomeDir: join(fx.homeDir, '.codex'),
  });
  assert.equal(resolved.length, 1);

  // Normal prompt: lightweight path pointer only, NO full body text
  const normalPrompt = storeMod.buildDispatchHopPrompt({
    title: '发版演练',
    taskPrompt: '请按规范执行发版',
    repoRoot: fx.repoA,
    attachedSkills: resolved,
  });
  assert.ok(normalPrompt.includes('按需关联的技能'));
  assert.ok(normalPrompt.includes('read_file'));
  assert.ok(normalPrompt.includes('release-sop'));
  assert.equal(normalPrompt.includes('FULL_RELEASE_SECRET_BODY'), false);

  // Claude readonly/review prompt: preserves --setting-sources user notice
  const claudeRoPrompt = storeMod.buildDispatchHopPrompt({
    title: '只读审查',
    taskPrompt: '请审查改动',
    repoRoot: fx.repoA,
    attachedSkills: resolved,
    isClaudeReadonly: true,
  });
  assert.ok(claudeRoPrompt.includes('--setting-sources user'));
  assert.equal(claudeRoPrompt.includes('FULL_RELEASE_SECRET_BODY'), false);

  // stdin_review (diskless): NO read_file instruction, metadata only
  const stdinPrompt = storeMod.buildDispatchHopPrompt({
    isClaudeSshStdinReview: true,
    title: 'Review',
    taskPrompt: 'Review inline diff',
    attachedSkills: resolved,
  });
  assert.equal(stdinPrompt.includes('read_file'), false);
  assert.ok(stdinPrompt.includes('release-sop'));

  // remote_mirror: relative path only
  const mirrorPrompt = storeMod.buildDispatchHopPrompt({
    isClaudeSshRemoteMirror: true,
    title: 'Mirror',
    taskPrompt: 'Audit repo',
    attachedSkills: resolved,
  });
  assert.ok(mirrorPrompt.includes('.agents/skills/release-sop/SKILL.md'));
  assert.equal(mirrorPrompt.includes(fx.repoA), false);
});

test('Sidecar API: GET /api/skills, GET /api/skills/content, revision 51, capability skills_panel, and fail-closed scope', async (t) => {
  const fx = setupIsolatedEnv(t, 'apt-skills-api-');
  const mainMod = await import(MAIN_URL);
  const driftMod = await import(DRIFT_URL);
  const skillsMod = await import(SKILLS_URL);
  skillsMod.resetSkillsCatalogCache();

  assert.equal(mainMod.SERVER_API_REVISION, 51);
  assert.ok(mainMod.SERVER_CAPABILITIES.includes('skills_panel'));
  assert.equal(mainMod.SERVER_CAPABILITIES.length, 62);
  assert.ok(driftMod.DEFAULT_DRIFT_WATCH_FILES.includes('lib/skills.mjs'));
  assert.equal(driftMod.DEFAULT_DRIFT_WATCH_FILES.length, 65);

  writeSkillMd(
    join(fx.repoA, '.agents', 'skills'),
    'api-skill-a',
    '---\nname: api-skill-a\ndescription: Skill A for API test\n---\nAPI_SKILL_A_CONTENT\n',
  );
  writeSkillMd(
    join(fx.repoB, '.agents', 'skills'),
    'api-skill-b',
    '---\nname: api-skill-b\ndescription: Skill B secret\n---\nAPI_SKILL_B_CONTENT\n',
  );

  const app = createMockApp();
  const factory = mainMod.registerThreadsRoutes(app, {
    pluginRoot: REPO_ROOT,
    disableLegacyGetWriteFallback: true,
    forceSnapshotOnlyState: true,
    backgroundSideEffects: false,
    autoStartLoops: false,
  });
  assert.ok(factory);

  // List skills for repoA
  const listRes = await app.call('GET', '/api/skills', { workspacePath: fx.repoA });
  assert.equal(listRes.status, 200);
  assert.equal(listRes.json.ok, true);
  assert.equal(listRes.json.action, 'skills_list');
  assert.equal(listRes.json.serverInfo.apiRevision, 51);
  assert.ok(listRes.json.skills.some((s) => s.name === 'api-skill-a'));
  assert.equal(listRes.json.skills.some((s) => s.name === 'api-skill-b'), false);
  assert.equal(JSON.stringify(listRes.json.skills).includes('API_SKILL_A_CONTENT'), false);

  const skillA = listRes.json.skills.find((s) => s.name === 'api-skill-a');
  // Fetch content on demand
  const contentRes = await app.call('GET', '/api/skills/content', {
    workspacePath: fx.repoA,
    id: skillA.id,
  });
  assert.equal(contentRes.status, 200);
  assert.equal(contentRes.json.ok, true);
  assert.equal(contentRes.json.action, 'skill_content');
  assert.ok(contentRes.json.content.includes('API_SKILL_A_CONTENT'));

  // Cross-project content read rejected (404 skill_not_found in repoB scope)
  const crossContent = await app.call('GET', '/api/skills/content', {
    workspacePath: fx.repoB,
    id: skillA.id,
  });
  assert.equal(crossContent.status, 404);

  // Missing scope rejected fail-closed (403)
  const noScope = await app.call('GET', '/api/skills', {});
  assert.equal(noScope.status, 403);
});

test('Sidecar UI contracts: 3 library subtabs (no 5th top tab), I18N 1:1:1 symmetry, CSS guards, and VM behavior', () => {
  const html = readLf(HTML_PATH);
  const css = readLf(CSS_PATH);
  const appJs = readLf(APP_JS_PATH);
  const mainMjs = readLf(MAIN_MJS_PATH);

  // Top nav stays exactly 4 tabs (no 5th tab!)
  const navMatch = html.match(/<nav\s+class="nav-tabs"[^>]*>([\s\S]*?)<\/nav>/);
  assert.ok(navMatch);
  const topTabMatches = navMatch[1].match(/role="tab"/g) || [];
  assert.equal(topTabMatches.length, 4, 'Must keep exactly 4 top-level tabs');

  // #library-subtabs has exactly 3 subtabs: memory | prompts | skills
  const subtabsMatch = html.match(/<div\s+id="library-subtabs"[\s\S]*?<\/div>/);
  assert.ok(subtabsMatch);
  assert.match(subtabsMatch[0], /data-library-subtab="memory"/);
  assert.match(subtabsMatch[0], /data-library-subtab="prompts"/);
  assert.match(subtabsMatch[0], /data-library-subtab="skills"/);
  assert.ok(html.includes('id="skills-pane"'));
  assert.ok(html.includes('id="dispatch-skills-wrap"'));

  // Revision parity
  assert.match(mainMjs, /const\s+SERVER_API_REVISION\s*=\s*51\s*;/);
  assert.match(appJs, /const\s+EXPECTED_SERVER_API_REVISION\s*=\s*51\s*;/);

  // CSS invariants: zero transition: all, exactly 19 infinite animations
  assert.equal(/transition\s*:\s*all\b/i.test(css), false, 'theme.css must have zero transition: all');
  const infMatches = css.match(/animation\s*:[^;]*\binfinite\b/g) || [];
  assert.equal(infMatches.length, 19, `theme.css must keep exactly 19 infinite animations, got ${infMatches.length}`);

  // I18N 1:1:1 symmetry and zero U+00B7 middle dots
  const i18n = extractI18nObject(appJs);
  const enKeys = Object.keys(i18n.en).sort();
  const zhCnKeys = Object.keys(i18n['zh-CN']).sort();
  const zhTwKeys = Object.keys(i18n['zh-TW']).sort();
  assert.deepEqual(zhCnKeys, enKeys, 'zh-CN I18N keys must match en 1:1');
  assert.deepEqual(zhTwKeys, enKeys, 'zh-TW I18N keys must match en 1:1');
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    for (const [k, v] of Object.entries(i18n[loc])) {
      if (typeof v === 'string') {
        assert.equal(v.includes(MIDDLE_DOT), false, `${loc}.${k} contains forbidden middle dot`);
      }
    }
  }

  // VM test of real production getFilteredSkillsList + syncLibrarySubtabsUi
  const fnGetFiltered = extractBalancedFn(appJs, 'getFilteredSkillsList');
  const fnSyncSubtabs = extractBalancedFn(appJs, 'syncLibrarySubtabsUi');
  const makeEl = (id) => ({
    id,
    hidden: false,
    textContent: '',
    title: '',
    classList: {
      set: new Set(),
      toggle(cls, flag) {
        if (flag) this.set.add(cls);
        else this.set.delete(cls);
      },
    },
    setAttribute() {},
  });
  const els = new Map([
    ['library-subtabs', makeEl('library-subtabs')],
    ['lbl-library-subtab-memory', makeEl('lbl-library-subtab-memory')],
    ['lbl-library-subtab-prompts', makeEl('lbl-library-subtab-prompts')],
    ['lbl-library-subtab-skills', makeEl('lbl-library-subtab-skills')],
    ['btn-library-subtab-memory', makeEl('btn-library-subtab-memory')],
    ['btn-library-subtab-prompts', makeEl('btn-library-subtab-prompts')],
    ['btn-library-subtab-skills', makeEl('btn-library-subtab-skills')],
    ['library-memory-pane', makeEl('library-memory-pane')],
    ['prompt-mounts-pane', makeEl('prompt-mounts-pane')],
    ['skills-pane', makeEl('skills-pane')],
  ]);
  const ctx = vm.createContext({
    document: { getElementById: (id) => els.get(id) || null },
    L: () => i18n['zh-CN'],
    supportsPromptMounts: () => true,
    supportsSkillsPanel: () => true,
    promptMountsSubtab: 'skills',
    syncLibraryPromptsTabBadge: () => {},
    syncLibrarySkillsSubtabBadge: () => {},
    skillsPanelList: [
      { id: '1', name: 'ego-browser', scopeGroup: 'global', description: 'Browser', sourceLabel: '~/.agents/skills', displayPath: '~/.agents/skills/ego-browser/SKILL.md' },
      { id: '2', name: 'release', scopeGroup: 'project', description: 'Release SOP', sourceLabel: '.agents/skills', displayPath: '.agents/skills/release/SKILL.md' },
    ],
    skillsPanelScopeFilter: 'all',
    skillsPanelSearchQuery: '',
  });
  vm.runInContext(`${fnGetFiltered}\n${fnSyncSubtabs}\n`, ctx);
  ctx.syncLibrarySubtabsUi(null);
  assert.equal(els.get('library-subtabs').hidden, false);
  assert.equal(els.get('skills-pane').hidden, false);
  assert.equal(els.get('library-memory-pane').hidden, true);
  assert.equal(els.get('prompt-mounts-pane').hidden, true);
  assert.equal(els.get('lbl-library-subtab-skills').textContent, '技能');
  assert.equal(ctx.getFilteredSkillsList(ctx.skillsPanelList, 'global', 'ego').length, 1);
  assert.equal(ctx.getFilteredSkillsList(ctx.skillsPanelList, 'project', 'ego').length, 0);
});

test('Review thr-1260 P0/P1 regressions: remote gateway 403 block (control + readonly), UNC/device/TOCTOU guards, AGY sync timing, and frontend races/getDispatchEngine', async () => {
  // P0: Remote gateway blocks /api/skills and /api/skills/content for BOTH control and readonly tokens
  const gatewayMod = await import(pathToFileURL(join(REPO_ROOT, 'lib', 'remote', 'gateway.mjs')).href);
  for (const route of ['/api/skills', '/api/skills/content']) {
    assert.equal(gatewayMod.REMOTE_BLOCKED_ROUTES.has(route), true, `REMOTE_BLOCKED_ROUTES must block ${route}`);
    assert.equal(
      gatewayMod.READONLY_ALLOWED_APT_GET_PATHS.has(route),
      false,
      `READONLY_ALLOWED_APT_GET_PATHS must NOT allow ${route}`,
    );
  }
  const gwSrc = readLf(join(REPO_ROOT, 'lib', 'remote', 'gateway.mjs'));
  assert.match(gwSrc, /isRemoteBlockedRoutePath/);

  // Verify live gateway HTTP block returns 403 for both control & readonly roles
  const { createRemoteGateway } = gatewayMod;
  const fxRoot = makeTestTempDir('apt-skills-gw-');
  try {
    const authStateDir = join(fxRoot, 'state');
    mkdirSync(authStateDir, { recursive: true });
    const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
    const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const prevForbid = process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR;
    process.env.ANTIGRAVITY_GEMINI_DIR = join(fxRoot, 'gemini');
    process.env.ANTIGRAVITY_APP_DATA_DIR = join(fxRoot, 'appdata');
    process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = '1';
    mkdirSync(process.env.ANTIGRAVITY_GEMINI_DIR, { recursive: true });
    mkdirSync(process.env.ANTIGRAVITY_APP_DATA_DIR, { recursive: true });
    try {
      const gw = createRemoteGateway({
        stateDir: authStateDir,
        pluginRoot: REPO_ROOT,
        host: '127.0.0.1',
        port: 0,
        allowInsecureLoopbackHttp: true,
      });
      const addr = await gw.start();
      try {
        const pairCtrl = gw.authStore.createPairingSession({
          hostName: 'LocalHost',
          origin: addr.origin,
          apiRev: 51,
          role: 'control',
        });
        const ctrlRedeem = gw.authStore.redeemPairing({
          pairToken: pairCtrl.pairToken,
          deviceName: 'Control Device',
        });
        const pairRo = gw.authStore.createPairingSession({
          hostName: 'LocalHost',
          origin: addr.origin,
          apiRev: 51,
          role: 'readonly',
        });
        const roRedeem = gw.authStore.redeemPairing({
          pairToken: pairRo.pairToken,
          deviceName: 'Readonly Device',
        });
        for (const roleTok of [ctrlRedeem.token, roRedeem.token]) {
          for (const reqPath of ['/api/skills', '/api/skills/content?id=abc']) {
            const res = await fetch(`${addr.origin}${reqPath}`, {
              headers: { Authorization: `Bearer ${roleTok}` },
            });
            assert.equal(res.status, 403, `Expected 403 on ${reqPath}`);
          }
        }
      } finally {
        await gw.stop();
      }
    } finally {
      if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
      else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
      if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
      if (prevForbid === undefined) delete process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR;
      else process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR = prevForbid;
    }
  } finally {
    removeTestTempDir(fxRoot);
  }

  // P1-3: UNC / Windows device paths rejected, O_NOFOLLOW + fstatSync(dev/ino), strict !allowedParentReal fail-closed
  const skillsMod = await import(SKILLS_URL);
  for (const badPath of [
    '\\\\?\\C:\\repo\\SKILL.md',
    '\\\\.\\pipe\\skill',
    '\\\\server\\share\\SKILL.md',
    '//server/share/SKILL.md',
    'file://server/share/SKILL.md',
  ]) {
    assert.throws(
      () => skillsMod.validateSkillRefsInput([badPath], { fieldName: 'skillPaths' }),
      (e) => e?.statusCode === 400 && e?.code === 'invalid_skill_path',
      `Expected reject for UNC/device path ${badPath}`,
    );
  }
  const skillsSrc = readLf(join(REPO_ROOT, 'lib', 'skills.mjs'));
  assert.match(skillsSrc, /O_NOFOLLOW/);
  assert.match(skillsSrc, /fstatSync\(fd\)/);
  assert.match(skillsSrc, /st\.dev\s*!==\s*expectedLstat\.dev\s*\|\|\s*st\.ino\s*!==\s*expectedLstat\.ino/);
  assert.match(skillsSrc, /err\?\.code === 'ELOOP'/);
  assert.match(skillsSrc, /!allowExternalLinkDir && \(!allowedParentReal \|\| !isPathWithin\(rootReal, allowedParentReal\)\)/);
  assert.equal(skillsSrc.includes('ensureGitExcludeSync'), false, 'lib/skills.mjs must never write shared info/exclude');

  // P1-4: AGY dispatch runs syncRulesIntoWorktree BEFORE createConversation / sendUserCascadeMessage
  const storeSrc = readLf(join(REPO_ROOT, 'lib', 'store.mjs'));
  const agyBranchIdx = storeSrc.indexOf('const canSendInitialWithCustomAgentSpec =');
  assert.ok(agyBranchIdx > 0);
  const agySyncIdx = storeSrc.indexOf('syncRulesIntoWorktree({', agyBranchIdx);
  const agyCreateIdx = storeSrc.indexOf('createWorkerConversationWithFallback({', agyBranchIdx);
  const agySendIdx = storeSrc.indexOf('sendUserCascadeMessage(spawnedId', agyBranchIdx);
  assert.ok(agySyncIdx > agyBranchIdx && agySyncIdx < agyCreateIdx && agyCreateIdx < agySendIdx, 'AGY syncRulesIntoWorktree must run BEFORE createConversation/sendUserCascadeMessage');

  // P1-5: Scope reset hooks & frontend VM regression tests (stale preview finally + getDispatchEngine)
  const appJs = readLf(APP_JS_PATH);
  const fnResetWs = extractBalancedFn(appJs, 'resetScopeOnWorkspaceChange');
  const fnResetConv = extractBalancedFn(appJs, 'resetScopeOnConversationChange');
  assert.ok(fnResetWs.includes('resetSkillsPanelState()'), 'resetScopeOnWorkspaceChange must reset skills state');
  assert.ok(fnResetConv.includes('resetSkillsPanelState()'), 'resetScopeOnConversationChange must reset skills state');
  assert.match(appJs, /window\.sidecar\.onWorkspaceChange\(\(next\)\s*=>\s*\{[\s\S]{0,800}promptMountsSubtab === 'skills'[\s\S]{0,200}loadSkillsCatalog\(\{ force: true \}\)/);

  const fnLoadPreview = extractBalancedFn(appJs, 'loadSkillPreviewContent');
  const fnResetSkills = extractBalancedFn(appJs, 'resetSkillsPanelState');
  const fnSyncDispatch = extractBalancedFn(appJs, 'syncDispatchSkillsUi');
  const i18n = extractI18nObject(appJs);
  let resolveSlowPreview;
  const slowPreviewPromise = new Promise((r) => { resolveSlowPreview = r; });
  const dispatchBodyEl = { hidden: false, innerHTML: '' };
  const dispatchWrapEl = { hidden: false };
  const dispatchToggleEl = { setAttribute() {} };
  const dispatchSummaryEl = { textContent: '' };
  const dispatchResetEl = { hidden: false, textContent: '' };
  let renderCalls = 0;
  const vmEls = new Map([
    ['dispatch-skills-wrap', dispatchWrapEl],
    ['btn-dispatch-skills-toggle', dispatchToggleEl],
    ['lbl-dispatch-skills-summary', dispatchSummaryEl],
    ['btn-dispatch-skills-reset', dispatchResetEl],
    ['dispatch-skills-body', dispatchBodyEl],
  ]);
  const vmCtx = vm.createContext({
    document: { getElementById: (id) => vmEls.get(id) || null },
    L: () => i18n['zh-CN'],
    esc: (s) => String(s ?? ''),
    URLSearchParams,
    API_READ_TIMEOUT_MS: 5000,
    scopeEpoch: 1,
    lastSnap: { scopeKey: 'proj-a' },
    activeScopeKey: 'proj-a',
    dispatchEngineOverride: '',
    getDispatchEngine: () => 'claude',
    getDispatchThreadMode: () => 'readonly',
    supportsSkillsPanel: () => true,
    getDispatchSelectedSkillIds: () => [],
    buildScopePayload: (o) => ({ ...o }),
    fetchJsonWithTimeout: () => slowPreviewPromise,
    syncLibrarySubtabsUi: () => {},
    syncDispatchSkillsUi: () => {},
    renderSkillsPane: () => { renderCalls += 1; },
    skillsPanelList: [{ id: 'sk-1', name: 'demo', sourceLabel: '.agents/skills', summaryTokens: 5, fullTokens: 50 }],
    skillsPanelSummary: null,
    skillsPanelLoading: false,
    skillsPanelLoaded: true,
    skillsPanelScopeKey: 'proj-a',
    skillsPanelError: '',
    skillsPanelReqSeq: 1,
    skillsPanelAbortCtrl: null,
    skillsPanelSearchQuery: '',
    skillsPanelScopeFilter: 'all',
    skillsPanelRenderKey: '',
    skillsPanelExpandedIds: new Set(['sk-1']),
    skillsPanelPreviewCache: new Map(),
    skillsPanelPreviewLoading: new Set(),
    skillsPanelPreviewErrors: new Map(),
    skillsPanelPreviewSeqs: new Map(),
    skillsPanelPreviewEpoch: 0,
    dispatchSkillsExpanded: true,
    dispatchSelectedSkillIds: new Set(['sk-1']),
  });
  vm.runInContext(`${fnLoadPreview}\n${fnResetSkills}\n${fnSyncDispatch}\n`, vmCtx);

  // Check getDispatchEngine() drives Claude readonly hint even when dispatchEngineOverride === ''
  vmCtx.syncDispatchSkillsUi({ loadIfNeeded: false });
  assert.ok(dispatchBodyEl.innerHTML.includes('--setting-sources user'), 'must show Claude readonly hint when default engine is claude');

  // Start slow preview on epoch 1, reset state (switching to epoch 2) and start new loading state
  const pendingPrev = vmCtx.loadSkillPreviewContent('sk-1');
  assert.equal(vmCtx.skillsPanelPreviewLoading.has('sk-1'), true);
  vmCtx.scopeEpoch = 2;
  vmCtx.resetSkillsPanelState();
  assert.equal(vmCtx.skillsPanelList.length, 0);
  assert.equal(vmCtx.dispatchSelectedSkillIds.size, 0);
  // Simulate a NEW request in epoch 2 already loading the same skill ID
  vmCtx.skillsPanelPreviewLoading.add('sk-1');
  const rendersBeforeStaleSettle = renderCalls;
  resolveSlowPreview({ data: { ok: true, content: 'STALE_BODY', byteSize: 10 } });
  await pendingPrev;
  assert.equal(vmCtx.skillsPanelPreviewLoading.has('sk-1'), true, 'stale preview finally must NOT clear new epoch loading state');
  assert.equal(vmCtx.skillsPanelPreviewCache.has('sk-1'), false, 'stale preview must NOT pollute cache');
  assert.equal(renderCalls, rendersBeforeStaleSettle, 'stale preview finally must NOT trigger extra render');
});
