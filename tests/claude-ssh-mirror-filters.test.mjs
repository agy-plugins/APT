import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb } from '../lib/db.mjs';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { appendClaudeHostEvent, resetClaudeEventsCache } from '../lib/engines/claude-events.mjs';
import {
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_MIRROR_LIMITS,
  normalizeClaudeSshConfig,
  resetClaudeSshProbeCache,
  validateClaudeSshConfigPatch,
} from '../lib/engines/claude-ssh.mjs';
import {
  compileMirrorGlobPattern,
  compileMirrorIgnoreMatcher,
  loadAptMirrorIgnoreRules,
  previewRemoteMirrorSync,
  resetClaudeSshMirrorBlobCache,
  sanitizeRemoteMirrorSnapshotName,
  syncRemoteMirror,
} from '../lib/engines/claude-ssh-mirror.mjs';
import {
  redactSecretsInHistoricalText,
  scanTextForHardcodedSecrets,
} from '../lib/engines/claude-ssh-packer.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  dispatchThread,
  getEffectiveSettings,
  loadRegistry,
  loadSettings,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars/threads/main.mjs');

function buildDynToken() {
  return ['ghp', ['A1b2C3d4', 'E5f6G7h8', 'I9j0K1l2', 'M3n4'].join('')].join('_');
}

function buildDynAssignSecret() {
  const eq = '=';
  const val = ['Kx9mPq2w', 'Rz8vTn4b', 'Yc6jLh0d', 'Fs7gAe1X'].join('');
  return { line: `const apiKey ${eq} "${val}";`, val };
}

function unwrapExecShC(wrappedCmd) {
  if (typeof wrappedCmd === 'string' && wrappedCmd.startsWith("exec /bin/sh -c '") && wrappedCmd.endsWith("'")) {
    return wrappedCmd.slice("exec /bin/sh -c '".length, -1).replace(/'\\''/g, "'");
  }
  return String(wrappedCmd || '');
}

function makeEnv(t, prefix = 'pt-mirror-filters-') {
  const tempRoot = makeTestTempDir(prefix);
  const geminiDir = join(tempRoot, '.gemini');
  const appDataDir = join(geminiDir, 'antigravity');
  const stateDir = join(appDataDir, 'apt');
  const homeDir = join(tempRoot, 'home');
  const claudeDir = join(homeDir, '.claude');
  const tmpDir = join(tempRoot, 'tmp');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const envKeys = [
    'ANTIGRAVITY_GEMINI_DIR',
    'ANTIGRAVITY_APP_DATA_DIR',
    'ANTIGRAVITY_LS_ADDRESS',
    'ANTIGRAVITY_CSRF_TOKEN',
    'ANTIGRAVITY_AGENTAPI_EXE',
    'CLAUDE_CONFIG_DIR',
    'HOME',
    'USERPROFILE',
    'TEMP',
    'TMP',
    'TMPDIR',
  ];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;
  process.env.TMPDIR = tmpDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;

  closeStoreDb();
  resetLsEndpointCache();
  resetModelConfigCache();
  resetTranscriptCaches();
  resetClaudeProbeCache();
  resetClaudeSshProbeCache();
  resetClaudeSshMirrorBlobCache();
  resetClaudeEventsCache();

  t.after(() => {
    closeStoreDb();
    resetLsEndpointCache();
    resetModelConfigCache();
    resetTranscriptCaches();
    resetClaudeProbeCache();
    resetClaudeSshProbeCache();
    resetClaudeSshMirrorBlobCache();
    resetClaudeEventsCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, geminiDir, appDataDir, stateDir, homeDir, claudeDir, tmpDir };
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# Filter Repo\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

function createFakeSshExe(dir, name = process.platform === 'win32' ? 'mock-ssh.exe' : 'mock-ssh') {
  const exePath = join(dir, name);
  writeFileSync(exePath, 'stub', 'utf8');
  return exePath;
}

function createFakeRemoteMirrorHarness(tempRoot, remotePosixRoot = '/remote/mirrors') {
  const remoteMirrorDiskRoot = join(tempRoot, 'remote-mirror-disk');
  mkdirSync(join(remoteMirrorDiskRoot, 'snapshots'), { recursive: true });
  const state = { queryCalls: 0, applyCalls: 0, sshCmds: [] };

  function runMirrorAction({ args, stdinBuffer = null }) {
    const wrapped = args[args.length - 1] || '';
    const inner = unwrapExecShC(wrapped);
    state.sshCmds.push(inner);

    if (inner.includes('PT_MIRROR_GIT=')) {
      state.queryCalls += 1;
      const hashMatch = /BARE_DIR="\$MIRROR_ROOT\/([a-f0-9]{16})\.git"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$SNAP_REPO_DIR\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const repoHash = hashMatch ? hashMatch[1] : '';
      const safeName = snapMatch ? snapMatch[1] : '';
      const localBare = join(remoteMirrorDiskRoot, `${repoHash}.git`);
      const snapRepoDir = join(remoteMirrorDiskRoot, 'snapshots', repoHash);
      const localSnap = join(snapRepoDir, safeName);
      const localMeta = join(snapRepoDir, '.meta', `${safeName}.oid`);
      const out = [
        `PT_MIRROR_ROOT=${remotePosixRoot}`,
        `PT_MIRROR_WORK_DIR=${remotePosixRoot}/snapshots/${repoHash}/${safeName}`,
        'PT_MIRROR_GIT=1',
      ];
      if (existsSync(join(localBare, 'objects'))) {
        out.push('PT_MIRROR_BARE=1');
        const refsOut = execFileSync(
          'git',
          ['--git-dir', localBare, 'for-each-ref', '--sort=-committerdate', '--count=16', '--format=PT_MIRROR_REF=%(objectname)', 'refs/apt/'],
          { encoding: 'utf8' },
        ).trim();
        if (refsOut) {
          for (const line of refsOut.split(/\r?\n/)) out.push(line.trim());
        }
      } else {
        out.push('PT_MIRROR_BARE=0');
      }
      const curOid = existsSync(localSnap) && existsSync(localMeta) ? readFileSync(localMeta, 'utf8').trim() : '';
      const snapExists = existsSync(localSnap) && statSync(localSnap).isDirectory();
      out.push(`PT_MIRROR_CUR_OID=${curOid}`);
      out.push(`PT_MIRROR_SNAP_DIR=${snapExists ? '1' : '0'}`);
      out.push(`PT_MIRROR_CUR_EXISTS=${curOid ? '1' : '0'}`);
      out.push(`PT_MIRROR_REF_SPEC=refs/apt/threads/${safeName}`);
      return { exitCode: 0, stdout: `${out.join('\n')}\n`, stderr: '' };
    }

    if (inner.includes('PT_MIRROR_APPLIED=1')) {
      state.applyCalls += 1;
      const hashMatch = /BARE_DIR="\$MIRROR_ROOT\/([a-f0-9]{16})\.git"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$SNAP_REPO_DIR\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const oidMatch = /(?:read-tree '|\[ "\$CUR_SNAP_META" = ')([a-f0-9]{40})'/.exec(inner);
      const hasBundle = inner.includes('TMP_BUNDLE="$BARE_DIR/');
      const skipCheckout = !inner.includes('checkout-index -a -f');
      const repoHash = hashMatch ? hashMatch[1] : '';
      const safeName = snapMatch ? snapMatch[1] : '';
      const snapshotOid = oidMatch ? oidMatch[1] : '';
      const localBare = join(remoteMirrorDiskRoot, `${repoHash}.git`);
      const snapRepoDir = join(remoteMirrorDiskRoot, 'snapshots', repoHash);
      const metaDir = join(snapRepoDir, '.meta');
      const localSnap = join(snapRepoDir, safeName);
      const localMeta = join(metaDir, `${safeName}.oid`);
      mkdirSync(snapRepoDir, { recursive: true });
      mkdirSync(metaDir, { recursive: true });
      if (!existsSync(join(localBare, 'objects'))) {
        execFileSync('git', ['init', '--bare', localBare], { stdio: 'ignore' });
      }
      if (hasBundle) {
        assert.ok(Buffer.isBuffer(stdinBuffer) && stdinBuffer.length > 0);
        const tmpBundle = join(localBare, `recv-${Date.now()}.bundle`);
        writeFileSync(tmpBundle, stdinBuffer);
        try {
          execFileSync(
            'git',
            ['--git-dir', localBare, 'fetch', '--no-tags', tmpBundle, `+refs/apt/snapshot:refs/apt/threads/${safeName}`],
            { stdio: 'pipe' },
          );
        } finally {
          rmSync(tmpBundle, { force: true });
        }
      }
      if (skipCheckout) {
        const now = new Date();
        utimesSync(localSnap, now, now);
      } else {
        const tmpIdx = join(localBare, `idx-${safeName}-${Date.now()}`);
        const stageDir = join(snapRepoDir, `.stage-${safeName}-${Date.now()}`);
        mkdirSync(stageDir, { recursive: true });
        const gitEnv = { ...process.env, GIT_INDEX_FILE: tmpIdx };
        try {
          execFileSync(
            'git',
            ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '--git-dir', localBare, 'read-tree', snapshotOid],
            { env: gitEnv, stdio: 'pipe' },
          );
          execFileSync(
            'git',
            ['-c', 'core.symlinks=false', '-c', 'core.autocrlf=false', '--git-dir', localBare, '--work-tree', stageDir, 'checkout-index', '-a', '-f'],
            { env: gitEnv, stdio: 'pipe' },
          );
          rmSync(localSnap, { recursive: true, force: true });
          execFileSync('node', ['-e', 'fs.renameSync(process.argv[1], process.argv[2])', stageDir, localSnap]);
          writeFileSync(localMeta, `${snapshotOid}\n`, 'utf8');
        } finally {
          rmSync(tmpIdx, { force: true });
          rmSync(stageDir, { recursive: true, force: true });
        }
      }
      return {
        exitCode: 0,
        stdout: `PT_MIRROR_WORK_DIR=${remotePosixRoot}/snapshots/${repoHash}/${safeName}\nPT_MIRROR_APPLIED=1\n`,
        stderr: '',
      };
    }

    if (inner.includes('PT_MIRROR_CLEAN=')) {
      return { exitCode: 0, stdout: 'PT_MIRROR_CLEAN=removed\n', stderr: '' };
    }
    if (inner.includes('PT_REMOTE_KILL=')) {
      return { exitCode: 0, stdout: 'PT_REMOTE_KILL=killed\n', stderr: '' };
    }
    return { exitCode: 1, stdout: '', stderr: 'Unhandled mock SSH' };
  }

  function execFileShim(file, args, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    const base = String(file || '').toLowerCase();
    if (base.endsWith('mock-ssh.exe') || base.endsWith('mock-ssh')) {
      try {
        const res = runMirrorAction({ args, stdinBuffer: opts?.input ?? null });
        if (res.exitCode === 0) cb(null, res.stdout, res.stderr);
        else {
          const err = new Error(res.stderr || `SSH exited ${res.exitCode}`);
          err.code = res.exitCode;
          cb(err, res.stdout, res.stderr);
        }
      } catch (err) {
        cb(err, '', String(err?.message || err));
      }
      return { stdin: null };
    }
    return execFile(file, args, opts, cb);
  }

  function spawnShim(file, args, options) {
    const base = String(file || '').toLowerCase();
    if (!base.endsWith('mock-ssh.exe') && !base.endsWith('mock-ssh')) {
      return spawn(file, args, options);
    }
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const chunks = [];
    let closed = false;
    child.stdin = new EventEmitter();
    child.stdin.write = (c) => {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8'));
      return true;
    };
    child.stdin.end = (c) => {
      if (closed) return;
      closed = true;
      if (c !== undefined && c !== null) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8'));
      }
      const stdinBuffer = chunks.length > 0 ? Buffer.concat(chunks) : null;
      setImmediate(() => {
        try {
          const res = runMirrorAction({ args, stdinBuffer });
          if (res.stdout) child.stdout.emit('data', Buffer.from(res.stdout, 'utf8'));
          if (res.stderr) child.stderr.emit('data', Buffer.from(res.stderr, 'utf8'));
          child.emit('close', res.exitCode, null);
        } catch (err) {
          child.stderr.emit('data', Buffer.from(String(err?.message || err), 'utf8'));
          child.emit('close', 1, null);
        }
      });
    };
    child.kill = () => child.emit('close', null, 'SIGTERM');
    return child;
  }

  return { remoteMirrorDiskRoot, remotePosixRoot, state, execFileShim, spawnShim };
}

test('Issue #80 Layer A/B config validation, sensitive path hard-ban, global forbid, and tampered settings.json defense', async (t) => {
  const env = makeEnv(t, 'pt-mirror-cfg-');

  assert.deepEqual(CLAUDE_SSH_DEFAULTS.mirrorExcludePatterns, []);
  assert.equal(CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatterns, 128);
  assert.equal(CLAUDE_SSH_MIRROR_LIMITS.maxMirrorExcludePatternLen, 256);
  assert.equal(CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPaths, 64);
  assert.equal(CLAUDE_SSH_MIRROR_LIMITS.maxSecretScanExemptPathLen, 512);
  assert.equal(CLAUDE_SSH_MIRROR_LIMITS.maxMirrorIgnoreFileBytes, 64 * 1024);
  assert.equal(CLAUDE_SSH_MIRROR_LIMITS.maxMirrorIgnoreFileRules, 256);

  // Layer A invalid patterns -> invalid_claude_ssh_mirror_exclude
  const tooManyExcludes = Array.from({ length: 129 }, (_, i) => `dir-${i}/`);
  for (const badExcl of [
    'dist/',
    123,
    null,
    [123],
    [''],
    ['   '],
    ['a\nb'],
    ['a\0b'],
    ['a\u00b7b'],
    ['a\\b'],
    ['!dist/'],
    ['../escape'],
    ['foo/../bar'],
    ['C:foo'],
    ['D:/bar'],
    ['/'],
    ['///'],
    ['x'.repeat(257)],
    tooManyExcludes,
  ]) {
    const res = validateClaudeSshConfigPatch({ mirrorExcludePatterns: badExcl }, { isProjectOverride: false });
    assert.equal(res.ok, false, `Expected mirrorExcludePatterns failure for ${JSON.stringify(badExcl)}`);
    assert.equal(res.errorCode, 'invalid_claude_ssh_mirror_exclude');
  }

  const maxValidExcludes = Array.from({ length: 128 }, (_, i) => `p${i}_${'x'.repeat(250 - String(i).length)}`);
  assert.equal(validateClaudeSshConfigPatch({ mirrorExcludePatterns: maxValidExcludes }).ok, true);

  // Layer B forbidden on global -> claude_ssh_exempt_global_forbidden
  for (const badGlobal of [['tests/a.mjs'], 'tests/a.mjs', null, 123]) {
    const res = validateClaudeSshConfigPatch({ secretScanExemptPaths: badGlobal }, { isProjectOverride: false });
    assert.equal(res.ok, false, `Expected global forbid for ${JSON.stringify(badGlobal)}`);
    assert.equal(res.errorCode, 'claude_ssh_exempt_global_forbidden');
  }
  // Empty array on global is harmlessly accepted and not retained
  assert.equal(validateClaudeSshConfigPatch({ secretScanExemptPaths: [] }, { isProjectOverride: false }).ok, true);
  assert.equal('secretScanExemptPaths' in normalizeClaudeSshConfig({ secretScanExemptPaths: ['src/a.mjs'] }), false);

  // Layer B invalid paths on project -> invalid_claude_ssh_exempt_path
  const tooManyExempt = Array.from({ length: 65 }, (_, i) => `tests/f${i}.mjs`);
  for (const badExempt of [
    'tests/a.mjs',
    123,
    [123],
    [''],
    ['   '],
    [' tests/a.mjs'],
    ['tests/a.mjs '],
    ['tests/*.mjs'],
    ['tests/a?.mjs'],
    ['tests/a[1].mjs'],
    ['/etc/passwd'],
    ['~/secret.mjs'],
    ['~user/secret.mjs'],
    ['tests/'],
    ['tests\\a.mjs'],
    ['.'],
    ['./tests/a.mjs'],
    ['tests/./a.mjs'],
    ['../secret.mjs'],
    ['tests/../a.mjs'],
    ['tests//a.mjs'],
    ['C:a.mjs'],
    ['a\0b'],
    ['a\nb'],
    [`tests/${'a'.repeat(510)}.mjs`],
    tooManyExempt,
  ]) {
    const res = validateClaudeSshConfigPatch({ secretScanExemptPaths: badExempt }, { isProjectOverride: true });
    assert.equal(res.ok, false, `Expected invalid exempt failure for ${JSON.stringify(badExempt)}`);
    assert.equal(res.errorCode, 'invalid_claude_ssh_exempt_path');
  }

  // Layer B sensitive/git/lockfile hard-ban -> claude_ssh_exempt_sensitive_path_forbidden
  for (const sensPath of [
    '.env',
    '.env.local',
    'config/.env.prod',
    'keys/prod.pem',
    'certs/server.key',
    'id_rsa',
    'id_ed25519',
    'credentials.json',
    '.npmrc',
    'gcp-service-account.json',
    'secrets.yaml',
    '.git/HEAD',
    'package-lock.json',
    'yarn.lock',
  ]) {
    const res = validateClaudeSshConfigPatch(
      { secretScanExemptPaths: [sensPath] },
      { isProjectOverride: true },
    );
    assert.equal(res.ok, false, `Expected sensitive path block for ${sensPath}`);
    assert.equal(res.errorCode, 'claude_ssh_exempt_sensitive_path_forbidden');
  }

  // Manual disk tampering on settings.json must filter invalid/sensitive/global exemptions on load
  const repoDir = join(env.tempRoot, 'tamper-repo');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  writeFileSync(
    join(env.stateDir, 'settings.json'),
    JSON.stringify({
      version: 1,
      claude: {
        transport: 'ssh',
        ssh: {
          mode: 'remote_mirror',
          host: 'work-vm',
          mirrorExcludePatterns: ['  dist/ ', '!bad', '../evil', 'a\\b', 'C:foo', ''],
          secretScanExemptPaths: ['src/app.mjs'],
        },
      },
      projects: {
        [scopeKey]: {
          claude: {
            ssh: {
              mirrorExcludePatterns: ['tmp/', '!nope'],
              secretScanExemptPaths: ['.env', 'keys/prod.pem', 'src/*.mjs', '../x', 'src/app.mjs'],
            },
          },
        },
      },
    }),
    'utf8',
  );

  const loaded = loadSettings();
  assert.deepEqual(loaded.claude.ssh.mirrorExcludePatterns, ['dist/']);
  assert.equal('secretScanExemptPaths' in loaded.claude.ssh, false);
  assert.deepEqual(loaded.projects[scopeKey].claude.ssh.mirrorExcludePatterns, ['tmp/']);
  assert.deepEqual(loaded.projects[scopeKey].claude.ssh.secretScanExemptPaths, ['src/app.mjs']);

  const eff = await getEffectiveSettings({ workspaceKey: scopeKey, skipScopeResolve: true, fast: true });
  assert.deepEqual(eff.claude.ssh.mirrorExcludePatterns, ['dist/', 'tmp/']);
  assert.deepEqual(eff.claude.ssh.secretScanExemptPaths, ['src/app.mjs']);
});

test('Issue #80 .aptmirrorignore secure reader, linear O(N) glob semantics, and <100ms 64KB hostile ReDoS benchmark', (t) => {
  const env = makeEnv(t, 'pt-mirror-glob-');
  const repoDir = join(env.tempRoot, 'glob-repo');
  mkdirSync(repoDir, { recursive: true });

  // 1. Missing .aptmirrorignore quietly returns []
  assert.deepEqual(loadAptMirrorIgnoreRules(repoDir), []);

  // 2. UTF-8 BOM, CRLF, # comments, blank lines, dedup
  const ignoreFile = join(repoDir, '.aptmirrorignore');
  writeFileSync(
    ignoreFile,
    '\uFEFF# Comment line\r\n\r\n  dist/  \r\n*.log\ndist/\n# another comment\nsrc/**/*.tmp\n',
    'utf8',
  );
  assert.deepEqual(loadAptMirrorIgnoreRules(repoDir), ['dist/', '*.log', 'src/**/*.tmp']);

  // 3. Invalid .aptmirrorignore fail-closed checks -> claude_ssh_mirror_ignore_invalid
  for (const [label, content] of [
    ['negation !', '!important.log\n'],
    ['NUL byte', 'dist/\0bad\n'],
    ['control char', 'dist/\x07bad\n'],
    ['.. traversal', '../escape.txt\n'],
    ['.. inner', 'foo/../bar\n'],
    ['backslash', 'dist\\file\n'],
    ['Windows drive', 'C:/Users/demo\n'],
    ['slash-only', '/\n'],
    ['>256 effective rules', Array.from({ length: 257 }, (_, i) => `dir_${i}/`).join('\n')],
    ['>64KB file', 'a'.repeat(64 * 1024 + 1)],
  ]) {
    writeFileSync(ignoreFile, content, 'utf8');
    assert.throws(
      () => loadAptMirrorIgnoreRules(repoDir),
      (err) => err.statusCode === 400 && err.code === 'claude_ssh_mirror_ignore_invalid',
      `Expected 400 claude_ssh_mirror_ignore_invalid for ${label}`,
    );
  }

  // Directory named .aptmirrorignore -> 400 claude_ssh_mirror_ignore_invalid
  rmSync(ignoreFile, { force: true });
  mkdirSync(ignoreFile, { recursive: true });
  assert.throws(
    () => loadAptMirrorIgnoreRules(repoDir),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_mirror_ignore_invalid',
  );
  rmSync(ignoreFile, { recursive: true, force: true });

  // Symlinked .aptmirrorignore -> 400 claude_ssh_mirror_ignore_invalid (when OS permits symlink creation)
  const targetOutside = join(env.tempRoot, 'outside-ignore.txt');
  writeFileSync(targetOutside, 'dist/\n', 'utf8');
  let symOk = false;
  try {
    symlinkSync(targetOutside, ignoreFile);
    symOk = true;
  } catch {
    symOk = false;
  }
  if (symOk) {
    assert.throws(
      () => loadAptMirrorIgnoreRules(repoDir),
      (err) => err.statusCode === 400 && err.code === 'claude_ssh_mirror_ignore_invalid',
    );
    rmSync(ignoreFile, { force: true });
  }

  // 4. Glob subset semantics
  const hasMatch = (pattern, relPath) => compileMirrorIgnoreMatcher([pattern])(relPath);
  assert.equal(hasMatch('dist/', 'dist/a.js'), true);
  assert.equal(hasMatch('dist/', 'pkg/dist/b.js'), true);
  assert.equal(hasMatch('dist/', 'dist'), false);
  assert.equal(hasMatch('/dist/', 'dist/a.js'), true);
  assert.equal(hasMatch('/dist/', 'pkg/dist/b.js'), false);
  assert.equal(hasMatch('/README.md', 'README.md'), true);
  assert.equal(hasMatch('/README.md', 'docs/README.md'), false);
  assert.equal(hasMatch('*.log', 'app.log'), true);
  assert.equal(hasMatch('*.log', 'logs/app.log'), true);
  assert.equal(hasMatch('*.log', 'dir.log/file.txt'), true);
  assert.equal(hasMatch('*.log', 'app.logs'), false);
  assert.equal(hasMatch('src/*.tmp', 'src/a.tmp'), true);
  assert.equal(hasMatch('src/*.tmp', 'src/sub/a.tmp'), false);
  assert.equal(hasMatch('src/*.tmp', 'other/src/a.tmp'), false);
  assert.equal(hasMatch('src/**/*.tmp', 'src/a.tmp'), true);
  assert.equal(hasMatch('src/**/*.tmp', 'src/a/b/c.tmp'), true);
  assert.equal(hasMatch('**/temp/*.json', 'temp/a.json'), true);
  assert.equal(hasMatch('**/temp/*.json', 'a/b/temp/c.json'), true);
  assert.equal(hasMatch('**/temp/*.json', 'a/b/temp/sub/c.json'), false);
  assert.equal(hasMatch('build/**', 'build/a.js'), true);
  assert.equal(hasMatch('build/**', 'build/sub/a.js'), true);
  assert.equal(hasMatch('build/**', 'build'), false);
  assert.equal(hasMatch('file?.txt', 'file1.txt'), true);
  assert.equal(hasMatch('file?.txt', 'dir/fileA.txt'), true);
  assert.equal(hasMatch('file?.txt', 'file12.txt'), false);

  // 5. 64 KB hostile glob patterns & real 64 KB .aptmirrorignore benchmark (< 100ms)
  const hostilePatterns = [
    '*'.repeat(65_000),
    `${'a*'.repeat(32_000)}z`,
    `${'**/'.repeat(20_000)}target`,
    '**/a'.repeat(10_000),
    `*${'a?'.repeat(8_000)}z`,
  ];
  const samplePaths = [
    'src/deep/nested/directory/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mjs',
    `${'a/'.repeat(500)}file.txt`,
    `prefix/${'a'.repeat(10_000)}x`,
  ];
  const t0 = performance.now();
  for (const hp of hostilePatterns) {
    const fn = compileMirrorGlobPattern(hp);
    for (const p of samplePaths) {
      fn(p.split('/'));
    }
  }
  const elapsedDirect = performance.now() - t0;
  assert.ok(elapsedDirect < 100, `64KB hostile glob benchmark exceeded 100ms: ${elapsedDirect.toFixed(2)}ms`);

  writeFileSync(ignoreFile, `${'a*'.repeat(32_000)}z\n`, 'utf8');
  const t1 = performance.now();
  const parsed64k = loadAptMirrorIgnoreRules(repoDir);
  const matcher64k = compileMirrorIgnoreMatcher(parsed64k);
  for (let i = 0; i < 200; i++) {
    assert.equal(matcher64k(`src/mod_${i}/aaaaaaaaaaaaaaaaaaaa.mjs`), false);
  }
  const elapsedFile = performance.now() - t1;
  assert.ok(elapsedFile < 100, `64KB .aptmirrorignore load+match exceeded 100ms: ${elapsedFile.toFixed(2)}ms`);
});

test('Issue #80 3-layer priority, Layer A union budget/scan short-circuit, worktree .aptmirrorignore, and Layer B exact exemptions', async (t) => {
  const env = makeEnv(t, 'pt-mirror-layers-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  const mainRepo = join(env.tempRoot, 'main-repo');
  initGitRepo(mainRepo);
  const wtBase = join(env.tempRoot, '.worktrees', 'main-repo');
  mkdirSync(wtBase, { recursive: true });
  const wtDir = join(wtBase, 'feat-wt');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/filters', wtDir], { cwd: mainRepo, stdio: 'ignore' });

  const dynTok = buildDynToken();
  const dynAssign = buildDynAssignSecret();

  // Main repo has its own .aptmirrorignore; worktree overrides with its own .aptmirrorignore
  writeFileSync(join(mainRepo, '.aptmirrorignore'), 'main_only_ignored/\n', 'utf8');
  writeFileSync(
    join(wtDir, '.aptmirrorignore'),
    '# Worktree ignore\n*.env\n*.pem\nignored_from_file/\n',
    'utf8',
  );

  // Sensitive Priority-1 files (also matched by *.env / *.pem in .aptmirrorignore -> must keep sensitive_file reason)
  writeFileSync(join(wtDir, '.env'), `TOP_TOKEN=${dynTok}\n`, 'utf8');
  mkdirSync(join(wtDir, 'keys'), { recursive: true });
  writeFileSync(join(wtDir, 'keys', 'prod.pem'), `${'-----BEGIN '}${'RSA PRIVATE KEY-----'}\n`, 'utf8');
  writeFileSync(join(wtDir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');

  // Layer A excluded files containing oversized payloads (> maxBundleBytes) and hardcoded secrets
  mkdirSync(join(wtDir, 'ignored_from_file'), { recursive: true });
  mkdirSync(join(wtDir, 'ignored_from_global'), { recursive: true });
  mkdirSync(join(wtDir, 'ignored_from_project'), { recursive: true });
  writeFileSync(join(wtDir, 'ignored_from_file', 'huge-secret.mjs'), `// ${'A'.repeat(20_000)}\nconst t = "${dynTok}";\n`, 'utf8');
  writeFileSync(join(wtDir, 'ignored_from_global', 'g-secret.mjs'), `${dynAssign.line}\n`, 'utf8');
  writeFileSync(join(wtDir, 'ignored_from_project', 'p-secret.mjs'), `const t = "${dynTok}";\n`, 'utf8');

  // Exempt vs non-exempt tracked & dirty files + binary file at exempt path
  mkdirSync(join(wtDir, 'tests'), { recursive: true });
  writeFileSync(join(wtDir, 'tests', 'exempt-tracked.mjs'), `export const tok = "${dynTok}";\n`, 'utf8');
  writeFileSync(join(wtDir, 'tests', 'exempt-dirty.mjs'), `${dynAssign.line}\n`, 'utf8');
  writeFileSync(join(wtDir, 'tests', 'exempt-binary.dat'), Buffer.from([0x01, 0x00, 0x02, 0x03]));
  writeFileSync(join(wtDir, 'tests', 'sibling-unexempt.mjs'), 'export const safe = true;\n', 'utf8');

  execFileSync('git', ['add', 'tests/exempt-tracked.mjs', 'tests/exempt-binary.dat'], {
    cwd: wtDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['commit', '-m', 'add tracked fixture'], { cwd: wtDir, stdio: 'ignore' });

  // Preview with tiny maxBundleBytes=2048 & maxMirrorFiles=7 so huge-secret.mjs (20KB) & 3 ignored files would blow budgets if NOT short-circuited
  const prevRes = await previewRemoteMirrorSync({
    repoRoot: mainRepo,
    targetWorktreePath: wtDir,
    mirrorRoot: harness.remotePosixRoot,
    maxBundleBytes: 2048,
    maxMirrorFiles: 7,
    globalMirrorExcludePatterns: ['ignored_from_global/'],
    projectMirrorExcludePatterns: ['ignored_from_project/'],
    secretScanExemptPaths: ['tests/exempt-tracked.mjs', 'tests/exempt-dirty.mjs', 'tests/exempt-binary.dat'],
  });
  assert.equal(prevRes.ok, true);
  assert.equal(prevRes.overLimit, false, 'Layer A excluded oversized file must NOT count toward budget');
  assert.deepEqual(prevRes.mirrorIgnoreRuleCount, { file: 3, global: 1, project: 1, total: 5 });
  assert.equal(prevRes.excludedByMirrorIgnoreCount, 3);
  assert.equal(prevRes.hasSecretScanExemptions, true);

  // Priority 1 wins over Layer A
  assert.ok(prevRes.skippedFiles.some((f) => f.path === '.env' && f.reason === 'sensitive_file'));
  assert.ok(prevRes.skippedFiles.some((f) => f.path === 'keys/prod.pem' && f.reason === 'sensitive_file'));
  assert.ok(prevRes.skippedFiles.some((f) => f.path === 'package-lock.json' && f.reason === 'lockfile'));
  assert.ok(prevRes.skippedFiles.some((f) => f.path === 'tests/exempt-binary.dat' && f.reason === 'binary'));

  // Layer A annotation
  for (const p of [
    'ignored_from_file/huge-secret.mjs',
    'ignored_from_global/g-secret.mjs',
    'ignored_from_project/p-secret.mjs',
  ]) {
    assert.ok(prevRes.skippedFiles.some((f) => f.path === p && f.reason === 'excluded_by_mirror_ignore'));
  }

  // Layer B summary (binary excluded from exempt list; zero raw secret echo)
  assert.deepEqual(
    prevRes.secretScanExemptedFiles.map((e) => e.path).sort(),
    ['tests/exempt-dirty.mjs', 'tests/exempt-tracked.mjs'],
  );
  const trackedEx = prevRes.secretScanExemptedFiles.find((e) => e.path === 'tests/exempt-tracked.mjs');
  const dirtyEx = prevRes.secretScanExemptedFiles.find((e) => e.path === 'tests/exempt-dirty.mjs');
  assert.equal(trackedEx.matchedSecretRule, 'github_token');
  assert.equal(trackedEx.secretDetected, true);
  assert.equal(dirtyEx.matchedSecretRule, 'high_entropy_secret_assignment');
  assert.equal(dirtyEx.secretDetected, true);
  const serializedPrev = JSON.stringify(prevRes);
  assert.equal(serializedPrev.includes(dynTok), false);
  assert.equal(serializedPrev.includes(dynAssign.val), false);

  // Actual remote sync omits Layer A & Priority 1 files from remote snapshot
  const syncRes = await syncRemoteMirror({
    threadId: 'thr-layer-1',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetWorktreePath: wtDir,
    maxBundleBytes: 2048,
    globalMirrorExcludePatterns: ['ignored_from_global/'],
    projectMirrorExcludePatterns: ['ignored_from_project/'],
    secretScanExemptPaths: ['tests/exempt-tracked.mjs', 'tests/exempt-dirty.mjs'],
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  const snapDir = join(
    harness.remoteMirrorDiskRoot,
    'snapshots',
    syncRes.repoHash,
    sanitizeRemoteMirrorSnapshotName('thr-layer-1'),
  );
  assert.equal(existsSync(join(snapDir, 'src', 'app.mjs')), true);
  assert.equal(existsSync(join(snapDir, 'tests', 'exempt-tracked.mjs')), true);
  assert.equal(existsSync(join(snapDir, 'tests', 'exempt-dirty.mjs')), true);
  assert.equal(existsSync(join(snapDir, '.env')), false);
  assert.equal(existsSync(join(snapDir, 'keys', 'prod.pem')), false);
  assert.equal(existsSync(join(snapDir, 'ignored_from_file', 'huge-secret.mjs')), false);
  assert.equal(existsSync(join(snapDir, 'ignored_from_global', 'g-secret.mjs')), false);
  assert.equal(existsSync(join(snapDir, 'ignored_from_project', 'p-secret.mjs')), false);

  // Sibling unexempt file with secret still fails closed
  writeFileSync(join(wtDir, 'tests', 'sibling-unexempt.mjs'), `export const leak = "${dynTok}";\n`, 'utf8');
  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: mainRepo,
        targetWorktreePath: wtDir,
        mirrorRoot: harness.remotePosixRoot,
        globalMirrorExcludePatterns: ['ignored_from_global/'],
        projectMirrorExcludePatterns: ['ignored_from_project/'],
        secretScanExemptPaths: ['tests/exempt-tracked.mjs', 'tests/exempt-dirty.mjs'],
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected' && err.findings[0].path === 'tests/sibling-unexempt.mjs',
  );
});

test('Issue #80 Anti-OID-cache-poisoning and live follow-up revocation via dispatchThread/sendThreadMessage', async (t) => {
  const env = makeEnv(t, 'pt-mirror-anti-poison-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  const repoDir = join(env.tempRoot, 'anti-poison-repo');
  initGitRepo(repoDir);
  const dynTok = buildDynToken();
  const identicalBody = `export const sharedFixture = "${dynTok}";\n`;

  mkdirSync(join(repoDir, 'a_exempt'), { recursive: true });
  mkdirSync(join(repoDir, 'z_unexempt'), { recursive: true });
  writeFileSync(join(repoDir, 'a_exempt', 'fixture.mjs'), identicalBody, 'utf8');
  execFileSync('git', ['add', 'a_exempt/fixture.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add exempt fixture'], { cwd: repoDir, stdio: 'ignore' });

  // 1. Sync ONLY a_exempt/fixture.mjs while exempted (must succeed, MUST NOT poison OID cache)
  resetClaudeSshMirrorBlobCache();
  const onlyExempt = await previewRemoteMirrorSync({
    repoRoot: repoDir,
    mirrorRoot: harness.remotePosixRoot,
    secretScanExemptPaths: ['a_exempt/fixture.mjs'],
  });
  assert.equal(onlyExempt.ok, true);
  assert.equal(onlyExempt.secretScanExemptedFiles[0].path, 'a_exempt/fixture.mjs');

  // 2. Add tracked z_unexempt/leaked.mjs with IDENTICAL blob OID -> MUST block z_unexempt/leaked.mjs
  writeFileSync(join(repoDir, 'z_unexempt', 'leaked.mjs'), identicalBody, 'utf8');
  execFileSync('git', ['add', 'z_unexempt/leaked.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add unexempt duplicate oid'], { cwd: repoDir, stdio: 'ignore' });
  const oidA = execFileSync('git', ['rev-parse', 'HEAD:a_exempt/fixture.mjs'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const oidZ = execFileSync('git', ['rev-parse', 'HEAD:z_unexempt/leaked.mjs'], { cwd: repoDir, encoding: 'utf8' }).trim();
  assert.equal(oidA, oidZ);

  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: repoDir,
        mirrorRoot: harness.remotePosixRoot,
        secretScanExemptPaths: ['a_exempt/fixture.mjs'],
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected' && err.findings[0].path === 'z_unexempt/leaked.mjs',
  );

  // Reset cache and re-run with BOTH files present from cold cache (a_exempt scanned first, z_unexempt second)
  resetClaudeSshMirrorBlobCache();
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-poison-check',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoDir,
        secretScanExemptPaths: ['a_exempt/fixture.mjs'],
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected' && err.findings[0].path === 'z_unexempt/leaked.mjs',
  );
  assert.equal(harness.state.applyCalls, 0, 'Must fail-closed before any SSH sync');

  // 3. Remove z_unexempt/leaked.mjs, test live follow-up revocation across dispatchThread -> revoke -> sendThreadMessage
  execFileSync('git', ['rm', '-q', 'z_unexempt/leaked.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'remove duplicate'], { cwd: repoDir, stdio: 'ignore' });

  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-revoke';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Revoke Test',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        remoteBinaryPath: '~/.local/bin/claude',
        serialOnly: false,
      },
    },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: {
      ssh: {
        secretScanExemptPaths: ['a_exempt/fixture.mjs'],
      },
    },
  });

  const spawned = [];
  const alivePids = new Set();
  let nextPid = 81001;
  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ args, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      const runToken = tokMatch ? tokMatch[1] : `tok_${pid}`;
      appendClaudeHostEvent(eventsFilePath, { type: 'pt.ssh_meta', remotePid: 91000 + pid, runToken });
      const handle = {
        pid,
        finish: (code = 0, sessionId = `sess-${pid}`) => {
          alivePids.delete(pid);
          appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: sessionId });
          appendClaudeHostEvent(eventsFilePath, {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: sessionId,
            result: 'Done',
          });
          return onExit?.({ code, signal: '' });
        },
      };
      spawned.push(handle);
      return handle;
    },
  };

  resetClaudeSshMirrorBlobCache();
  const thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadType: 'review',
    createWorktree: false,
    title: 'Turn 1 Exempt',
    taskPrompt: 'Review repo',
    claudeDeps,
  });
  assert.equal('secretScanExemptPaths' in (thr.claude?.ssh || {}), false);
  assert.equal(thr.claude?.ssh?.mirrorExcludedCount, 0);
  assert.equal(thr.claude?.ssh?.mirrorHasSecretExemptions, true);
  await spawned[0].finish(0, 'sess-rev-1');
  await new Promise((r) => setTimeout(r, 30));

  // Revoke exemption in project settings -> Turn 2 follow-up on SAME thread MUST immediately fail closed with 0 new SSH calls
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { secretScanExemptPaths: [] } },
  });
  const queryCallsBeforeTurn2 = harness.state.queryCalls;
  const applyCallsBeforeTurn2 = harness.state.applyCalls;

  await assert.rejects(
    () =>
      sendThreadMessage({
        workspacePath: repoDir,
        coordinatorId: coordId,
        threadId: thr.threadId,
        message: 'Follow up after exemption revoked',
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected' && err.findings[0].path === 'a_exempt/fixture.mjs',
  );
  assert.equal(harness.state.queryCalls, queryCallsBeforeTurn2, 'Revoked exemption must fail before SSH query');
  assert.equal(harness.state.applyCalls, applyCallsBeforeTurn2, 'Revoked exemption must fail before SSH apply');
});

test('thr-683 P3-1 regression: 16-char $ + 15-char high-entropy password is detected while $ENV_VAR / $camelCase remain safe', () => {
  const eq = '=';
  const alnum16 = ['$', 'Kx9mPq2w', 'Rz8vTn4'].join('');
  const alpha16 = ['$', 'KxMPqWRz', 'VTnBYcJ'].join('');
  assert.equal(alnum16.length, 16);
  assert.equal(alpha16.length, 16);

  for (const pw of [alnum16, alpha16]) {
    const line = `const password ${eq} "${pw}";`;
    const scanRes = scanTextForHardcodedSecrets(line, { filePath: 'src/auth.mjs' });
    assert.equal(scanRes.ok, false, `Expected 16-char $ password to trigger detection: len=${pw.length}`);
    assert.equal(scanRes.findings[0].rule, 'high_entropy_secret_assignment');
    const redacted = redactSecretsInHistoricalText(line);
    assert.equal(redacted.includes(pw), false);
    assert.match(redacted, /\[redacted-secret\]/);
    assert.equal(scanTextForHardcodedSecrets(redacted).ok, true);
  }

  const oauthRef = ['$', 'OAUTH2', '_', 'CLIENT', '_', 'SECRET'].join('');
  const camelRef = ['$', 'default', 'Client', 'Secret'].join('');
  for (const safeLine of [
    `export PGPASSWORD${eq}"$POSTGRES_PASSWORD"`,
    `export API_SECRET${eq}"${oauthRef}"`,
    `const client_secret ${eq} "${camelRef}";`,
  ]) {
    assert.equal(scanTextForHardcodedSecrets(safeLine, { filePath: 'scripts/run.sh' }).ok, true);
    assert.equal(redactSecretsInHistoricalText(safeLine), safeLine);
  }
});

test('Issue #80 Sidecar HTTP E2E: /api/settings, /api/settings_save, /api/claude_ssh_preview, and GET /api/claude_probe zero SSH dial', async (t) => {
  const env = makeEnv(t, 'pt-mirror-http-');
  const repoDir = join(env.tempRoot, 'http-repo');
  initGitRepo(repoDir);

  const dynTok = buildDynToken();
  mkdirSync(join(repoDir, 'global_skip'), { recursive: true });
  mkdirSync(join(repoDir, 'proj_skip'), { recursive: true });
  mkdirSync(join(repoDir, 'file_skip'), { recursive: true });
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  writeFileSync(join(repoDir, '.aptmirrorignore'), 'file_skip/\n', 'utf8');
  writeFileSync(join(repoDir, 'global_skip', 'secret.mjs'), `const s = "${dynTok}";\n`, 'utf8');
  writeFileSync(join(repoDir, 'proj_skip', 'secret.mjs'), `const s = "${dynTok}";\n`, 'utf8');
  writeFileSync(join(repoDir, 'file_skip', 'secret.mjs'), `const s = "${dynTok}";\n`, 'utf8');
  writeFileSync(join(repoDir, 'tests', 'exempt.mjs'), `export const k = "${dynTok}";\n`, 'utf8');

  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-http-80';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] HTTP 80',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  const sshLogFile = join(env.tempRoot, 'ssh-invocations.log');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const mockSshScript = join(env.tempRoot, 'mock-ssh-check.mjs');
  writeFileSync(
    mockSshScript,
    `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(sshLogFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(1);`,
    'utf8',
  );
  const sdkStub = join(env.tempRoot, 'sdk-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response { constructor(body, init = {}) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { globalThis.__PT_ROUTES = []; }
  page() {}
  api(path, handler, method = 'GET') { globalThis.__PT_ROUTES.push({ path, method: String(method).toUpperCase(), handler }); }
  run() {}
  start() {}
}`,
    'utf8',
  );
  const cpWrap = join(env.tempRoot, 'cp-wrap.mjs');
  writeFileSync(
    cpWrap,
    `import * as realCp from 'pt-real-cp';
export * from 'pt-real-cp';
export function execFile(file, args, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') { cb = opts; opts = {}; }
  if (String(file || '').toLowerCase() === ${JSON.stringify(fakeSsh.toLowerCase())}) {
    return realCp.execFile(process.execPath, [${JSON.stringify(mockSshScript)}, ...(args || [])], opts, cb);
  }
  return realCp.execFile(file, args, opts, cb);
}`,
    'utf8',
  );
  const loaderPath = join(env.tempRoot, 'loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  if (specifier === 'pt-real-cp') return { url: 'node:child_process', shortCircuit: true };
  if (specifier === 'node:child_process' && String(ctx?.parentURL || '').includes('claude-ssh.mjs')) {
    return { url: pathToFileURL(${JSON.stringify(cpWrap)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}`,
    'utf8',
  );
  const driverPath = join(env.tempRoot, 'driver.mjs');
  writeFileSync(
    driverPath,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);
const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const r = routes.find((x) => x.path === u.pathname && x.method === method);
  if (!r) { res.statusCode = 404; res.end('{}'); return; }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await r.handler(data);
  if (out && typeof out === 'object' && ('body' in out) && ('init' in out)) {
    res.statusCode = Number(out?.init?.status) || 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(String(out?.body ?? '{}'));
  } else {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(out ?? {}));
  }
});
server.listen(0, '127.0.0.1', () => {
  process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n');
});`,
    'utf8',
  );

  const lsSrv = http.createServer((_req, res) => {
    res.statusCode = 200;
    res.end('{}');
  });
  await new Promise((resolveListen) => lsSrv.listen(0, '127.0.0.1', resolveListen));
  const lsPort = lsSrv.address().port;
  const sidecarChild = spawn(process.execPath, [driverPath], {
    env: buildTestChildEnv({
      ...process.env,
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${lsPort}`,
      ANTIGRAVITY_CSRF_TOKEN: 'tok',
      HOME: env.homeDir,
      USERPROFILE: env.homeDir,
      CLAUDE_CONFIG_DIR: env.claudeDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      sidecarChild.kill();
    } catch {
      // ignore
    }
    try {
      lsSrv.close();
    } catch {
      // ignore
    }
  });

  const sidecarPort = await new Promise((resolvePort, rejectPort) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => rejectPort(new Error(`Sidecar timeout: ${stderrBuf || stdoutBuf}`)), 8000);
    sidecarChild.stdout.on('data', (d) => {
      stdoutBuf += d.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        resolvePort(JSON.parse(stdoutBuf.slice(0, nl)).port);
      }
    });
    sidecarChild.stderr.on('data', (d) => {
      stderrBuf += d.toString('utf8');
    });
  });

  const reqJson = async (path, options = {}) => {
    const res = await fetch(`http://127.0.0.1:${sidecarPort}${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    return { status: res.status, json: await res.json() };
  };

  // 1. Fail-closed 400 validation via POST /api/settings_save
  const globalExemptForbid = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: { transport: 'ssh', ssh: { mode: 'remote_mirror', host: 'work-vm', secretScanExemptPaths: ['tests/exempt.mjs'] } },
    }),
  });
  assert.equal(globalExemptForbid.json.ok, false);
  assert.equal(globalExemptForbid.json.statusCode, 400);
  assert.equal(globalExemptForbid.json.errorCode, 'claude_ssh_exempt_global_forbidden');

  const projWildcardForbid = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
      claude: { ssh: { secretScanExemptPaths: ['tests/*.mjs'] } },
    }),
  });
  assert.equal(projWildcardForbid.json.statusCode, 400);
  assert.equal(projWildcardForbid.json.errorCode, 'invalid_claude_ssh_exempt_path');

  const projSensForbid = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
      claude: { ssh: { secretScanExemptPaths: ['.env.local'] } },
    }),
  });
  assert.equal(projSensForbid.json.statusCode, 400);
  assert.equal(projSensForbid.json.errorCode, 'claude_ssh_exempt_sensitive_path_forbidden');

  const globalBadExcl = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: { ssh: { mirrorExcludePatterns: ['!keep'] } },
    }),
  });
  assert.equal(globalBadExcl.json.statusCode, 400);
  assert.equal(globalBadExcl.json.errorCode, 'invalid_claude_ssh_mirror_exclude');

  // 2. Save valid global + project filter configs and verify echo on settings_save + GET /api/settings
  const saveGlobalOk = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: {
        transport: 'ssh',
        ssh: {
          mode: 'remote_mirror',
          host: 'work-vm',
          sshBinaryPath: fakeSsh,
          mirrorExcludePatterns: ['global_skip/'],
        },
      },
    }),
  });
  assert.equal(saveGlobalOk.json.ok, true);
  assert.deepEqual(saveGlobalOk.json.settings.claude.ssh.mirrorExcludePatterns, ['global_skip/']);

  const saveProjOk = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
      claude: {
        ssh: {
          mirrorExcludePatterns: ['proj_skip/'],
          secretScanExemptPaths: ['tests/exempt.mjs'],
        },
      },
    }),
  });
  assert.equal(saveProjOk.json.ok, true);
  assert.deepEqual(saveProjOk.json.effective.claude.ssh.mirrorExcludePatterns, ['global_skip/', 'proj_skip/']);
  assert.deepEqual(saveProjOk.json.effective.claude.ssh.secretScanExemptPaths, ['tests/exempt.mjs']);

  const getSettings = await reqJson(
    `/api/settings?workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(getSettings.json.ok, true);
  assert.deepEqual(getSettings.json.settings.claude.ssh.mirrorExcludePatterns, ['global_skip/']);
  assert.deepEqual(getSettings.json.settings.projects[scopeKey].claude.ssh.mirrorExcludePatterns, ['proj_skip/']);
  assert.deepEqual(getSettings.json.settings.projects[scopeKey].claude.ssh.secretScanExemptPaths, ['tests/exempt.mjs']);
  assert.deepEqual(getSettings.json.effective.claude.ssh.mirrorExcludePatterns, ['global_skip/', 'proj_skip/']);
  assert.deepEqual(getSettings.json.effective.claude.ssh.secretScanExemptPaths, ['tests/exempt.mjs']);

  // 3. GET /api/claude_probe?refresh=1 keeps 0 SSH dials
  const probeGet = await reqJson(
    `/api/claude_probe?refresh=1&workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(probeGet.json.ok, true);
  assert.equal(probeGet.json.claude.sshMode, 'remote_mirror');
  assert.equal(existsSync(sshLogFile), false);

  // 4. POST /api/claude_ssh_preview returns expanded mirrorIgnore & exemption payload with 0 SSH dials & 0 secret echo
  const prevOk = await reqJson('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
    }),
  });
  assert.equal(prevOk.json.ok, true);
  assert.equal(prevOk.json.action, 'claude_ssh_preview');
  assert.deepEqual(prevOk.json.mirrorIgnoreRuleCount, { file: 1, global: 1, project: 1, total: 3 });
  assert.equal(prevOk.json.excludedByMirrorIgnoreCount, 3);
  assert.deepEqual(prevOk.json.mirrorExcludePatterns, ['global_skip/', 'proj_skip/']);
  assert.deepEqual(prevOk.json.secretScanExemptPaths, ['tests/exempt.mjs']);
  assert.equal(prevOk.json.hasSecretScanExemptions, true);
  assert.equal(prevOk.json.secretScanExemptedFiles.length, 1);
  assert.equal(prevOk.json.secretScanExemptedFiles[0].path, 'tests/exempt.mjs');
  assert.equal(prevOk.json.secretScanExemptedFiles[0].matchedSecretRule, 'github_token');
  assert.equal(JSON.stringify(prevOk.json).includes(dynTok), false);
  assert.equal(existsSync(sshLogFile), false);

  // 5. Invalid .aptmirrorignore returns 400 claude_ssh_mirror_ignore_invalid via POST /api/claude_ssh_preview
  writeFileSync(join(repoDir, '.aptmirrorignore'), '!bad\n', 'utf8');
  const prevInvalidIgnore = await reqJson('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
    }),
  });
  assert.equal(prevInvalidIgnore.json.ok, false);
  assert.equal(prevInvalidIgnore.json.statusCode, 400);
  assert.equal(prevInvalidIgnore.json.errorCode, 'claude_ssh_mirror_ignore_invalid');

  // 6. Restore .aptmirrorignore, revoke exemption -> POST /api/claude_ssh_preview blocks tests/exempt.mjs immediately
  writeFileSync(join(repoDir, '.aptmirrorignore'), 'file_skip/\n', 'utf8');
  const revokeProj = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
      claude: { ssh: { secretScanExemptPaths: [] } },
    }),
  });
  assert.equal(revokeProj.json.ok, true);
  assert.deepEqual(revokeProj.json.effective.claude.ssh.secretScanExemptPaths, []);

  const prevRevoked = await reqJson('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
    }),
  });
  assert.equal(prevRevoked.json.ok, false);
  assert.equal(prevRevoked.json.statusCode, 400);
  assert.equal(prevRevoked.json.errorCode, 'claude_ssh_secret_detected');
  assert.equal(prevRevoked.json.secretHit.path, 'tests/exempt.mjs');
  assert.equal(existsSync(sshLogFile), false, 'All settings/probe/preview routes must trigger 0 SSH dials');
});

test('Phase 2 P3-1/P3-2/P3-3/P3-5 hardening: dirty whitespace path, $_ + 15-char secret, glob dot & a/**/ semantics, unreadable/bad UTF-8 .aptmirrorignore', async (t) => {
  makeEnv(t, 'pt-mirror-p3-unit-');
  const repoDir = join(makeTestTempDir('pt-mirror-p3-repo-'), 'repo');
  t.after(() => removeTestTempDir(dirname(repoDir)));
  initGitRepo(repoDir);

  // P3-2: $_ + 15-char high-entropy password MUST be detected while $ENV_VAR_NAME_OK remains safe
  const seg = ['Kx9m', 'Pq2w', 'Rz8v', 'Tn4'].join('');
  assert.equal(seg.length, 15);
  const p3Tok = ['$', '_', seg].join('');
  const eq = '=';
  const p3Scan = scanTextForHardcodedSecrets(
    `const password ${eq} "${p3Tok}";\nconst safePassword ${eq} "$ENV_VAR_NAME_OK";\n`,
    { filePath: 'src/p3-var.mjs' },
  );
  assert.ok(p3Scan.findings.length >= 1, 'Expected $_ + 15-char secret to be caught');
  const safeScan = scanTextForHardcodedSecrets(`const safeEnv ${eq} "$MY_CUSTOM_ENV_VAR_NAME";\n`, {
    filePath: 'src/p3-safe.mjs',
  });
  assert.equal(safeScan.findings.length, 0);

  // P3-3: "." segments rejected in mirrorExcludePatterns & .aptmirrorignore; a/**/ & **/a/**/ require >=2 remaining segs
  const dotPatch1 = validateClaudeSshConfigPatch({ mirrorExcludePatterns: ['./dist/'] });
  assert.equal(dotPatch1.ok, false);
  assert.equal(dotPatch1.errorCode, 'invalid_claude_ssh_mirror_exclude');
  const dotPatch2 = validateClaudeSshConfigPatch({ mirrorExcludePatterns: ['a/./b'] });
  assert.equal(dotPatch2.ok, false);
  assert.equal(dotPatch2.errorCode, 'invalid_claude_ssh_mirror_exclude');
  assert.equal(compileMirrorIgnoreMatcher(['./dist/'])('dist/app.js'), false);

  const matchADoubleDir = compileMirrorIgnoreMatcher(['a/**/']);
  assert.equal(matchADoubleDir('a/file.txt'), false, 'a/**/ must not match direct child file a/file.txt');
  assert.equal(matchADoubleDir('a/sub/file.txt'), true);
  assert.equal(matchADoubleDir('a/sub/deep/file.txt'), true);

  const matchDeepADoubleDir = compileMirrorIgnoreMatcher(['**/a/**/']);
  assert.equal(matchDeepADoubleDir('x/a/file.txt'), false, '**/a/**/ must not match direct child file x/a/file.txt');
  assert.equal(matchDeepADoubleDir('a/file.txt'), false, '**/a/**/ must not match direct child file a/file.txt');
  assert.equal(matchDeepADoubleDir('x/a/sub/file.txt'), true);
  assert.equal(matchDeepADoubleDir('a/sub/file.txt'), true);

  // P3-5: .aptmirrorignore "." segment, read failure via readFileSyncFn, and invalid UTF-8 bytes
  writeFileSync(join(repoDir, '.aptmirrorignore'), './dist/\n', 'utf8');
  assert.throws(
    () => loadAptMirrorIgnoreRules(repoDir),
    (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_ignore_invalid',
  );
  writeFileSync(join(repoDir, '.aptmirrorignore'), 'ignored_dir/\n', 'utf8');
  assert.throws(
    () =>
      loadAptMirrorIgnoreRules(repoDir, {
        readFileSyncFn: () => {
          throw new Error('EACCES: simulated read failure');
        },
      }),
    (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_ignore_invalid',
  );
  writeFileSync(join(repoDir, '.aptmirrorignore'), Buffer.from([0xff, 0xfe, 0xfa]));
  assert.throws(
    () => loadAptMirrorIgnoreRules(repoDir),
    (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_ignore_invalid',
  );

  // P3-1: Dirty file with leading whitespace fails closed as invalid_path instead of bypassing Layer A or leaking into bundle
  writeFileSync(join(repoDir, '.aptmirrorignore'), 'ignored_dir/\n', 'utf8');
  mkdirSync(join(repoDir, 'ignored_dir'), { recursive: true });
  writeFileSync(join(repoDir, 'ignored_dir', 'ignored.mjs'), `const s ${eq} "${buildDynToken()}";\n`, 'utf8');
  writeFileSync(join(repoDir, ' leading-leak.txt'), `const leak ${eq} "${buildDynToken()}";\n`, 'utf8');
  resetClaudeSshMirrorBlobCache();
  const prev = await previewRemoteMirrorSync({
    repoRoot: repoDir,
    mirrorRoot: '/remote/mirrors',
  });
  assert.equal(prev.ok, true);
  const exclMap = new Map((prev.skippedFiles || []).map((x) => [x.path, x.reason]));
  assert.equal(exclMap.get('ignored_dir/ignored.mjs'), 'excluded_by_mirror_ignore');
  assert.equal(exclMap.get(' leading-leak.txt'), 'invalid_path');
  assert.equal(prev.includedFiles.some((f) => f.includes('leading-leak')), false);
});

test('Phase 2 P3-7 & P3-8: failure telemetry completeness, lightweight thread metadata, and HTTP 405 on GET settings_save with secretScanExemptPaths', async (t) => {
  const { appDataDir, claudeDir, geminiDir, homeDir, tempRoot } = makeEnv(t, 'pt-mirror-p3-http-');
  const repoDir = join(tempRoot, 'repo-p3-http');
  initGitRepo(repoDir);

  const dynTok = buildDynToken();
  const eq = '=';
  mkdirSync(join(repoDir, 'file_skip'), { recursive: true });
  writeFileSync(join(repoDir, 'file_skip', 'ignored.mjs'), `const a ${eq} "${dynTok}";\n`, 'utf8');
  mkdirSync(join(repoDir, 'tests'), { recursive: true });
  writeFileSync(join(repoDir, 'tests', 'exempt.mjs'), `const b ${eq} "${dynTok}";\n`, 'utf8');
  writeFileSync(join(repoDir, '.aptmirrorignore'), 'file_skip/\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add ignored and exempt'], { cwd: repoDir, stdio: 'ignore' });

  // P3-7 direct previewRemoteMirrorSync overLimit + secret_detected telemetry checks
  mkdirSync(join(repoDir, 'z_unexempt'), { recursive: true });
  writeFileSync(join(repoDir, 'z_unexempt', 'leak.mjs'), `const c ${eq} "${dynTok}";\n`, 'utf8');
  resetClaudeSshMirrorBlobCache();
  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: repoDir,
        mirrorRoot: '/remote/mirrors',
        mirrorExcludePatterns: ['extra_glob/'],
        secretScanExemptPaths: ['tests/exempt.mjs'],
      }),
    (err) =>
      err?.code === 'claude_ssh_secret_detected' &&
      err?.excludedByMirrorIgnoreCount === 1 &&
      err?.mirrorIgnoreRuleCount?.file === 1 &&
      err?.mirrorIgnoreRuleCount?.total === 2 &&
      err?.hasSecretScanExemptions === true &&
      Array.isArray(err?.secretScanExemptedFiles) &&
      err.secretScanExemptedFiles.some((x) => x.path === 'tests/exempt.mjs'),
  );
  rmSync(join(repoDir, 'z_unexempt', 'leak.mjs'), { force: true });

  writeFileSync(join(repoDir, 'z_big.bin.txt'), 'a'.repeat(9000), 'utf8');
  resetClaudeSshMirrorBlobCache();
  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: repoDir,
        mirrorRoot: '/remote/mirrors',
        maxBundleBytes: 1024,
        mirrorExcludePatterns: ['extra_glob/'],
        secretScanExemptPaths: ['tests/exempt.mjs'],
      }),
    (err) =>
      err?.code === 'claude_ssh_bundle_too_large' &&
      err?.excludedByMirrorIgnoreCount === 1 &&
      err?.mirrorIgnoreRuleCount?.file === 1 &&
      err?.hasSecretScanExemptions === true &&
      Array.isArray(err?.secretScanExemptedFiles) &&
      err.secretScanExemptedFiles.some((x) => x.path === 'tests/exempt.mjs'),
  );
  rmSync(join(repoDir, 'z_big.bin.txt'), { force: true });

  // P3-7 lightweight thread metadata (mirrorExcludedCount & mirrorHasSecretExemptions) without path list
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeRemoteMirrorHarness(tempRoot);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-p3-meta';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] P3 Meta',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        remoteBinaryPath: '~/.local/bin/claude',
        serialOnly: false,
      },
    },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: {
      ssh: {
        secretScanExemptPaths: ['tests/exempt.mjs'],
      },
    },
  });

  const spawned = [];
  const alivePids = new Set();
  let nextPid = 82001;
  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ args, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      appendClaudeHostEvent(eventsFilePath, {
        type: 'pt.ssh_meta',
        remotePid: 92000 + pid,
        runToken: tokMatch ? tokMatch[1] : `tok_${pid}`,
      });
      const handle = {
        pid,
        finish: (code = 0, sessionId = `sess-p3-${pid}`) => {
          alivePids.delete(pid);
          appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: sessionId });
          appendClaudeHostEvent(eventsFilePath, {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: sessionId,
            result: 'Done',
          });
          return onExit?.({ code, signal: '' });
        },
      };
      spawned.push(handle);
      return handle;
    },
  };

  resetClaudeSshMirrorBlobCache();
  const thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadType: 'review',
    createWorktree: false,
    title: 'P3 Meta Turn 1',
    taskPrompt: 'Inspect',
    claudeDeps,
  });
  assert.equal('secretScanExemptPaths' in (thr.claude?.ssh || {}), false);
  assert.equal(thr.claude?.ssh?.mirrorExcludedCount, 1);
  assert.equal(thr.claude?.ssh?.mirrorHasSecretExemptions, true);
  await spawned[0].finish(0, 'sess-p3-1');
  await new Promise((r) => setTimeout(r, 30));

  await sendThreadMessage({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadId: thr.threadId,
    message: 'Follow up',
    claudeDeps,
  });
  const afterFollowUp = loadRegistry().threads[thr.threadId];
  assert.equal('secretScanExemptPaths' in (afterFollowUp.claude?.ssh || {}), false);
  assert.equal(afterFollowUp.claude?.ssh?.mirrorExcludedCount, 1);
  assert.equal(afterFollowUp.claude?.ssh?.mirrorHasSecretExemptions, true);
  await spawned[1].finish(0, 'sess-p3-2');
  await new Promise((r) => setTimeout(r, 30));

  // P3-8 & P3-7 HTTP checks via sidecar driver with zero real SSH dials
  const sshLogFile = join(tempRoot, 'p3-ssh-invoked.log');
  const mockLs = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const p = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (p.endsWith('/GetWorkspaceUris') || p.endsWith('/GetWorkspaceFolders')) {
        res.end(JSON.stringify({ workspaceUris: [pathToFileURL(repoDir).href] }));
        return;
      }
      res.end('{}');
    });
  });
  await new Promise((resolveStart) => mockLs.listen(0, '127.0.0.1', resolveStart));
  t.after(() => new Promise((resolveClose) => mockLs.close(resolveClose)));
  const lsAddress = `127.0.0.1:${mockLs.address().port}`;

  const sdkStub = join(tempRoot, 'p3-sdk-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response {
  constructor(body, init = {}) { this.body = body; this.init = init; }
  static json(obj, init = {}) { return { body: JSON.stringify(obj), init: { ...init, contentType: 'application/json' } }; }
  static html(txt, init = {}) { return { body: txt, init: { ...init, contentType: 'text/html; charset=utf-8' } }; }
}
export class SidecarApp {
  constructor() { globalThis.__PT_PAGES = []; globalThis.__PT_ROUTES = []; this.pages = globalThis.__PT_PAGES; this.routes = globalThis.__PT_ROUTES; }
  page(path, handler) { this.pages.push({ path, handler }); }
  api(path, handler, method) { this.routes.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
  run() {}
  start() {}
}
`,
    'utf8',
  );
  const cpSpy = join(tempRoot, 'p3-cp-spy.mjs');
  writeFileSync(
    cpSpy,
    `import * as realCp from 'pt-real-cp';
export * from 'pt-real-cp';
import { appendFileSync } from 'node:fs';
const LOG = ${JSON.stringify(sshLogFile)};
const MOCK_SSH = ${JSON.stringify(fakeSsh.toLowerCase())};
export function execFile(file, args, options, callback) {
  if (String(file || '').toLowerCase() === MOCK_SSH) appendFileSync(LOG, 'execFile\\n', 'utf8');
  return realCp.execFile(file, args, options, callback);
}
export function spawn(file, args, options) {
  if (String(file || '').toLowerCase() === MOCK_SSH) appendFileSync(LOG, 'spawn\\n', 'utf8');
  return realCp.spawn(file, args, options);
}
`,
    'utf8',
  );
  const loaderPath = join(tempRoot, 'p3-loader.mjs');
  writeFileSync(
    loaderPath,
    `import { pathToFileURL } from 'node:url';
export async function resolve(specifier, ctx, nextResolve) {
  if (specifier === 'sidecar_sdk') return { url: pathToFileURL(${JSON.stringify(sdkStub)}).href, shortCircuit: true };
  if (specifier === 'pt-real-cp') return { url: 'node:child_process', shortCircuit: true };
  if (specifier === 'node:child_process' && (String(ctx?.parentURL || '').includes('claude-ssh.mjs') || String(ctx?.parentURL || '').includes('claude-ssh-mirror.mjs'))) {
    return { url: pathToFileURL(${JSON.stringify(cpSpy)}).href, shortCircuit: true };
  }
  return nextResolve(specifier, ctx);
}
`,
    'utf8',
  );
  const driverPath = join(tempRoot, 'p3-driver.mjs');
  writeFileSync(
    driverPath,
    `import http from 'node:http';
import { register } from 'node:module';
import { pathToFileURL } from 'node:url';
register(pathToFileURL(${JSON.stringify(loaderPath)}).href);
await import(pathToFileURL(${JSON.stringify(MAIN_MJS_PATH)}).href);
const routes = globalThis.__PT_ROUTES || [];
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const method = String(req.method || 'GET').toUpperCase();
  const route = routes.find((r) => r.path === u.pathname && r.method === method);
  if (!route) { res.statusCode = 404; res.end('{}'); return; }
  let data = Object.fromEntries(u.searchParams.entries());
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) data = { ...data, ...JSON.parse(raw) };
  }
  const out = await route.handler(data, { method, headers: req.headers, url: req.url });
  if (out && typeof out === 'object' && ('body' in out) && ('init' in out)) {
    res.statusCode = Number(out.init?.status) || 200;
    res.setHeader('Content-Type', out.init?.contentType || 'application/json');
    res.end(String(out.body ?? ''));
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(out ?? {}));
});
server.listen(0, '127.0.0.1', () => process.stdout.write(JSON.stringify({ port: server.address().port }) + '\\n'));
`,
    'utf8',
  );
  const child = spawn(process.execPath, [driverPath], {
    cwd: REPO_ROOT,
    env: buildTestChildEnv({
      ANTIGRAVITY_GEMINI_DIR: geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'p3-csrf',
      CLAUDE_CONFIG_DIR: claudeDir,
      HOME: homeDir,
      USERPROFILE: homeDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill(); } catch {} });
  let errTxt = '';
  child.stderr.on('data', (d) => { errTxt += String(d); });
  const port = await new Promise((resolvePort, rejectPort) => {
    let out = '';
    const timer = setTimeout(() => rejectPort(new Error(`Timeout: ${errTxt}`)), 8000);
    child.stdout.on('data', (c) => {
      out += String(c);
      const nl = out.indexOf('\n');
      if (nl >= 0) { clearTimeout(timer); resolvePort(JSON.parse(out.slice(0, nl)).port); }
    });
  });

  // P3-8: GET /api/settings_save and /api/settings_save_get carrying secretScanExemptPaths -> 405
  for (const getPath of [
    `/api/settings_save?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&secretScanExemptPaths=${encodeURIComponent('["tests/exempt.mjs"]')}`,
    `/api/settings_save_get?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&claude=${encodeURIComponent(JSON.stringify({ ssh: { secretScanExemptPaths: ['tests/exempt.mjs'] } }))}`,
  ]) {
    const getRes = await fetch(`http://127.0.0.1:${port}${getPath}`);
    const getJson = await getRes.json();
    assert.equal(getRes.status, 405);
    assert.equal(getJson.ok, false);
    assert.equal(getJson.statusCode, 405);
    assert.equal(getJson.errorCode, 'method_not_allowed');
  }

  // P3-7 over HTTP POST /api/claude_ssh_preview (secret_detected & overLimit branches)
  writeFileSync(join(repoDir, 'z_unexempt_http.mjs'), `const leak ${eq} "${dynTok}";\n`, 'utf8');
  const prevSecretRes = await fetch(`http://127.0.0.1:${port}/api/claude_ssh_preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceKey: scopeKey, workspacePath: repoDir, coordinatorId: coordId }),
  });
  const prevSecretJson = await prevSecretRes.json();
  assert.equal(prevSecretJson.ok, false);
  assert.equal(prevSecretJson.statusCode, 400);
  assert.equal(prevSecretJson.errorCode, 'claude_ssh_secret_detected');
  assert.equal(prevSecretJson.excludedByMirrorIgnoreCount, 1);
  assert.equal(prevSecretJson.mirrorIgnoreRuleCount?.file, 1);
  assert.equal(prevSecretJson.hasSecretScanExemptions, true);
  assert.ok(prevSecretJson.secretScanExemptedFiles.some((x) => x.path === 'tests/exempt.mjs'));
  rmSync(join(repoDir, 'z_unexempt_http.mjs'), { force: true });

  // overLimit HTTP branch (set maxBundleBytes: 1048576 and write >8x text budget file)
  const limitSaveRes = await fetch(`http://127.0.0.1:${port}/api/settings_save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: { ssh: { maxBundleBytes: 1048576 } },
    }),
  });
  assert.equal((await limitSaveRes.json()).ok, true);
  writeFileSync(join(repoDir, 'z_over_9mb.txt'), Buffer.alloc(9 * 1024 * 1024, 0x61));
  const prevLimitRes = await fetch(`http://127.0.0.1:${port}/api/claude_ssh_preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceKey: scopeKey, workspacePath: repoDir, coordinatorId: coordId }),
  });
  const prevLimitJson = await prevLimitRes.json();
  assert.equal(prevLimitJson.ok, true);
  assert.equal(prevLimitJson.overLimit, true);
  assert.equal(prevLimitJson.excludedByMirrorIgnoreCount, 1);
  assert.equal(prevLimitJson.mirrorIgnoreRuleCount?.file, 1);
  assert.equal(prevLimitJson.hasSecretScanExemptions, true);
  assert.ok(prevLimitJson.secretScanExemptedFiles.some((x) => x.path === 'tests/exempt.mjs'));
  assert.equal(existsSync(sshLogFile), false, 'P3 HTTP tests must trigger 0 SSH dials');
});
