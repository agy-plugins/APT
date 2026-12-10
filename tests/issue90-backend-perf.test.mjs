import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import {
  closeStoreDb,
  openRawDatabase,
  openStoreDb,
  queryArchivedDigestRowsByScope,
  writeRegistrySnapshotToDb,
} from '../lib/db.mjs';
import {
  readProjectMemory,
  readProjectMemoryCompactSummary,
  refreshExistingProjectMemoryHygiene,
} from '../lib/memory.mjs';
import {
  buildCachedStateSnapshot,
  getStorePerfCounters,
  normalizeKey,
  resetStorePerfCaches,
  syncThreads,
} from '../lib/store.mjs';
import {
  buildCompactTaskSummary,
  buildStateTasksPayload,
  createTaskService,
} from '../lib/tasks.mjs';

const execFileAsync = promisify(execFile);
const WORKTREE_ROOT = resolve(import.meta.dirname, '..');
const DB_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'db.mjs')).href;
const MEMORY_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'memory.mjs')).href;
const STORE_URL = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'store.mjs')).href;

function makeIsoOffset(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}

function makeIsolatedEnv(t, prefix = 'pt-issue90-') {
  const root = makeTestTempDir(prefix);
  const geminiDir = join(root, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const brainDir = join(appDataDir, 'brain');
  const repoDir = join(root, 'repo');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(join(repoDir, '.agents', 'rules'), { recursive: true });

  const prevGemini = process.env.ANTIGRAVITY_GEMINI_DIR;
  const prevAppData = process.env.ANTIGRAVITY_APP_DATA_DIR;
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;

  t.after(() => {
    try {
      closeStoreDb(stateDir);
    } catch {
      // Ignore cleanup close error
    }
    if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_DIR;
    else process.env.ANTIGRAVITY_GEMINI_DIR = prevGemini;
    if (prevAppData === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
    else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData;
    removeTestTempDir(root);
  });

  return { root, geminiDir, appDataDir, stateDir, brainDir, repoDir };
}

function initTempGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  writeFileSync(join(repoDir, 'README.md'), '# Demo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function seedSqliteRegistry(stateDir, reg) {
  const db = openStoreDb(stateDir);
  try {
    writeRegistrySnapshotToDb(db, reg, { countPerf: false });
  } finally {
    closeStoreDb(stateDir);
  }
}

function buildBasicReg({
  repoDir,
  scopeKeyOverride = '',
  projectId = 'proj-90',
  idPrefix = 'thr',
  activeCount = 2,
  archivedCount = 10,
  archivedWtPaths = [],
  coordConvId = 'conv-coord-90',
}) {
  const scopeKey = scopeKeyOverride || normalizeKey(repoDir);
  const threads = {};
  const total = activeCount + archivedCount;
  for (let i = 1; i <= total; i += 1) {
    const tid = `${idPrefix}-${String(i).padStart(3, '0')}`;
    const archived = i > activeCount;
    const archIdx = i - activeCount - 1;
    const wtPath = archived && archIdx < archivedWtPaths.length ? archivedWtPaths[archIdx] : '';
    const ts = makeIsoOffset(-120_000 + i * 1000);
    threads[tid] = {
      threadId: tid,
      localId: `thr-${String(i).padStart(3, '0')}`,
      projectSeq: i,
      projectId,
      scopeKey,
      workspacePath: scopeKeyOverride ? '' : repoDir,
      workspaceKey: scopeKey,
      coordinatorId: coordConvId,
      conversationId: `conv-90-${idPrefix}-${i}`,
      title: `Thread ${tid}`,
      taskPrompt: `Prompt for ${tid}`,
      model: 'pro',
      runState: 'RUN_STATE_IDLE',
      bucket: 'idle',
      status: archived ? 'COMPLETED' : 'IDLE',
      archived,
      worktreePath: wtPath,
      git: wtPath ? { exists: true, aheadCount: 0, dirtyCount: 0, merged: false } : {},
      createdAt: ts,
      updatedAt: ts,
      ...(archived ? { archivedAt: ts, completionSummary: `Done ${tid}` } : {}),
    };
  }
  return {
    version: 1,
    activeCoordinatorId: coordConvId,
    coordinators: {
      [scopeKey]: {
        key: scopeKey,
        conversationId: coordConvId,
        projectId,
        scopeKey,
        workspacePath: scopeKeyOverride ? '' : repoDir,
        repoRoot: scopeKeyOverride ? '' : repoDir,
        projectName: 'Issue90',
        defaultBranch: 'dev',
        model: 'pro',
        registeredAt: makeIsoOffset(-300_000),
        updatedAt: makeIsoOffset(-300_000),
      },
    },
    projectSeqs: { [scopeKey]: total },
    threads,
    tasks: {},
    decisions: {},
  };
}

async function runWithSpyLoader({ geminiDir, appDataDir, scriptBody }) {
  const fsSource = [
    "import * as realFs from 'node:fs';",
    "export * from 'node:fs';",
    'export function readFileSync(p, ...rest) {',
    '  const key = String(p);',
    '  globalThis.__fsReadPaths.push(key);',
    '  if (globalThis.__fsReadFailPaths && globalThis.__fsReadFailPaths.has(key)) {',
    "    const err = new Error('EACCES: permission denied');",
    "    err.code = 'EACCES';",
    '    throw err;',
    '  }',
    '  return realFs.readFileSync(p, ...rest);',
    '}',
    'export function writeFileSync(p, ...rest) {',
    '  const key = String(p);',
    '  if (globalThis.__fsWriteFailPaths && globalThis.__fsWriteFailPaths.has(key)) {',
    "    const err = new Error('EBUSY: resource busy or locked');",
    "    err.code = 'EBUSY';",
    '    throw err;',
    '  }',
    '  return realFs.writeFileSync(p, ...rest);',
    '}',
    'export function existsSync(p) {',
    '  globalThis.__fsExistsPaths.push(String(p));',
    '  return realFs.existsSync(p);',
    '}',
    'export default realFs;',
  ].join('\n');
  const cryptoSource = [
    "import * as realCrypto from 'node:crypto';",
    "export * from 'node:crypto';",
    'export function createHash(alg, ...rest) {',
    "  if (String(alg).toLowerCase() === 'sha1') {",
    '    globalThis.__cryptoSha1Calls += 1;',
    '  }',
    '  return realCrypto.createHash(alg, ...rest);',
    '}',
    'export default realCrypto;',
  ].join('\n');
  const lsRealUrl = pathToFileURL(join(WORKTREE_ROOT, 'lib', 'ls-client.mjs')).href;
  const lsSource = [
    `import * as realLs from ${JSON.stringify(lsRealUrl)};`,
    `export * from ${JSON.stringify(lsRealUrl)};`,
    'export async function sendUserCascadeMessage(ep, convId, ...rest) {',
    '  if (globalThis.__lsInterceptSend) {',
    '    return globalThis.__lsInterceptSend(ep, convId, ...rest);',
    '  }',
    '  return realLs.sendUserCascadeMessage(ep, convId, ...rest);',
    '}',
    'export async function getConversation(ep, convId, ...rest) {',
    '  if (globalThis.__lsInterceptGetConv) {',
    '    return globalThis.__lsInterceptGetConv(ep, convId, ...rest);',
    '  }',
    '  return realLs.getConversation(ep, convId, ...rest);',
    '}',
    'export async function resolveLsEndpoint(...rest) {',
    '  if (globalThis.__lsInterceptResolveEp) {',
    '    return globalThis.__lsInterceptResolveEp(...rest);',
    '  }',
    '  return realLs.resolveLsEndpoint(...rest);',
    '}',
    'export function resolveAgentApiExe(...rest) {',
    '  if (globalThis.__lsInterceptAgentApiExe) {',
    '    return globalThis.__lsInterceptAgentApiExe(...rest);',
    '  }',
    '  return realLs.resolveAgentApiExe(...rest);',
    '}',
    'export async function listConversations(...rest) {',
    '  if (globalThis.__lsInterceptListConvs) {',
    '    return globalThis.__lsInterceptListConvs(...rest);',
    '  }',
    '  return realLs.listConversations(...rest);',
    '}',
  ].join('\n');
  const cpSource = [
    "import * as realCp from 'node:child_process';",
    "export * from 'node:child_process';",
    'export function execFile(file, args, opts, cb) {',
    '  let callback = cb;',
    '  let options = opts;',
    "  if (typeof options === 'function') { callback = options; options = undefined; }",
    '  if (globalThis.__cpInterceptExecFile && globalThis.__cpInterceptExecFile(file, args, options, callback)) {',
    '    return { pid: 99999, kill() {} };',
    '  }',
    '  return realCp.execFile(file, args, opts, cb);',
    '}',
    'export default realCp;',
  ].join('\n');
  const loaderSrc = [
    'export async function resolve(specifier, context, nextResolve) {',
    "  if (specifier === 'node:fs' && context.parentURL && /\\/(?:lib\\/(?:memory|store)\\.mjs)$/.test(context.parentURL)) {",
    "    return { shortCircuit: true, url: 'pt-spy-fs:wrap' };",
    '  }',
    "  if (specifier === 'node:crypto' && context.parentURL && /\\/lib\\/store\\.mjs$/.test(context.parentURL)) {",
    "    return { shortCircuit: true, url: 'pt-spy-crypto:wrap' };",
    '  }',
    "  if (specifier === './ls-client.mjs' && context.parentURL && /\\/lib\\/store\\.mjs$/.test(context.parentURL)) {",
    "    return { shortCircuit: true, url: 'pt-spy-ls:wrap' };",
    '  }',
    "  if (specifier === 'node:child_process' && context.parentURL && /\\/lib\\/store\\.mjs$/.test(context.parentURL)) {",
    "    return { shortCircuit: true, url: 'pt-spy-cp:wrap' };",
    '  }',
    '  return nextResolve(specifier, context);',
    '}',
    'export async function load(url, context, nextLoad) {',
    "  if (url === 'pt-spy-fs:wrap') {",
    `    return { format: 'module', shortCircuit: true, source: ${JSON.stringify(fsSource)} };`,
    '  }',
    "  if (url === 'pt-spy-crypto:wrap') {",
    `    return { format: 'module', shortCircuit: true, source: ${JSON.stringify(cryptoSource)} };`,
    '  }',
    "  if (url === 'pt-spy-ls:wrap') {",
    `    return { format: 'module', shortCircuit: true, source: ${JSON.stringify(lsSource)} };`,
    '  }',
    "  if (url === 'pt-spy-cp:wrap') {",
    `    return { format: 'module', shortCircuit: true, source: ${JSON.stringify(cpSource)} };`,
    '  }',
    '  return nextLoad(url, context);',
    '}',
  ].join('\n');
  const script = `
    import { register } from 'node:module';
    globalThis.__fsReadPaths = [];
    globalThis.__fsReadFailPaths = new Set();
    globalThis.__fsWriteFailPaths = new Set();
    globalThis.__fsExistsPaths = [];
    globalThis.__cryptoSha1Calls = 0;
    globalThis.__nowOffsetMs = 0;
    const __origNow = Date.now;
    Date.now = () => __origNow() + globalThis.__nowOffsetMs;
    register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(loaderSrc)}));
    ${scriptBody}
  `;
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env: buildTestChildEnv({
        ANTIGRAVITY_GEMINI_DIR: geminiDir,
        ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      }),
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return JSON.parse(stdout.trim());
}

test('Issue #90 P1: compact memory summary reads 0 topic files, filters invalid/symlink entries, supports workspace-less scopes, and caches hygiene', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-i90-mem-');
  initTempGitRepo(env.repoDir);
  const topicsDir = join(env.repoDir, '.agents', 'memory');
  mkdirSync(topicsDir, { recursive: true });

  // V1 legacy merge conventions so first hygiene sync upgrades it to V2
  const memPath = join(env.repoDir, '.agents', 'rules', 'project-memory.md');
  writeFileSync(
    memPath,
    [
      '# Issue 90 Repo Memory',
      '',
      '## Worktree Merge & Archive Conventions',
      '<!-- project-threads:merge-conventions -->',
      '- **Worktree Isolation**: Perform all edits, checks, and commits strictly inside the assigned worktree directory and branch (`thread/<id>-<slug>`). Never edit files directly in the main repository checkout.',
      '- **Pre-Merge Verification**: Before integrating changes into the base branch, verify `git status` is clean inside the worktree and commit only scoped changes (do not `git push` unless explicitly instructed).',
      '- **Merge / Cherry-Pick Workflow**: Integrate committed worktree changes into the target branch from the main checkout according to project preference — either `git cherry-pick <commit>` (recommended for linear history) or `git merge --no-ff <thread-branch>` (or fast-forward merge).',
      '- **Archive & Auto-Cleanup**: After changes are merged or cherry-picked into the target branch, archive the thread via `archive_thread` (or the Project Threads Archive action). Cleanup automatically recognizes both ancestor merges and `cherry-pick` equivalent commits (`git cherry`) and safely removes the clean worktree and source branch (dirty or unmerged worktrees are preserved unless forced).',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(join(topicsDir, 'alpha.md'), '# Alpha\n\nValid topic A.\n', 'utf8');
  writeFileSync(join(topicsDir, 'beta-topic.md'), '# Beta\n\nValid topic B.\n', 'utf8');
  // Invalid topic entries that must be filtered identically to listMemoryTopics
  writeFileSync(join(topicsDir, 'README.md'), '# Uppercase stem ignored\n', 'utf8');
  writeFileSync(join(topicsDir, 'bad topic.md'), '# Space ignored\n', 'utf8');
  mkdirSync(join(topicsDir, 'dir-as-md.md'), { recursive: true });

  const outsideFile = join(env.root, 'outside-secret.md');
  writeFileSync(outsideFile, '# Outside Secret\n', 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, join(topicsDir, 'escaped-link.md'), 'file');
    symlinkCreated = true;
  } catch {
    // Some Windows setups without Developer Mode disallow file symlinks
  }

  // Missing directory returns topicsCount: 0 cleanly
  const missingRepo = join(env.root, 'missing-repo');
  mkdirSync(missingRepo, { recursive: true });
  const missingSummary = readProjectMemoryCompactSummary(missingRepo, '');
  assert.equal(missingSummary.topicsCount, 0);
  assert.ok(missingSummary.path.endsWith('project-memory.md'));

  // Workspace-less project:<id> scope works identically
  const wlScopeKey = 'project:proj-wl-90';
  const wlMemDir = join(env.stateDir, 'memories');
  const wlTopicsDir = join(wlMemDir, 'project_proj-wl-90.topics');
  mkdirSync(wlTopicsDir, { recursive: true });
  writeFileSync(join(wlMemDir, 'project_proj-wl-90.md'), '# WL Index\n', 'utf8');
  writeFileSync(join(wlTopicsDir, 'wl-one.md'), '# WL One\n', 'utf8');
  const wlCompact = readProjectMemoryCompactSummary('', wlScopeKey);
  const wlFull = readProjectMemory('', wlScopeKey);
  assert.equal(wlCompact.path, wlFull.path);
  assert.equal(wlCompact.topicsCount, wlFull.topics.length);
  assert.equal(wlCompact.topicsCount, 1);

  // Seed SQLite registry for repoDir
  const reg = buildBasicReg({ repoDir: env.repoDir, activeCount: 1, archivedCount: 0 });
  seedSqliteRegistry(env.stateDir, reg);

  const probeOut = await runWithSpyLoader({
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    scriptBody: `
      import { writeFileSync, readFileSync, utimesSync } from 'node:fs';
      import { join } from 'node:path';
      const mem = await import(${JSON.stringify(MEMORY_URL)});
      const store = await import(${JSON.stringify(STORE_URL)});
      const repoDir = ${JSON.stringify(env.repoDir)};
      const memPath = ${JSON.stringify(memPath)};
      const excludePath = join(repoDir, '.git', 'info', 'exclude');

      // 1. Direct readProjectMemoryCompactSummary matches listMemoryTopics count and does ZERO readFileSync
      globalThis.__fsReadPaths = [];
      const compactRes = mem.readProjectMemoryCompactSummary(repoDir, '');
      const readsAfterCompactSummary = [...globalThis.__fsReadPaths];
      const fullRes = mem.readProjectMemory(repoDir, '');

      // 2. First syncThreads(compact=true) within <3000ms racy window upgrades v1 -> v2 & writes exclude, WITHOUT caching yet
      store.resetStorePerfCaches();
      const s1 = await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const upgradedContent = readFileSync(memPath, 'utf8');

      // 2b. Second syncThreads still within <3000ms racy window MUST NOT hit cache (still reads memPath)
      globalThis.__fsReadPaths = [];
      await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const readsInsideRacyWindow = [...globalThis.__fsReadPaths];

      // 2c. Advance wall clock beyond 3000ms racy window -> primes hygiene cache once
      globalThis.__nowOffsetMs = 5000;
      await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });

      // 3. Steady-state syncThreads(compact=true) & buildCachedStateSnapshot(compact=true) past 3000ms: ZERO .md or exclude reads!
      globalThis.__fsReadPaths = [];
      const s2 = await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const readsSteadySync = [...globalThis.__fsReadPaths];

      globalThis.__fsReadPaths = [];
      const cachedCompact = store.buildCachedStateSnapshot({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const readsCachedCompact = [...globalThis.__fsReadPaths];

      // 4. Non-compact still returns full memory content & topics
      const sFull = await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: false });
      const cachedFull = store.buildCachedStateSnapshot({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: false });

      // 5. Mutating project-memory.md back to v1 invalidates hygiene cache via stat(mtimeMs:ctimeMs:size:ino)
      const v1Text = '# Issue 90 Repo Memory\\n\\n' + mem.buildLegacyV1MergeConventionsSection() + '\\n';
      writeFileSync(memPath, v1Text, 'utf8');
      await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const reUpgradedContent = readFileSync(memPath, 'utf8');

      // 6. Mutating .git/info/exclude + simulated EBUSY failure -> excludeOk=false prevents poisoning cache!
      writeFileSync(excludePath, '# wiped\\n', 'utf8');
      globalThis.__fsWriteFailPaths.add(excludePath);
      globalThis.__nowOffsetMs += 5000; // past racy window when sync runs after retry
      const failedHygieneDirect = mem.refreshExistingProjectMemoryHygiene(repoDir, '');
      await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const excludeStillBroken = readFileSync(excludePath, 'utf8');
      // Clear fault and age clock without touching exclude file -> since failure wasn't cached, next sync heals exclude!
      globalThis.__fsWriteFailPaths.delete(excludePath);
      globalThis.__nowOffsetMs += 5000;
      await store.syncThreads({ workspacePath: repoDir, coordinatorId: 'conv-coord-90', compact: true });
      const restoredExclude = readFileSync(excludePath, 'utf8');

      // 6b. listMemoryTopics skips an unreadable single topic file rather than throwing
      const alphaPath = join(repoDir, '.agents', 'memory', 'alpha.md');
      globalThis.__fsReadFailPaths.add(alphaPath);
      const tolerantTopics = mem.listMemoryTopics(repoDir, '');
      globalThis.__fsReadFailPaths.delete(alphaPath);

      // 7. Direct refreshExistingProjectMemoryHygiene remains uncached (always reads memPath)
      globalThis.__fsReadPaths = [];
      mem.refreshExistingProjectMemoryHygiene(repoDir, '');
      const directHygieneReads1 = [...globalThis.__fsReadPaths];
      globalThis.__fsReadPaths = [];
      mem.refreshExistingProjectMemoryHygiene(repoDir, '');
      const directHygieneReads2 = [...globalThis.__fsReadPaths];

      console.log(JSON.stringify({
        compactRes,
        fullTopicsLen: fullRes.topics.length,
        readsAfterCompactSummary,
        readsInsideRacyWindow,
        s1Mem: s1.memory,
        s2Mem: s2.memory,
        readsSteadySync,
        cachedCompactMem: cachedCompact.memory,
        readsCachedCompact,
        sFullHasContent: Boolean(sFull.memory?.content),
        cachedFullHasContent: Boolean(cachedFull.memory?.content),
        reUpgradedOk: reUpgradedContent.includes('pt:managed:merge-hygiene:v2'),
        failedHygieneExcludeOk: failedHygieneDirect.excludeOk,
        excludeBrokenBeforeHeal: !excludeStillBroken.includes('.agents/memory/'),
        restoredExcludeOk: restoredExclude.includes('.agents/memory/'),
        tolerantTopicIds: tolerantTopics.map((x) => x.id),
        directHygieneReads1,
        directHygieneReads2,
      }));
    `,
  });

  assert.equal(probeOut.compactRes.topicsCount, 2, `symlinkCreated=${symlinkCreated}`);
  assert.equal(probeOut.fullTopicsLen, 2);
  assert.equal(
    probeOut.readsAfterCompactSummary.some((p) => p.endsWith('.md')),
    false,
    `readProjectMemoryCompactSummary must not read any .md file: ${probeOut.readsAfterCompactSummary}`,
  );
  assert.equal(
    probeOut.readsInsideRacyWindow.includes(memPath),
    true,
    'Racy <3000ms window must NOT write memPath into hygiene cache prematurely',
  );
  assert.deepEqual(probeOut.s2Mem, { path: memPath, topicsCount: 2 });
  assert.deepEqual(probeOut.cachedCompactMem, { path: memPath, topicsCount: 2 });
  assert.equal(
    probeOut.readsSteadySync.some((p) => p.endsWith('project-memory.md') || p.includes('.agents')),
    false,
    `steady-state compact syncThreads must read 0 memory files: ${probeOut.readsSteadySync}`,
  );
  assert.equal(
    probeOut.readsCachedCompact.some((p) => p.endsWith('project-memory.md') || p.includes('.agents')),
    false,
    `buildCachedStateSnapshot(compact=true) must read 0 memory files: ${probeOut.readsCachedCompact}`,
  );
  assert.equal(probeOut.sFullHasContent, true);
  assert.equal(probeOut.cachedFullHasContent, true);
  assert.equal(probeOut.reUpgradedOk, true);
  assert.equal(probeOut.failedHygieneExcludeOk, false);
  assert.equal(probeOut.excludeBrokenBeforeHeal, true);
  assert.equal(probeOut.restoredExcludeOk, true);
  assert.deepEqual(probeOut.tolerantTopicIds, ['beta-topic']);
  assert.equal(probeOut.directHygieneReads1.includes(memPath), true);
  assert.equal(probeOut.directHygieneReads2.includes(memPath), true);

  // Verify direct import smoke check (keeps static import used cleanly)
  assert.equal(refreshExistingProjectMemoryHygiene(missingRepo, '').upgraded, false);
});

test('Issue #90 P2: archivedDigestCache bitmask O(1)/O(K) hit, BigInt >30 worktrees invalidation, archivedOnly dedup, and conversation_id engine parity', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-i90-arch-');
  const repoA = join(env.root, 'repo-k0');
  const repoB = join(env.root, 'repo-k35');
  mkdirSync(join(repoA, '.agents', 'rules'), { recursive: true });
  mkdirSync(join(repoB, '.agents', 'rules'), { recursive: true });

  // Scope B: 35 archived worktree directories (K=35 > 30 tests BigInt bitmask) + 125 without worktrees
  const wtPaths = [];
  for (let i = 0; i < 35; i += 1) {
    const wt = join(env.root, `wt-b-${i}`);
    mkdirSync(wt, { recursive: true });
    wtPaths.push(wt);
  }
  const regA = buildBasicReg({
    repoDir: repoA,
    projectId: 'proj-a',
    idPrefix: 'thr-a',
    activeCount: 1,
    archivedCount: 80,
  });
  const regB = buildBasicReg({
    repoDir: repoB,
    projectId: 'proj-b',
    idPrefix: 'thr-b',
    activeCount: 1,
    archivedCount: 160,
    archivedWtPaths: wtPaths,
    coordConvId: 'conv-coord-90-b',
  });

  // Also inject legacy empty-engine codex/claude archived rows into regA
  const legacyTs = makeIsoOffset(-90_000);
  regA.threads['thr-legacy-codex'] = {
    threadId: 'thr-legacy-codex',
    localId: 'thr-082',
    projectSeq: 82,
    projectId: 'proj-a',
    workspacePath: repoA,
    workspaceKey: normalizeKey(repoA),
    coordinatorId: 'conv-coord-90',
    conversationId: 'codex:11111111-1111-4111-8111-111111111111',
    engine: '',
    title: 'Legacy Codex empty engine col',
    status: 'COMPLETED',
    archived: true,
    archivedAt: legacyTs,
    createdAt: legacyTs,
    updatedAt: legacyTs,
  };
  regA.threads['thr-legacy-claude'] = {
    threadId: 'thr-legacy-claude',
    localId: 'thr-083',
    projectSeq: 83,
    projectId: 'proj-a',
    workspacePath: repoA,
    workspaceKey: normalizeKey(repoA),
    coordinatorId: 'conv-coord-90',
    conversationId: 'claude:22222222-2222-4222-8222-222222222222',
    engine: '',
    title: 'Legacy Claude empty engine col',
    status: 'COMPLETED',
    archived: true,
    archivedAt: legacyTs,
    createdAt: legacyTs,
    updatedAt: legacyTs,
  };

  const mergedReg = {
    version: 1,
    coordinators: { ...regA.coordinators, ...regB.coordinators },
    projectSeqs: { ...regA.projectSeqs, ...regB.projectSeqs },
    threads: { ...regA.threads, ...regB.threads },
    tasks: {},
    decisions: {},
  };
  seedSqliteRegistry(env.stateDir, mergedReg);

  // Force SQLite engine column to empty string '' for legacy rows to test queryArchivedDigestRowsByScope
  const rawDb = openRawDatabase(join(env.stateDir, 'apt.db'));
  try {
    rawDb
      .prepare("UPDATE threads SET engine = '' WHERE thread_id IN ('thr-legacy-codex', 'thr-legacy-claude')")
      .run();
    const digestRows = queryArchivedDigestRowsByScope(rawDb, normalizeKey(repoA));
    const codexRow = digestRows.find((r) => r.thread_id === 'thr-legacy-codex');
    const claudeRow = digestRows.find((r) => r.thread_id === 'thr-legacy-claude');
    assert.equal(codexRow?.conversation_id, 'codex:11111111-1111-4111-8111-111111111111');
    assert.equal(claudeRow?.conversation_id, 'claude:22222222-2222-4222-8222-222222222222');
  } finally {
    rawDb.close();
  }

  const out = await runWithSpyLoader({
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    scriptBody: `
      import { rmSync } from 'node:fs';
      const store = await import(${JSON.stringify(STORE_URL)});
      const repoA = ${JSON.stringify(repoA)};
      const repoB = ${JSON.stringify(repoB)};
      const wt33 = ${JSON.stringify(wtPaths[33])};

      store.resetStorePerfCaches();

      // Scope A (K=0): warm up then verify O(1) hit (0 archived wt existsSync, 0 sha1)
      const a1 = await store.syncThreads({ workspacePath: repoA, coordinatorId: 'conv-coord-90', compact: true });
      const aArchOnly = await store.syncThreads({ workspacePath: repoA, coordinatorId: 'conv-coord-90', archivedOnly: true, compact: true });
      const aArchInternal = await store.syncThreads({ workspacePath: repoA, coordinatorId: 'conv-coord-90', archivedOnly: true, includeInternal: true, compact: true });

      const cBeforeA = store.getStorePerfCounters();
      globalThis.__fsExistsPaths = [];
      globalThis.__cryptoSha1Calls = 0;
      const a2 = await store.syncThreads({ workspacePath: repoA, coordinatorId: 'conv-coord-90', compact: true });
      const cAfterA = store.getStorePerfCounters();
      const sha1OnWarmA = globalThis.__cryptoSha1Calls;

      // Scope B (K=35, N=160): warm up then verify ONLY K=35 wt existsSync and 0 sha1 on warm poll
      const b1 = await store.syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-90-b', compact: true });
      const cBeforeB = store.getStorePerfCounters();
      globalThis.__fsExistsPaths = [];
      globalThis.__cryptoSha1Calls = 0;
      const b2 = await store.syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-90-b', compact: true });
      const cAfterB = store.getStorePerfCounters();
      const existsPathsOnWarmB = globalThis.__fsExistsPaths.filter((p) => p.includes('wt-b-'));
      const sha1OnWarmB = globalThis.__cryptoSha1Calls;

      // Delete wt-b-33 (bit index 33 > 30): must instantly invalidate bitmask and recompute matching archivedOnly
      rmSync(wt33, { recursive: true, force: true });
      const b3 = await store.syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-90-b', compact: true });
      const cAfterDeleteB = store.getStorePerfCounters();
      const b3Arch = await store.syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-90-b', archivedOnly: true, compact: true });

      // Subsequent poll after deletion hits updated mask with 0 recomputes
      const cBeforeB4 = store.getStorePerfCounters();
      globalThis.__cryptoSha1Calls = 0;
      const b4 = await store.syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-90-b', compact: true });
      const cAfterB4 = store.getStorePerfCounters();
      const sha1OnB4 = globalThis.__cryptoSha1Calls;

      // Verify archivedOnly single-pass skips redundant computeArchivedDigest when !rawTaskFilter && !includeInternal
      globalThis.__cryptoSha1Calls = 0;
      const b4ArchOnly = await store.syncThreads({ workspacePath: repoB, coordinatorId: 'conv-coord-90-b', archivedOnly: true, compact: true });
      const sha1OnArchOnlyWarm = globalThis.__cryptoSha1Calls;

      console.log(JSON.stringify({
        a1Digest: a1.archivedDigest,
        aArchOnlyDigest: aArchOnly.archivedDigest,
        aArchInternalDigest: aArchInternal.archivedDigest,
        a2Digest: a2.archivedDigest,
        aHitsDelta: cAfterA.archivedDigestCacheHits - cBeforeA.archivedDigestCacheHits,
        aRecomputesDelta: cAfterA.archivedDigestRecomputes - cBeforeA.archivedDigestRecomputes,
        sha1OnWarmA,
        b1Digest: b1.archivedDigest,
        b2Digest: b2.archivedDigest,
        bHitsDelta: cAfterB.archivedDigestCacheHits - cBeforeB.archivedDigestCacheHits,
        bRecomputesDelta: cAfterB.archivedDigestRecomputes - cBeforeB.archivedDigestRecomputes,
        existsCountOnWarmB: existsPathsOnWarmB.length,
        sha1OnWarmB,
        b3Digest: b3.archivedDigest,
        b3ArchDigest: b3Arch.archivedDigest,
        bDeleteRecomputesDelta: cAfterDeleteB.archivedDigestRecomputes - cAfterB.archivedDigestRecomputes,
        b4Digest: b4.archivedDigest,
        b4HitsDelta: cAfterB4.archivedDigestCacheHits - cBeforeB4.archivedDigestCacheHits,
        sha1OnB4,
        b4ArchOnlyDigest: b4ArchOnly.archivedDigest,
        sha1OnArchOnlyWarm,
      }));
    `,
  });

  // conversation_id engine parity: getScopeArchivedSummaryFromDb == computeArchivedDigest
  assert.equal(out.a1Digest, out.aArchInternalDigest);
  assert.equal(out.aArchOnlyDigest, out.a1Digest);
  assert.equal(out.a2Digest, out.a1Digest);
  assert.equal(out.aHitsDelta, 1);
  assert.equal(out.aRecomputesDelta, 0);
  assert.equal(out.sha1OnWarmA, 0);

  // K=35 bitmask hit checks ONLY 35 worktrees and performs 0 SHA-1
  assert.equal(out.b2Digest, out.b1Digest);
  assert.equal(out.bHitsDelta, 1);
  assert.equal(out.bRecomputesDelta, 0);
  assert.equal(out.existsCountOnWarmB, 35);
  assert.equal(out.sha1OnWarmB, 0);

  // External deletion at index 33 invalidates bitmask immediately & stays consistent with archivedOnly
  assert.notEqual(out.b3Digest, out.b2Digest);
  assert.equal(out.b3Digest, out.b3ArchDigest);
  assert.equal(out.bDeleteRecomputesDelta, 1);

  // Subsequent warm hit & archivedOnly zero redundant hash
  assert.equal(out.b4Digest, out.b3Digest);
  assert.equal(out.b4HitsDelta, 1);
  assert.equal(out.sha1OnB4, 0);
  assert.equal(out.b4ArchOnlyDigest, out.b3Digest);
  assert.equal(out.sha1OnArchOnlyWarm, 0);
});

test('Issue #90 P3: syncThreads(skipSnapshotBuild=true) skips snapshot queries, runs pendingAutoSyncIds callbacks, and matches completionSyncTimer contract', async (t) => {
  const env = makeIsolatedEnv(t, 'pt-i90-skip-');
  writeFileSync(join(env.repoDir, '.agents', 'rules', 'project-memory.md'), '# Skip Snapshot Test\n', 'utf8');
  const mainMjsSrc = readFileSync(join(WORKTREE_ROOT, 'sidecars', 'threads', 'main.mjs'), 'utf8');
  assert.match(
    mainMjsSrc,
    /completionSyncTimer\s*=\s*setInterval\([\s\S]*?syncThreads\(\{[\s\S]*?allWorkspaces:\s*true,[\s\S]*?backgroundSideEffects:\s*true,[\s\S]*?skipGitInspect:\s*true,[\s\S]*?compact:\s*true,[\s\S]*?skipSnapshotBuild:\s*true,[\s\S]*?\}\)/,
    'sidecars/threads/main.mjs completionSyncTimer must call syncThreads with compact: true and skipSnapshotBuild: true',
  );

  const codexRunDir = join(env.stateDir, 'codex-runs', 'thr-codex-auto-sync');
  mkdirSync(codexRunDir, { recursive: true });
  const codexEventsPath = join(codexRunDir, 'events.jsonl');
  writeFileSync(
    codexEventsPath,
    [
      JSON.stringify({ type: 'thread.started', thread_id: 'codex-sess-90-skip' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Codex background result\n\n### Thread Summary\nFinished cleanly.' },
      }),
      JSON.stringify({ type: 'turn.completed' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const reg = buildBasicReg({ repoDir: env.repoDir, activeCount: 2, archivedCount: 5 });
  const keyA = normalizeKey(env.repoDir);
  reg.threads['thr-codex-auto-sync'] = {
    threadId: 'thr-codex-auto-sync',
    localId: 'thr-003',
    projectSeq: 3,
    projectId: 'proj-90',
    scopeKey: keyA,
    workspacePath: env.repoDir,
    workspaceKey: keyA,
    coordinatorId: 'conv-coord-90',
    engine: 'codex',
    conversationId: 'codex:codex-sess-90-skip',
    title: 'Codex Auto Sync Under skipSnapshotBuild',
    taskPrompt: 'Run codex check',
    model: 'gpt-5-codex',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    status: 'IDLE',
    archived: false,
    lastSyncedStepIndex: -1,
    codex: {
      sessionId: 'codex-sess-90-skip',
      eventsFile: codexEventsPath,
      exitedAt: makeIsoOffset(-1500),
      exitCode: 0,
    },
    createdAt: makeIsoOffset(-2000),
    updatedAt: makeIsoOffset(-1500),
  };
  reg.projectSeqs[keyA] = 10;
  reg.tasks = {
    'tsk-skip-001': {
      taskKey: 'tsk-skip-001',
      id: 'tsk-001',
      localId: 'tsk-001',
      projectSeq: 1,
      workspaceKey: keyA,
      projectId: 'proj-90',
      coordinatorId: 'conv-coord-90',
      title: 'Skip Snapshot Task',
      status: 'active',
      threadIds: ['thr-001'],
      threadLinks: { 'thr-001': { state: 'linked', updatedAt: makeIsoOffset(-60_000) } },
      createdAt: makeIsoOffset(-60_000),
      updatedAt: makeIsoOffset(-60_000),
      statusUpdatedAt: makeIsoOffset(-60_000),
    },
  };
  seedSqliteRegistry(env.stateDir, reg);

  const probeOut = await runWithSpyLoader({
    geminiDir: env.geminiDir,
    appDataDir: env.appDataDir,
    scriptBody: `
      const store = await import(${JSON.stringify(STORE_URL)});
      const dbMod = await import(${JSON.stringify(DB_URL)});
      const repoDir = ${JSON.stringify(env.repoDir)};

      const sentCoords = [];
      globalThis.__lsInterceptResolveEp = () => ({
        host: '127.0.0.1',
        port: 19999,
        address: '127.0.0.1:19999',
        csrfToken: 'test-csrf',
        useTls: false,
      });
      globalThis.__lsInterceptAgentApiExe = () => '__FAKE_AGENT_API__';
      globalThis.__lsInterceptListConvs = async () => ({ conversations: [] });
      globalThis.__cpInterceptExecFile = (file, args, _opts, cb) => {
        if (file !== '__FAKE_AGENT_API__') return false;
        const convArg = Array.isArray(args) ? args.find((a) => String(a).startsWith('conv-')) : '';
        if (convArg) sentCoords.push(convArg);
        if (typeof cb === 'function') process.nextTick(() => cb(null, '', ''));
        return true;
      };

      // Seed an expired sync claim so pruneSyncClaims executes during background skipSnapshotBuild sync
      const db = dbMod.openStoreDb();
      dbMod.claimInFlightLockInDb(db, {
        lockKind: 'sync_claim',
        lockKey: 'thr-999:step:1',
        ownerPid: process.pid,
        claimToken: 'tok-expired-90',
        state: 'active',
        meta: { threadId: 'thr-999', stepIndex: 1 },
        nowMs: Date.now() - 10 * 24 * 60 * 60 * 1000,
        ttlMs: 30_000,
      });

      store.resetStorePerfCaches();
      globalThis.__fsReadPaths = [];
      const light = await store.syncThreads({
        allWorkspaces: true,
        backgroundSideEffects: true,
        skipGitInspect: true,
        compact: true,
        skipSnapshotBuild: true,
      });
      const lightPerf = store.getStorePerfCounters();
      const lightMdReads = globalThis.__fsReadPaths.filter((p) => p.endsWith('.md'));
      const remainingOrphanClaims = dbMod.queryCompletionSyncLocksByThread(dbMod.openStoreDb(), 'thr-999').length;

      // Wait briefly for detached backgroundSideEffects runSideEffects() -> syncCompletionToCoordinator to settle
      for (let i = 0; i < 40; i += 1) {
        const curThread = dbMod.queryThreadById(dbMod.openStoreDb(), 'thr-codex-auto-sync');
        if (sentCoords.length > 0 && curThread?.lastSyncedStepIndex === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const syncedThreadRow = dbMod.queryThreadById(dbMod.openStoreDb(), 'thr-codex-auto-sync');

      // Concurrent anti-coalesce check: skipSnapshotBuild=true and skipSnapshotBuild=false have distinct syncSig
      const [pLight, pFull] = await Promise.all([
        store.syncThreads({
          workspacePath: repoDir,
          coordinatorId: 'conv-coord-90',
          compact: true,
          skipSnapshotBuild: true,
        }),
        store.syncThreads({
          workspacePath: repoDir,
          coordinatorId: 'conv-coord-90',
          compact: true,
          skipSnapshotBuild: false,
        }),
      ]);

      console.log(JSON.stringify({
        light,
        lightPerf,
        lightMdReads,
        remainingOrphanClaims,
        sentCoords,
        syncedStepIndex: syncedThreadRow?.lastSyncedStepIndex ?? -99,
        pLightSkipped: Boolean(pLight.skipSnapshotBuild),
        pFullSkipped: Boolean(pFull.skipSnapshotBuild),
        pFullThreadCount: Array.isArray(pFull.threads) ? pFull.threads.length : -1,
        pFullTaskCount: Array.isArray(pFull.tasks) ? pFull.tasks.length : -1,
        pFullArchivedCount: pFull.archivedCount,
      }));
    `,
  });

  assert.equal(probeOut.light.skipSnapshotBuild, true);
  assert.equal(probeOut.light.threads.length, 0);
  assert.equal(probeOut.light.tasks.length, 0);
  assert.equal(probeOut.light.decisions.length, 0);
  assert.equal(probeOut.lightPerf.archivedDigestCacheHits, 0);
  assert.equal(probeOut.lightPerf.archivedDigestRecomputes, 0);
  assert.equal(probeOut.lightPerf.dbFullSnapshotReads, 0);
  assert.equal(probeOut.lightMdReads.length, 0);
  assert.equal(probeOut.remainingOrphanClaims, 0, 'skipSnapshotBuild=true still prunes stale sync claims');
  assert.ok(probeOut.sentCoords.includes('conv-coord-90'), 'skipSnapshotBuild=true must still execute pendingAutoSyncIds callbacks');
  assert.ok(Number.isInteger(probeOut.syncedStepIndex) && probeOut.syncedStepIndex >= 0);

  // syncSig keeps skipSnapshotBuild=true isolated from real frontend skipSnapshotBuild=false
  assert.equal(probeOut.pLightSkipped, true);
  assert.equal(probeOut.pFullSkipped, false);
  assert.equal(probeOut.pFullThreadCount, 3);
  assert.equal(probeOut.pFullTaskCount, 1);
  assert.equal(probeOut.pFullArchivedCount, 5);
});

test('Issue #90 P4: O(T + M) task-linked thread pre-index & shared scopeSeqCache single-pass traversal with 100% parity', () => {
  const repoPath = resolve(WORKTREE_ROOT, 'fake-repo-i90-tasks');
  const otherRepoPath = resolve(WORKTREE_ROOT, 'fake-other-repo-i90');
  const scopeKey = normalizeKey(repoPath);
  const T = 40;
  const M = 200;
  const baseTs = Date.now() - 500_000;
  const rawThreads = {};
  const overlayList = [];
  const tasks = {};

  for (let t = 1; t <= T; t += 1) {
    const tkKey = `tsk-scale-${String(t).padStart(3, '0')}`;
    const ts = new Date(baseTs + t * 1000).toISOString();
    tasks[tkKey] = {
      taskKey: tkKey,
      id: `tsk-${String(t).padStart(3, '0')}`,
      localId: `tsk-${String(t).padStart(3, '0')}`,
      projectSeq: t,
      workspaceKey: scopeKey,
      projectId: 'proj-tasks-90',
      coordinatorId: 'conv-coord-tasks',
      title: `Task ${t}`,
      status: t % 7 === 0 ? 'archived' : t % 5 === 0 ? 'blocked' : 'active',
      threadIds: [],
      threadLinks: {},
      createdAt: ts,
      updatedAt: ts,
      statusUpdatedAt: ts,
    };
  }

  for (let m = 1; m <= M; m += 1) {
    const tid = `thr-${String(m).padStart(3, '0')}`;
    const taskNum = ((m - 1) % T) + 1;
    const tkKey = `tsk-scale-${String(taskNum).padStart(3, '0')}`;
    const ts = new Date(baseTs + m * 500).toISOString();
    const isInternal = m % 41 === 0;
    const isUnlinkedByThread = m % 29 === 0;
    const isUnlinkedByTask = m % 31 === 0;
    const isLegacyIdOnly = m % 17 === 0 && !isUnlinkedByThread;
    const isForeignScope = m % 37 === 0;

    const th = {
      threadId: tid,
      localId: '',
      projectSeq: 0, // Omit projectSeq to exercise shared scopeSeqCache
      workspaceKey: isForeignScope ? normalizeKey(otherRepoPath) : scopeKey,
      projectId: 'proj-tasks-90',
      coordinatorId: 'conv-coord-tasks',
      title: `Thread ${tid}`,
      runState: m % 3 === 0 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
      bucket: m % 3 === 0 ? 'working' : 'idle',
      archived: m % 4 === 0,
      purpose: isInternal ? 'task_dossier_refresh' : '',
      taskId: isLegacyIdOnly || isUnlinkedByThread ? '' : tkKey,
      taskLinkUpdatedAt: isUnlinkedByThread ? ts : '',
      createdAt: ts,
      updatedAt: ts,
    };
    rawThreads[tid] = th;
    if (isLegacyIdOnly || isUnlinkedByTask) {
      tasks[tkKey].threadIds.push(tid);
    }
    if (isUnlinkedByTask) {
      tasks[tkKey].threadLinks[tid] = { state: 'unlinked', updatedAt: ts };
    }
    if (m % 19 === 0) {
      // Overlay reassigns thread to next task
      const nextTkKey = `tsk-scale-${String((taskNum % T) + 1).padStart(3, '0')}`;
      overlayList.push({ ...th, taskId: nextTkKey, title: `Overlay ${tid}` });
    }
  }

  // Explicit edge cases for #90 R1 P1:
  // (a) Overlay unlinks thread by clearing taskId WITHOUT taskLinkUpdatedAt -> must NOT remain in old task bucket
  const unlinkedNoTsBase = {
    threadId: 'thr-overlay-unlink-no-ts',
    localId: 'thr-901',
    projectSeq: 901,
    workspaceKey: scopeKey,
    projectId: 'proj-tasks-90',
    coordinatorId: 'conv-coord-tasks',
    title: 'Unlinked Without Timestamp',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    taskId: 'tsk-scale-002',
    taskLinkUpdatedAt: '',
    createdAt: new Date(baseTs + 901_000).toISOString(),
    updatedAt: new Date(baseTs + 901_000).toISOString(),
  };
  rawThreads[unlinkedNoTsBase.threadId] = unlinkedNoTsBase;
  overlayList.push({ ...unlinkedNoTsBase, taskId: '', taskLinkUpdatedAt: '' });

  // (b) Overlay-only thread absent from reg.threads
  overlayList.push({
    threadId: 'thr-overlay-only-new',
    localId: 'thr-902',
    projectSeq: 902,
    workspaceKey: scopeKey,
    projectId: 'proj-tasks-90',
    coordinatorId: 'conv-coord-tasks',
    title: 'Overlay Only Thread',
    runState: 'RUN_STATE_IDLE',
    bucket: 'idle',
    archived: false,
    taskId: 'tsk-scale-003',
    taskLinkUpdatedAt: '',
    createdAt: new Date(baseTs + 902_000).toISOString(),
    updatedAt: new Date(baseTs + 902_000).toISOString(),
  });

  // Proxy reg.threads so every Object.values() property read on threads counts accesses
  let threadPropGets = 0;
  const countedThreads = new Proxy(rawThreads, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop.startsWith('thr-')) {
        threadPropGets += 1;
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const reg = {
    coordinators: { [scopeKey]: { conversationId: 'conv-coord-tasks', workspaceKey: scopeKey } },
    threads: countedThreads,
    tasks,
  };

  let seqCacheMapsSeen = new Set();
  let decorateCalls = 0;
  const mockDecorate = (th, _reg, seqCache = null) => {
    decorateCalls += 1;
    if (seqCache) seqCacheMapsSeen.add(seqCache);
    return { ...th, localId: th.localId || th.threadId };
  };

  // 1. buildStateTasksPayload must traverse reg.threads in O(M), not O(T * M)
  threadPropGets = 0;
  const payload = buildStateTasksPayload(reg, scopeKey, overlayList, { decorateThread: mockDecorate });
  assert.ok(
    threadPropGets < M * 3,
    `Expected O(T + M) thread reads (< ${M * 3}), got ${threadPropGets} for T=${T}, M=${M}`,
  );
  assert.equal(seqCacheMapsSeen.size, 1, 'buildStateTasksPayload must share a single scopeSeqCache Map');
  assert.ok(decorateCalls > 0);

  // 2. Compare each active task summary field-for-field against unindexed direct buildCompactTaskSummary
  const overlayById = new Map(overlayList.map((x) => [x.threadId, x]));
  for (const summary of payload.tasks) {
    const ref = buildCompactTaskSummary(tasks[summary.taskKey], { ...reg, threads: rawThreads }, {
      threadOverlayById: overlayById,
      decorateThread: mockDecorate,
    });
    assert.deepEqual(summary, ref, `Field-by-field parity failed for ${summary.taskKey}`);
  }
  const tsk2Summary = payload.tasks.find((x) => x.taskKey === 'tsk-scale-002');
  const tsk3Summary = payload.tasks.find((x) => x.taskKey === 'tsk-scale-003');
  assert.equal(
    tsk2Summary.threadIds.includes('thr-overlay-unlink-no-ts'),
    false,
    'Overlay-unlinked thread without taskLinkUpdatedAt must NOT remain in old task bucket',
  );
  assert.equal(
    tsk3Summary.threadIds.includes('thr-overlay-only-new'),
    true,
    'Overlay-only thread must be indexed into its target task',
  );

  // 2b. Negative check: when threadsOverride is non-empty, stale external opts.threadsByTaskKey MUST be ignored
  const staleExternalMap = new Map([
    ['tsk-scale-002', [unlinkedNoTsBase]],
    ['tsk-scale-003', []],
  ]);
  const payloadWithStaleIndex = buildStateTasksPayload(reg, scopeKey, overlayList, {
    threadsByTaskKey: staleExternalMap,
    decorateThread: mockDecorate,
  });
  assert.deepEqual(
    payloadWithStaleIndex.tasks,
    payload.tasks,
    'buildStateTasksPayload must rebuild index and ignore external threadsByTaskKey when threadsOverride is present',
  );

  // 3. buildScopedTaskListResult via createTaskService also runs O(T + M) & matches single-task formatting
  let svcDecorateCalls = 0;
  const svcSeqCaches = new Set();
  const taskSvc = createTaskService({
    loadRegistry: () => reg,
    mutateRegistry: () => {
      throw new Error('unexpected mutate');
    },
    resolveProjectScope: async () => ({ scopeKey, projectId: 'proj-tasks-90', baseDir: repoPath }),
    resolveScopedThreadTarget: async () => null,
    assertNotRetiredCoordinator: () => {},
    decorateThreadRecord: (th, _reg, seqCache = null) => {
      svcDecorateCalls += 1;
      if (seqCache) svcSeqCaches.add(seqCache);
      return { ...th, localId: th.localId || th.threadId };
    },
    toCompactThreadRecord: (th) => th,
    getThreadDisplayId: (th) => th.localId || th.threadId,
    hasPendingCleanupWorktree: () => false,
    parseAndValidateRawScopeInputs: (p = {}) => ({
      rawWsPath: String(p.workspacePath || '').trim(),
      rawWsKey: String(p.workspaceKey || '').trim(),
      rawCoordId: String(p.coordinatorId || '').trim(),
      rawConvId: String(p.conversationId || '').trim(),
      rawProjId: String(p.projectId || '').trim(),
    }),
    finalizeAuthorizedCoordinatorScope: () => {},
    assertValidConversationIdFormat: () => {},
    lookupCoordinatorForScope: () => reg.coordinators[scopeKey],
    inferScopeKeyFromRegistry: () => scopeKey,
    archiveThread: async () => ({ ok: true }),
    inspectThreadRunningState: async () => ({ isRunning: false }),
    useSqliteDirect: false,
  });

  threadPropGets = 0;
  return taskSvc.listTasksForScope({
    workspacePath: repoPath,
    includeArchived: true,
    includeThreads: true,
  }).then((listRes) => {
    assert.equal(listRes.ok, true);
    assert.equal(listRes.total, T);
    assert.ok(
      threadPropGets < M * 4,
      `buildScopedTaskListResult expected O(T + M) reads (< ${M * 4}), got ${threadPropGets}`,
    );
    assert.equal(svcSeqCaches.size, 1, 'buildScopedTaskListResult must share a single scopeSeqCache Map');
    assert.ok(svcDecorateCalls > 0);
    // Parity on single task lookup
    return taskSvc
      .listTasksForScope({
        workspacePath: repoPath,
        taskId: 'tsk-001',
        includeThreads: true,
      })
      .then((singleRes) => {
        const fromList = listRes.tasks.find((x) => x.taskKey === 'tsk-scale-001');
        assert.deepEqual(fromList, singleRes.task);
        const payloadNoOverlay = buildStateTasksPayload(reg, scopeKey, null, {
          decorateThread: mockDecorate,
        });
        assert.equal(listRes.tasksDigest, payloadNoOverlay.tasksDigest);
      });
  });
});
