import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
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
import vm from 'node:vm';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb } from '../lib/db.mjs';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { appendClaudeHostEvent, resetClaudeEventsCache } from '../lib/engines/claude-events.mjs';
import {
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES,
  normalizeClaudeSshConfig,
  resetClaudeSshProbeCache,
  validateClaudeSshConfigPatch,
  validateClaudeSshMirrorContentSecretScanMode,
} from '../lib/engines/claude-ssh.mjs';
import {
  previewRemoteMirrorSync,
  resetClaudeSshMirrorBlobCache,
  syncRemoteMirror,
} from '../lib/engines/claude-ssh-mirror.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  dispatchThread,
  getEffectiveSettings,
  loadRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars/threads/main.mjs');
const APP_JS_PATH = join(REPO_ROOT, 'sidecars/threads/app.js');

function buildDynToken() {
  return ['ghp', ['A1b2C3d4', 'E5f6G7h8', 'I9j0K1l2', 'M3n4'].join('')].join('_');
}

function buildDynJwt() {
  const hdr = ['eyJ', 'hbGciOi', 'JIUzI1', 'NiJ9'].join('');
  const pay = ['eyJ', 'zdWIiOi', 'IxMjM0NT', 'Y3ODkwIn0'].join('');
  const sig = ['SflKxwRJ', 'SMeKKF2Q', 'T4fwpMeJf', '36POk6yJV', '_adQssw5c'].join('');
  return [hdr, pay, sig].join('.');
}

function buildDynAssignSecret() {
  const eq = '=';
  const val = ['Kx9mPq2w', 'Rz8vTn4b', 'Yc6jLh0d', 'Fs7gAe1X'].join('');
  return `const apiKey ${eq} "${val}";`;
}

function unwrapExecShC(wrappedCmd) {
  if (typeof wrappedCmd === 'string' && wrappedCmd.startsWith("exec /bin/sh -c '") && wrappedCmd.endsWith("'")) {
    return wrappedCmd.slice("exec /bin/sh -c '".length, -1).replace(/'\\''/g, "'");
  }
  return String(wrappedCmd || '');
}

function makeEnv(t, prefix = 'pt-mirror-content-scan-') {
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
  writeFileSync(join(repoDir, 'README.md'), '# Content Scan Repo\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'clean.mjs'), 'export const ok = true;\n', 'utf8');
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

function extractBalancedFn(source, fnName) {
  const asyncIdx = source.indexOf(`async function ${fnName}(`);
  const syncIdx = source.indexOf(`function ${fnName}(`);
  const start = asyncIdx >= 0 && (syncIdx < 0 || asyncIdx < syncIdx) ? asyncIdx : syncIdx;
  if (start < 0) throw new Error(`Function not found: ${fnName}`);
  const parenStart = source.indexOf('(', start);
  let pDepth = 0;
  let paramsEnd = parenStart;
  for (let i = parenStart; i < source.length; i++) {
    const ch = source[i];
    if (ch === '(') pDepth++;
    else if (ch === ')') {
      pDepth--;
      if (pDepth === 0) {
        paramsEnd = i;
        break;
      }
    }
  }
  const braceStart = source.indexOf('{', paramsEnd);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTpl = false;
  let inLineComment = false;
  let inBlockComment = false;
  let esc = false;
  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1] || '';
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (esc) {
      esc = false;
      continue;
    }
    if ((inSingle || inDouble || inTpl) && ch === '\\') {
      esc = true;
      continue;
    }
    if (!inSingle && !inDouble && !inTpl) {
      if (ch === '/' && next === '/') {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
    }
    if (!inDouble && !inTpl && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inTpl && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '`') {
      inTpl = !inTpl;
      continue;
    }
    if (inSingle || inDouble || inTpl) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for ${fnName}`);
}

test('Issue #84 contracts: fail-closed mirrorContentSecretScanMode validation, scope inheritance/override, tamper defense & local-only boundary', async (t) => {
  const env = makeEnv(t, 'pt-scan-toggle-cfg-');
  const selfSrc = readFileSync(new URL(import.meta.url), 'utf8');
  assert.equal(selfSrc.includes('\r'), false, 'New test file must use strict LF');
  assert.equal(selfSrc.includes('\u00B7'), false, 'New test file must not contain U+00B7');

  assert.deepEqual([...CLAUDE_SSH_MIRROR_CONTENT_SECRET_SCAN_MODES].sort(), ['off', 'strict']);
  assert.equal(CLAUDE_SSH_DEFAULTS.mirrorContentSecretScanMode, 'strict');

  // Direct validator checks (global forbids null/undefined/empty/booleans/invalid; project allows null|'strict'|'off')
  assert.equal(
    validateClaudeSshMirrorContentSecretScanMode('strict', { isProjectOverride: false, allowNull: false }),
    'strict',
  );
  assert.equal(
    validateClaudeSshMirrorContentSecretScanMode('off', { isProjectOverride: false, allowNull: false }),
    'off',
  );
  assert.equal(
    validateClaudeSshMirrorContentSecretScanMode(null, { isProjectOverride: true, allowNull: true }),
    null,
  );
  assert.throws(
    () => validateClaudeSshMirrorContentSecretScanMode('', { isProjectOverride: true, allowNull: true }),
    (err) => err?.statusCode === 400 && err?.code === 'invalid_claude_ssh_mirror_content_scan_mode',
  );
  for (const badGlobal of [null, '', 'permissive', 'disabled', true, false, 0, 1, [], {}]) {
    assert.throws(
      () => validateClaudeSshMirrorContentSecretScanMode(badGlobal, { isProjectOverride: false, allowNull: false }),
      (err) => err?.statusCode === 400 && err?.code === 'invalid_claude_ssh_mirror_content_scan_mode',
      `Expected global failure for ${JSON.stringify(badGlobal)}`,
    );

    const patchRes = validateClaudeSshConfigPatch({ mirrorContentSecretScanMode: badGlobal }, { isProjectOverride: false });
    assert.equal(patchRes.ok, false);
    assert.equal(patchRes.errorCode, 'invalid_claude_ssh_mirror_content_scan_mode');
  }
  for (const badProj of ['unknown', true, false, 123, [], {}]) {
    assert.throws(
      () => validateClaudeSshMirrorContentSecretScanMode(badProj, { isProjectOverride: true, allowNull: true }),
      (err) => err?.statusCode === 400 && err?.code === 'invalid_claude_ssh_mirror_content_scan_mode',
      `Expected project failure for ${JSON.stringify(badProj)}`,
    );
  }

  // Tampered disk JSON normalization fails closed to 'strict' (global) or omitted (project)
  for (const bogus of ['off_ish', 'none', true, 123, [], {}]) {
    const normGlobal = normalizeClaudeSshConfig({ mirrorContentSecretScanMode: bogus }, { isProjectOverride: false });
    assert.equal(normGlobal.mirrorContentSecretScanMode, 'strict');
    const normProj = normalizeClaudeSshConfig({ mirrorContentSecretScanMode: bogus }, { isProjectOverride: true });
    assert.equal('mirrorContentSecretScanMode' in normProj, false);
  }
  const normGlobalOff = normalizeClaudeSshConfig({ mirrorContentSecretScanMode: 'off' }, { isProjectOverride: false });
  assert.equal(normGlobalOff.mirrorContentSecretScanMode, 'off');

  // Store persistence, effective inheritance, project override, and HTTP 400 preservation
  const repoDir = join(env.tempRoot, 'scope-repo');
  initGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);

  const effDefault = await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: repoDir, fast: true });
  assert.equal(effDefault.claude.ssh.mirrorContentSecretScanMode, 'strict');

  const savedGlobalOff = saveSettings({
    scope: 'global',
    claude: {
      transport: 'ssh',
      ssh: { mode: 'remote_mirror', host: 'work-vm', mirrorRoot: '~/.apt-mirrors', mirrorContentSecretScanMode: 'off' },
    },
  });
  assert.equal(savedGlobalOff.claude.ssh.mirrorContentSecretScanMode, 'off');
  assert.equal((await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: repoDir, fast: true })).claude.ssh.mirrorContentSecretScanMode, 'off');

  // Project 'strict' explicitly overrides global 'off'
  const savedProjStrict = saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorContentSecretScanMode: 'strict' } },
  });
  assert.equal(savedProjStrict.projects[scopeKey].claude.ssh.mirrorContentSecretScanMode, 'strict');
  assert.equal((await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: repoDir, fast: true })).claude.ssh.mirrorContentSecretScanMode, 'strict');

  // Invalid save must fail-closed with 400 without corrupting prior 'strict' project setting
  assert.throws(
    () =>
      saveSettings({
        scope: 'project',
        workspaceKey: scopeKey,
        claude: { ssh: { mirrorContentSecretScanMode: 'relax' } },
      }),
    (err) => err?.statusCode === 400 && err?.code === 'invalid_claude_ssh_mirror_content_scan_mode',
  );
  assert.equal((await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: repoDir, fast: true })).claude.ssh.mirrorContentSecretScanMode, 'strict');

  // Project null clears override and reverts to global ('off')
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorContentSecretScanMode: null } },
  });
  assert.equal((await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: repoDir, fast: true })).claude.ssh.mirrorContentSecretScanMode, 'off');

  // Repository-controlled files (.aptmirrorignore or in-repo .apt/settings.json) can NEVER turn scanning off
  const settingsJsonPath = join(env.stateDir, 'settings.json');
  assert.equal(existsSync(settingsJsonPath), true);
  writeFileSync(
    join(repoDir, '.aptmirrorignore'),
    'mirrorContentSecretScanMode=off\nmirrorContentSecretScanMode: off\n',
    'utf8',
  );
  mkdirSync(join(repoDir, '.apt'), { recursive: true });
  writeFileSync(
    join(repoDir, '.apt', 'settings.json'),
    JSON.stringify({ global: { claude: { ssh: { mirrorContentSecretScanMode: 'off' } } } }),
    'utf8',
  );
  saveSettings({ scope: 'global', claude: { ssh: { mirrorContentSecretScanMode: 'strict' } } });
  assert.equal((await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: repoDir, fast: true })).claude.ssh.mirrorContentSecretScanMode, 'strict');
});

test('Issue #84 remote_mirror boundary: off skips source content scan while enforcing .env/keys/locks/symlink/binary/LayerA/size/prompt & stdin_review', async (t) => {
  const env = makeEnv(t, 'pt-scan-toggle-boundary-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);
  const repoDir = join(env.tempRoot, 'boundary-repo');
  initGitRepo(repoDir);

  const dynTok = buildDynToken();
  const dynJwt = buildDynJwt();
  const dynAssign = buildDynAssignSecret();

  mkdirSync(join(repoDir, 'certs'), { recursive: true });
  mkdirSync(join(repoDir, 'keys'), { recursive: true });
  mkdirSync(join(repoDir, 'ignored_dir'), { recursive: true });
  mkdirSync(join(repoDir, 'assets'), { recursive: true });
  writeFileSync(join(repoDir, '.aptmirrorignore'), 'ignored_dir/\n', 'utf8');
  writeFileSync(
    join(repoDir, 'src', 'has-secret.mjs'),
    `export const tok = "${dynTok}";\nexport const jwt = "${dynJwt}";\n${dynAssign}\n`,
    'utf8',
  );
  writeFileSync(join(repoDir, '.env'), `TOKEN=${dynTok}\n`, 'utf8');
  writeFileSync(join(repoDir, '.env.local'), `SECRET=${dynJwt}\n`, 'utf8');
  writeFileSync(join(repoDir, 'certs', 'server.pem'), `PEM=${dynTok}\n`, 'utf8');
  writeFileSync(join(repoDir, 'keys', 'id_rsa'), `RSA=${dynTok}\n`, 'utf8');
  writeFileSync(join(repoDir, 'package-lock.json'), `{"token":"${dynTok}"}\n`, 'utf8');
  writeFileSync(join(repoDir, 'ignored_dir', 'secret.js'), `const x = "${dynTok}";\n`, 'utf8');
  writeFileSync(join(repoDir, 'assets', 'icon.png'), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(dynTok)]));
  try {
    symlinkSync(join(repoDir, '.env'), join(repoDir, 'src', 'env-link.txt'));
  } catch {
    // Windows without Developer Mode may forbid symlink creation; binary/path exclusions still run
  }
  writeFileSync(join(repoDir, 'src', 'size-pad.txt'), `${'a'.repeat(1200)}\n`, 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add mixed files'], { cwd: repoDir, stdio: 'ignore' });
  // Also add an untracked/dirty file with dynamic secret so includedFiles (dirty delta) & treeFileCount are both tested
  writeFileSync(join(repoDir, 'src', 'dirty-secret.mjs'), `export const dTok = "${dynTok}";\n`, 'utf8');

  // 1. Strict mode rejects source content secret BEFORE SSH
  resetClaudeSshMirrorBlobCache();
  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: repoDir,
        mirrorRoot: harness.remotePosixRoot,
        mirrorContentSecretScanMode: 'strict',
        mirrorExcludePatterns: ['*.log'],
      }),
    (err) => err?.code === 'claude_ssh_secret_detected' && err?.contentSecretScanDisabled === false,
  );
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-strict-reject',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoDir,
        mirrorContentSecretScanMode: 'strict',
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err?.code === 'claude_ssh_secret_detected' && err?.contentSecretScanDisabled === false,
  );
  assert.equal(harness.state.queryCalls, 0);
  assert.equal(harness.state.applyCalls, 0);

  // 2. 'off' skips source content scan and packs cleanly while STILL excluding .env/keys/locks/binary/LayerA
  const prevOff = await previewRemoteMirrorSync({
    repoRoot: repoDir,
    mirrorRoot: harness.remotePosixRoot,
    mirrorContentSecretScanMode: 'off',
    mirrorExcludePatterns: ['*.log'],
  });
  assert.equal(prevOff.ok, true);
  assert.equal(prevOff.contentSecretScanDisabled, true);
  assert.equal(prevOff.hasSecretScanExemptions, false);
  assert.ok(prevOff.treeFileCount >= 3);
  assert.ok(prevOff.includedFiles.includes('src/dirty-secret.mjs'));
  for (const mustExclude of ['.env', '.env.local', 'certs/server.pem', 'keys/id_rsa', 'package-lock.json', 'ignored_dir/secret.js', 'assets/icon.png']) {
    assert.equal(prevOff.includedFiles.includes(mustExclude), false, `Must exclude sensitive/layerA/binary path ${mustExclude}`);
    assert.ok(prevOff.skippedFiles.some((f) => f.path === mustExclude), `Skipped list should record ${mustExclude}`);
  }
  assert.equal(prevOff.excludedByMirrorIgnoreCount >= 1, true);

  // 3. Task prompt containing dynamic secret is STILL rejected even in 'off' mode
  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: repoDir,
        mirrorRoot: harness.remotePosixRoot,
        mirrorContentSecretScanMode: 'off',
        taskPrompt: `Please inspect ${dynTok}`,
      }),
    (err) => err?.code === 'claude_ssh_secret_detected' && err?.findings?.[0]?.path === '<prompt>',
  );

  // 4. maxBundleBytes size guard STILL enforced even in 'off' mode (preview overLimit + syncRemoteMirror fail-closed before SSH)
  const prevLimitOff = await previewRemoteMirrorSync({
    repoRoot: repoDir,
    mirrorRoot: harness.remotePosixRoot,
    mirrorContentSecretScanMode: 'off',
    maxBundleBytes: 1024,
  });
  assert.equal(prevLimitOff.ok, true);
  assert.equal(prevLimitOff.overLimit, true);
  assert.equal(prevLimitOff.contentSecretScanDisabled, true);

  writeFileSync(join(repoDir, 'src', 'dirty-big.txt'), Buffer.alloc(9 * 1024, 0x62));
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-off-limit',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoDir,
        mirrorContentSecretScanMode: 'off',
        maxBundleBytes: 1024,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err?.code === 'claude_ssh_bundle_too_large' && err?.contentSecretScanDisabled === true,
  );
  assert.equal(harness.state.applyCalls, 0);
  rmSync(join(repoDir, 'src', 'dirty-big.txt'), { force: true });

  // 5. syncRemoteMirror succeeds in 'off' mode and materializes snapshot excluding .env/keys/etc.
  const synced = await syncRemoteMirror({
    threadId: 'thr-off-ok',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoDir,
    mirrorContentSecretScanMode: 'off',
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(synced.ok, true);
  assert.equal(synced.contentSecretScanDisabled, true);
  assert.equal(harness.state.applyCalls, 1);

  const snapRepoHash = synced.repoHash;
  const snapName = String(synced.mirrorSnapshotDir || '').split('/').filter(Boolean).pop();
  const snapDir = join(harness.remoteMirrorDiskRoot, 'snapshots', snapRepoHash, snapName);
  assert.equal(existsSync(join(snapDir, 'src', 'has-secret.mjs')), true);
  assert.equal(existsSync(join(snapDir, 'src', 'dirty-secret.mjs')), true);
  assert.equal(existsSync(join(snapDir, '.env')), false);
  assert.equal(existsSync(join(snapDir, 'certs', 'server.pem')), false);
  assert.equal(existsSync(join(snapDir, 'keys', 'id_rsa')), false);
  assert.equal(existsSync(join(snapDir, 'ignored_dir', 'secret.js')), false);
  assert.equal(existsSync(join(snapDir, 'assets', 'icon.png')), false);

  // 6. stdin_review is completely unaffected even when mirrorContentSecretScanMode is saved as 'off'
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-stdin-isolation';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Stdin Isolation',
    directiveVersion: 25,
  };
  saveRegistry(reg);
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'stdin_review',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorContentSecretScanMode: 'off',
      },
    },
  });
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: coordId,
        threadType: 'review',
        createWorktree: false,
        title: 'Stdin must still scan',
        taskPrompt: 'Inspect',
        reviewContext: { mode: 'files', files: ['src/has-secret.mjs'] },
      }),
    (err) => err?.code === 'claude_ssh_secret_detected',
  );
});

test('Issue #84 anti-cache-poisoning & live Turn 2 re-enable enforcement across dispatchThread / sendThreadMessage', async (t) => {
  const env = makeEnv(t, 'pt-scan-anti-poison-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);
  const repoDir = join(env.tempRoot, 'poison-repo');
  initGitRepo(repoDir);

  const dynTok = buildDynToken();
  writeFileSync(join(repoDir, 'src', 'token.mjs'), `export const t = "${dynTok}";\n`, 'utf8');
  execFileSync('git', ['add', 'src/token.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add committed token'], { cwd: repoDir, stdio: 'ignore' });
  const blobOidBefore = execFileSync('git', ['rev-parse', 'HEAD:src/token.mjs'], { cwd: repoDir, encoding: 'utf8' }).trim();

  // Step 1: Preview & sync while 'off' (SAME OID must NOT enter scannedCleanBlobCache as clean)
  resetClaudeSshMirrorBlobCache();
  const prevOff = await previewRemoteMirrorSync({
    repoRoot: repoDir,
    mirrorRoot: harness.remotePosixRoot,
    mirrorContentSecretScanMode: 'off',
  });
  assert.equal(prevOff.ok, true);
  assert.equal(prevOff.contentSecretScanDisabled, true);

  const syncOff = await syncRemoteMirror({
    threadId: 'thr-poison-direct',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoDir,
    mirrorContentSecretScanMode: 'off',
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncOff.ok, true);

  // Step 2: Switch immediately back to 'strict' WITHOUT touching file OID or clearing cache -> MUST fail closed
  const blobOidAfter = execFileSync('git', ['rev-parse', 'HEAD:src/token.mjs'], { cwd: repoDir, encoding: 'utf8' }).trim();
  assert.equal(blobOidAfter, blobOidBefore);

  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: repoDir,
        mirrorRoot: harness.remotePosixRoot,
        mirrorContentSecretScanMode: 'strict',
      }),
    (err) => err?.code === 'claude_ssh_secret_detected' && err?.findings?.[0]?.path === 'src/token.mjs',
  );
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-poison-direct',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoDir,
        mirrorContentSecretScanMode: 'strict',
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err?.code === 'claude_ssh_secret_detected' && err?.findings?.[0]?.path === 'src/token.mjs',
  );

  // Step 3: Multi-turn dispatchThread('off') -> hot switch disk settings to 'strict' -> Turn 2 rejects without OID change -> clean repo succeeds & updates thread flag
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-poison-turns';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Poison Turns',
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
        mirrorContentSecretScanMode: 'off',
      },
    },
  });

  const spawned = [];
  const alivePids = new Set();
  let nextPid = 91001;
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
        remotePid: 95000 + pid,
        runToken: tokMatch ? tokMatch[1] : `tok_${pid}`,
      });
      const handle = {
        pid,
        finish: (code = 0, sessionId = `sess-scan-${pid}`) => {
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
  const thr1 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadType: 'review',
    createWorktree: false,
    title: 'Turn 1 Off',
    taskPrompt: 'Review safely',
    claudeDeps,
  });
  assert.equal(thr1.claude?.ssh?.mirrorContentSecretScanDisabled, true);
  assert.equal(JSON.stringify(thr1.claude?.ssh || {}).includes(dynTok), false);
  await spawned[0].finish(0, 'sess-scan-1');
  await new Promise((r) => setTimeout(r, 30));

  // Mutate disk settings back to 'strict' (and verify same-thread Turn 2 live-reloads settings and rejects exact same blob OID)
  const backStrict = saveSettings({
    scope: 'global',
    claude: { ssh: { mirrorContentSecretScanMode: 'strict' } },
  });
  assert.equal(backStrict.claude.ssh.mirrorContentSecretScanMode, 'strict');
  const queriesBefore = harness.state.queryCalls;
  const appliesBefore = harness.state.applyCalls;

  await assert.rejects(
    () =>
      sendThreadMessage({
        workspacePath: repoDir,
        coordinatorId: coordId,
        threadId: thr1.threadId,
        message: 'Turn 2 while strict restored',
        claudeDeps,
      }),
    (err) => err?.code === 'claude_ssh_secret_detected' && err?.findings?.[0]?.path === 'src/token.mjs',
  );
  assert.equal(harness.state.queryCalls, queriesBefore);
  assert.equal(harness.state.applyCalls, appliesBefore);

  // Clean secret in repo and retry Turn 2 -> succeeds & updates mirrorContentSecretScanDisabled to false
  writeFileSync(join(repoDir, 'src', 'token.mjs'), 'export const t = "placeholder";\n', 'utf8');
  execFileSync('git', ['add', 'src/token.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'remove secret'], { cwd: repoDir, stdio: 'ignore' });

  await sendThreadMessage({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadId: thr1.threadId,
    message: 'Turn 2 after cleanup',
    claudeDeps,
  });
  const updated = loadRegistry().threads[thr1.threadId];
  assert.equal(updated.claude?.ssh?.mirrorContentSecretScanDisabled, false);
  await spawned[1].finish(0, 'sess-scan-2');
});

test('Issue #84 Sidecar HTTP contracts: GET 405 guard on settings_save(_get), POST 400 invalid mode, and preview contentSecretScanDisabled with 0 SSH dials', async (t) => {
  const env = makeEnv(t, 'pt-scan-http-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const repoDir = join(env.tempRoot, 'http-repo');
  initGitRepo(repoDir);
  const dynTok = buildDynToken();
  writeFileSync(join(repoDir, 'src', 'leak.mjs'), `export const k = "${dynTok}";\n`, 'utf8');
  execFileSync('git', ['add', 'src/leak.mjs'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add leak'], { cwd: repoDir, stdio: 'ignore' });

  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-http-84';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] HTTP 84',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  const sshLogFile = join(env.tempRoot, 'http-84-ssh.log');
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
  await new Promise((r) => mockLs.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => mockLs.close(r)));
  const lsAddress = `127.0.0.1:${mockLs.address().port}`;

  const sdkStub = join(env.tempRoot, 'http-84-sdk.mjs');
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
  const cpSpy = join(env.tempRoot, 'http-84-cp-spy.mjs');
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
  const loaderPath = join(env.tempRoot, 'http-84-loader.mjs');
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
  const driverPath = join(env.tempRoot, 'http-84-driver.mjs');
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
      ANTIGRAVITY_GEMINI_DIR: env.geminiDir,
      ANTIGRAVITY_APP_DATA_DIR: env.appDataDir,
      ANTIGRAVITY_LS_ADDRESS: lsAddress,
      ANTIGRAVITY_CSRF_TOKEN: 'http-84-csrf',
      CLAUDE_CONFIG_DIR: env.claudeDir,
      HOME: env.homeDir,
      USERPROFILE: env.homeDir,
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

  // 1. All GET /api/settings_save(_get) forms carrying mirrorContentSecretScanMode return real HTTP 405
  for (const getPath of [
    `/api/settings_save?scope=global&mirrorContentSecretScanMode=off`,
    `/api/settings_save_get?scope=global&ssh=${encodeURIComponent(JSON.stringify({ mirrorContentSecretScanMode: 'off' }))}`,
    `/api/settings_save?scope=project&workspaceKey=${encodeURIComponent(scopeKey)}&claude=${encodeURIComponent(JSON.stringify({ ssh: { mirrorContentSecretScanMode: 'off' } }))}`,
    `/api/settings_save_get?scope=global&claude[ssh][mirrorContentSecretScanMode]=off`,
  ]) {
    const res = await fetch(`http://127.0.0.1:${port}${getPath}`);
    const body = await res.json();
    assert.equal(res.status, 405, `Expected HTTP 405 for GET ${getPath}`);
    assert.equal(body.ok, false);
    assert.equal(body.statusCode, 405);
    assert.equal(body.errorCode, 'method_not_allowed');
  }

  // 2. POST invalid value fails with HTTP 400 invalid_claude_ssh_mirror_content_scan_mode
  const badPost = await fetch(`http://127.0.0.1:${port}/api/settings_save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: {
        transport: 'ssh',
        ssh: { mode: 'remote_mirror', host: 'work-vm', sshBinaryPath: fakeSsh, mirrorRoot: '~/.apt-mirrors', mirrorContentSecretScanMode: 'relaxed' },
      },
    }),
  });
  const badJson = await badPost.json();
  assert.equal(badJson.ok, false);
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.errorCode, 'invalid_claude_ssh_mirror_content_scan_mode');

  // 3. Valid POST global 'off' -> POST /api/claude_ssh_preview returns ok + contentSecretScanDisabled: true (and 0 raw secrets)
  const saveOff = await fetch(`http://127.0.0.1:${port}/api/settings_save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
      claude: {
        transport: 'ssh',
        ssh: { mode: 'remote_mirror', host: 'work-vm', sshBinaryPath: fakeSsh, mirrorRoot: '~/.apt-mirrors', mirrorContentSecretScanMode: 'off' },
      },
    }),
  });
  const saveOffJson = await saveOff.json();
  assert.equal(saveOff.status, 200);
  assert.equal(saveOffJson.ok, true);
  assert.equal(saveOffJson.serverInfo.apiRevision, 41);
  assert.equal(saveOffJson.serverInfo.capabilities.includes('claude_ssh_mirror_content_scan_toggle'), true);
  assert.equal(saveOffJson.effective.claude.ssh.mirrorContentSecretScanMode, 'off');

  const prevOffRes = await fetch(`http://127.0.0.1:${port}/api/claude_ssh_preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceKey: scopeKey, workspacePath: repoDir, coordinatorId: coordId, reviewContext: { mode: 'prompt_only' } }),
  });
  const prevOffJson = await prevOffRes.json();
  assert.equal(prevOffJson.ok, true);
  assert.equal(prevOffJson.contentSecretScanDisabled, true);
  assert.equal(JSON.stringify(prevOffJson).includes(dynTok), false);

  // 4. Project override back to 'strict' -> preview rejects immediately with 400 and contentSecretScanDisabled: false
  const saveProjStrict = await fetch(`http://127.0.0.1:${port}/api/settings_save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope: 'project',
      section: 'claude',
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
      claude: { ssh: { mirrorContentSecretScanMode: 'strict' } },
    }),
  });
  assert.equal((await saveProjStrict.json()).effective.claude.ssh.mirrorContentSecretScanMode, 'strict');

  const prevStrictRes = await fetch(`http://127.0.0.1:${port}/api/claude_ssh_preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workspaceKey: scopeKey, workspacePath: repoDir, coordinatorId: coordId, reviewContext: { mode: 'prompt_only' } }),
  });
  const prevStrictJson = await prevStrictRes.json();
  assert.equal(prevStrictJson.ok, false);
  assert.equal(prevStrictJson.statusCode, 400);
  assert.equal(prevStrictJson.errorCode, 'claude_ssh_secret_detected');
  assert.equal(prevStrictJson.contentSecretScanDisabled, false);
  assert.equal(existsSync(sshLogFile), false, 'HTTP tests must perform 0 SSH calls');
});

test('Issue #84 Frontend UI VM: Engines tab toggle (Global 2-way / Project 3-way), cap gate, risk warnings, dirty tab indicator, save/reset & dispatch preview banner', async () => {
  const appJs = readFileSync(APP_JS_PATH, 'utf8');
  const i18nStart = appJs.indexOf('const I18N = {');
  const i18nEnd = appJs.indexOf('let curLocale =', i18nStart);
  const maxMapMatch = appJs.match(/const MAX_CLAUDE_SSH_PATH_MAPPINGS = \d+;/);
  const mirrorLimMatch = appJs.match(/const CLAUDE_SSH_MIRROR_LIMITS = \{[\s\S]*?\};/);

  const byId = new Map();
  const makeEl = (id, tag = 'div') => {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
      id,
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      value: '',
      placeholder: '',
      textContent: '',
      innerHTML: '',
      title: '',
      dataset: {},
      className: '',
      classList: {
        add(c) { classes.add(c); el.className = [...classes].join(' '); },
        remove(c) { classes.delete(c); el.className = [...classes].join(' '); },
        toggle(c, f) {
          if (f === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (f) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
          el.className = [...classes].join(' ');
        },
        contains(c) { return classes.has(c); },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(ev, fn) {
        const list = listeners.get(ev) || [];
        list.push(fn);
        listeners.set(ev, list);
      },
      trigger(ev) {
        for (const fn of listeners.get(ev) || []) fn({ target: el });
      },
      click() { el.trigger('click'); },
    };
    byId.set(id, el);
    return el;
  };

  for (const [id, tag] of [
    ['settings-card-claude', 'div'],
    ['claude-settings-err', 'div'],
    ['btn-claude-save', 'button'],
    ['btn-claude-reset', 'button'],
    ['btn-settings-save', 'button'],
    ['btn-settings-reset', 'button'],
    ['claude-transport-group', 'div'],
    ['claude-binary-row', 'div'],
    ['claude-ssh-section', 'div'],
    ['claude-ssh-local-bin-row', 'div'],
    ['claude-ssh-stdin-section', 'div'],
    ['claude-ssh-mirror-section', 'div'],
    ['claude-ssh-remote-section', 'div'],
    ['claude-ssh-serial-row', 'div'],
    ['claude-ssh-mirror-exclude-row', 'div'],
    ['claude-ssh-secret-exempt-row', 'div'],
    ['claude-ssh-content-scan-row', 'div'],
    ['lbl-set-claude-ssh-content-scan', 'span'],
    ['val-claude-ssh-content-scan-badge', 'span'],
    ['set-claude-ssh-content-scan-seg', 'div'],
    ['btn-claude-ssh-content-scan-inherit', 'button'],
    ['btn-claude-ssh-content-scan-strict', 'button'],
    ['btn-claude-ssh-content-scan-off', 'button'],
    ['desc-set-claude-ssh-content-scan', 'div'],
    ['warn-set-claude-ssh-content-scan', 'div'],
    ['set-claude-ssh-host', 'input'],
    ['set-claude-ssh-port', 'input'],
    ['set-claude-ssh-remote-bin', 'input'],
    ['set-claude-ssh-timeout', 'input'],
    ['set-claude-ssh-bin', 'input'],
    ['set-claude-ssh-remote-cwd', 'input'],
    ['set-claude-ssh-max-payload', 'input'],
    ['set-claude-ssh-mirror-root', 'input'],
    ['set-claude-ssh-max-bundle-mb', 'input'],
    ['set-claude-ssh-snapshot-ttl', 'input'],
    ['set-claude-ssh-max-snapshots', 'input'],
    ['set-claude-ssh-mirror-exclude', 'textarea'],
    ['set-claude-ssh-secret-exempt', 'textarea'],
    ['set-claude-binary', 'input'],
    ['set-claude-default-model', 'select'],
    ['set-claude-default-effort', 'select'],
    ['set-claude-custom-model', 'input'],
    ['f-claude-ssh-hint', 'div'],
    ['f-claude-ssh-remote-hint', 'div'],
    ['f-claude-ssh-context-box', 'div'],
    ['f-claude-ssh-mirror-target-row', 'div'],
    ['f-claude-ssh-mirror-target', 'select'],
    ['f-claude-ssh-mirror-target-hint', 'div'],
    ['f-claude-ssh-ctx-mode-row', 'div'],
    ['f-claude-ssh-ctx-mode', 'select'],
    ['f-claude-ssh-range-row', 'div'],
    ['f-claude-ssh-range', 'input'],
    ['f-claude-ssh-files-row', 'div'],
    ['f-claude-ssh-files', 'textarea'],
    ['f-claude-ssh-block-alert', 'div'],
    ['btn-claude-ssh-preview', 'button'],
    ['f-claude-ssh-preview-meta', 'span'],
    ['f-claude-ssh-content-scan-alert', 'div'],
    ['claude-ssh-preview-result', 'div'],
    ['btn-submit-dispatch', 'button'],
    ['f-prompt', 'textarea'],
    ['f-branch', 'input'],
    ['settings-tabs', 'div'],
    ['tab-settings-models', 'button'],
    ['tab-settings-engines', 'button'],
    ['tab-settings-automation', 'button'],
    ['tab-settings-general', 'button'],
    ['settings-panel-models', 'div'],
    ['settings-panel-engines', 'div'],
    ['settings-panel-automation', 'div'],
    ['settings-panel-general', 'div'],
    ['lbl-tab-settings-models', 'span'],
    ['lbl-tab-settings-engines', 'span'],
    ['lbl-tab-settings-automation', 'span'],
    ['lbl-tab-settings-general', 'span'],
    ['dot-tab-settings-models', 'span'],
    ['dot-tab-settings-engines', 'span'],
    ['dot-tab-settings-automation', 'span'],
    ['dot-tab-settings-general', 'span'],
    ['settings-scope-general-note', 'div'],
  ]) {
    makeEl(id, tag);
  }

  byId.get('set-claude-ssh-host').value = 'work-vm';
  byId.get('set-claude-ssh-mirror-root').value = '~/.apt-mirrors';
  byId.get('set-claude-ssh-max-bundle-mb').value = '50';
  byId.get('set-claude-ssh-snapshot-ttl').value = '24';
  byId.get('set-claude-ssh-max-snapshots').value = '8';

  const apiPosts = [];
  const ctx = {
    URLSearchParams,
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(`dyn-${Math.random()}`, tag),
    },
    ICONS: { close: 'x', image: 'img', folder: 'dir' },
    SETTINGS_TABS: ['models', 'engines', 'automation', 'general'],
    activeSettingsTab: 'engines',
    serverApiRevision: 36,
    serverCapabilities: new Set([
      'claude_engine',
      'claude_ssh_transport',
      'claude_ssh_remote_mirror',
      'claude_ssh_mirror_filters',
      'claude_ssh_mirror_content_scan_toggle',
    ]),
    curLocale: 'zh-CN',
    settingsScope: 'global',
    activeScopeKey: 'repo-a',
    scopeEpoch: 1,
    settingsSaving: false,
    settingsDirtyByUser: false,
    codexDirtyByUser: false,
    claudeSaving: false,
    claudeDirtyByUser: false,
    wdDirtyByUser: false,
    dossierAutoDirtyByUser: false,
    pluginUpdateState: null,
    backendVersionMismatch: null,
    pluginUpdateAppliedVersion: '',
    claudeProbeLoading: false,
    lastClaudeProbe: { installed: true, transport: 'ssh', needsManualProbe: true, checked: false },
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    claudeDraftSshSerial: 'false',
    claudeDraftSshCleanup: 'true',
    claudeDraftSshContentScanMode: 'strict',
    claudeDraftPermMode: 'bypassPermissions',
    claudeDraftSshMappings: [],
    dispatchEngineOverride: 'claude',
    dispatchThreadMode: 'review',
    getDispatchEngine: () => ctx.dispatchEngineOverride,
    getDispatchThreadMode: () => ctx.dispatchThreadMode,
    dispatchInFlight: false,
    lastHasGitRepo: true,
    claudeSshPreviewState: null,
    claudeSshPreviewBusy: false,
    claudeSshPreviewReqSeq: 0,
    lastSnap: { scopeKey: 'repo-a', threads: [] },
    loadedSettingsData: {
      scopeKey: 'repo-a',
      settings: { global: {}, projects: {} },
      effective: {
        claude: {
          transport: 'ssh',
          global: {
            transport: 'ssh',
            ssh: {
              mode: 'remote_mirror',
              host: 'work-vm',
              mirrorRoot: '~/.apt-mirrors',
              maxBundleBytes: 50 * 1024 * 1024,
              snapshotTtlHours: 24,
              maxSnapshots: 8,
              cleanupMirrorOnArchive: true,
              serialOnly: false,
              mirrorContentSecretScanMode: 'strict',
            },
          },
          project: {
            transport: 'inherit',
            ssh: { mode: 'inherit' },
          },
          ssh: {
            mode: 'remote_mirror',
            host: 'work-vm',
            mirrorRoot: '~/.apt-mirrors',
            maxBundleBytes: 50 * 1024 * 1024,
            snapshotTtlHours: 24,
            maxSnapshots: 8,
            cleanupMirrorOnArchive: true,
            serialOnly: false,
            mirrorContentSecretScanMode: 'strict',
          },
        },
      },
    },
    elClaudeCard: byId.get('settings-card-claude'),
    elClaudeSettingsErr: byId.get('claude-settings-err'),
    elBtnClaudeSave: byId.get('btn-claude-save'),
    elBtnClaudeReset: byId.get('btn-claude-reset'),
    elClaudeStatusBadge: makeEl('claude-status-badge', 'span'),
    elClaudeGitBashRow: makeEl('claude-git-bash-row', 'div'),
    elClaudeInstallHintRow: makeEl('claude-install-hint-row', 'div'),
    elClaudeInstallCmdCode: makeEl('claude-install-cmd-code', 'code'),
    elClaudeLoginHintRow: makeEl('claude-login-hint-row', 'div'),
    elClaudeLoginCmdCode: makeEl('claude-login-cmd-code', 'code'),
    elClaudeSshProbeActions: makeEl('claude-ssh-probe-actions', 'div'),
    elClaudeSshHostRow: makeEl('claude-ssh-host-row', 'div'),
    elClaudeSshDirRow: makeEl('claude-ssh-dir-row', 'div'),
    elClaudeSshGitRow: makeEl('claude-ssh-git-row', 'div'),
    elClaudeSshClientRow: makeEl('claude-ssh-client-row', 'div'),
    elClaudeSshMirrorLockNote: makeEl('claude-ssh-mirror-lock-note', 'div'),
    elClaudeSshStdinLockNote: makeEl('claude-ssh-stdin-lock-note', 'div'),
    elBtnClaudeSshTest: makeEl('btn-claude-ssh-test', 'button'),
    elBtnClaudeRefresh: makeEl('btn-claude-refresh', 'button'),
    elBtnClaudeCopyInstall: makeEl('btn-claude-copy-install', 'button'),
    elBtnClaudeCopyLogin: makeEl('btn-claude-copy-login', 'button'),
    elClaudeUnsupportedHint: makeEl('claude-unsupported-hint', 'div'),
    elClaudeSettingsToast: makeEl('claude-settings-toast', 'div'),
    elValClaudeAuthStatus: makeEl('val-claude-auth-status', 'span'),
    elValClaudeBinStatus: makeEl('val-claude-bin-status', 'span'),
    elValClaudeGitBashStatus: makeEl('val-claude-git-bash-status', 'span'),
    elValClaudeSshClientStatus: makeEl('val-claude-ssh-client-status', 'span'),
    elValClaudeSshDirStatus: makeEl('val-claude-ssh-dir-status', 'span'),
    elValClaudeSshGitStatus: makeEl('val-claude-ssh-git-status', 'span'),
    elValClaudeSshMappingsCount: makeEl('val-claude-ssh-mappings-count', 'span'),
    elValClaudeSshProbeHost: makeEl('val-claude-ssh-probe-host', 'span'),
    elValClaudeSshProbeNote: makeEl('val-claude-ssh-probe-note', 'span'),
    elSetClaudeSshHost: byId.get('set-claude-ssh-host'),
    elSetClaudeSshPort: byId.get('set-claude-ssh-port'),
    elSetClaudeSshRemoteBin: byId.get('set-claude-ssh-remote-bin'),
    elSetClaudeSshTimeout: byId.get('set-claude-ssh-timeout'),
    elSetClaudeSshBin: byId.get('set-claude-ssh-bin'),
    elSetClaudeSshRemoteCwd: byId.get('set-claude-ssh-remote-cwd'),
    elSetClaudeSshMaxPayload: byId.get('set-claude-ssh-max-payload'),
    elSetClaudeSshMirrorRoot: byId.get('set-claude-ssh-mirror-root'),
    elSetClaudeSshMaxBundleMb: byId.get('set-claude-ssh-max-bundle-mb'),
    elSetClaudeSshSnapshotTtl: byId.get('set-claude-ssh-snapshot-ttl'),
    elSetClaudeSshMaxSnapshots: byId.get('set-claude-ssh-max-snapshots'),
    elSetClaudeSshMirrorExclude: byId.get('set-claude-ssh-mirror-exclude'),
    elSetClaudeSshSecretExempt: byId.get('set-claude-ssh-secret-exempt'),
    elSetClaudeBinary: byId.get('set-claude-binary'),
    elSetClaudeDefaultModel: byId.get('set-claude-default-model'),
    elSetClaudeDefaultEffort: byId.get('set-claude-default-effort'),
    elSetClaudeCustomModel: byId.get('set-claude-custom-model'),
    elClaudeSshContentScanRow: byId.get('claude-ssh-content-scan-row'),
    elSetClaudeSshContentScanSeg: byId.get('set-claude-ssh-content-scan-seg'),
    elBtnClaudeSshContentScanInherit: byId.get('btn-claude-ssh-content-scan-inherit'),
    elBtnClaudeSshContentScanStrict: byId.get('btn-claude-ssh-content-scan-strict'),
    elBtnClaudeSshContentScanOff: byId.get('btn-claude-ssh-content-scan-off'),
    elValClaudeSshContentScanBadge: byId.get('val-claude-ssh-content-scan-badge'),
    elWarnSetClaudeSshContentScan: byId.get('warn-set-claude-ssh-content-scan'),
    elFClaudeSshContentScanAlert: byId.get('f-claude-ssh-content-scan-alert'),
    elClaudeSshPreviewResult: byId.get('claude-ssh-preview-result'),
    syncSettingsActionState: () => {},
    sanitizeDraftClaudeModel: (s) => String(s || '').trim(),
    syncClaudePermButtons: () => {},
    syncClaudeDefaultsInputs: () => {},
    syncClaudeTransportButtons: () => {},
    syncClaudeSshModeButtons: () => {},
    syncClaudeSshSerialControls: () => {},
    syncClaudeSshCleanupControls: () => {},
    renderClaudeSshMappingsList: () => {},
    loadSettingsData: async () => {},
    loadClaudeProbe: async () => {},
    renderSettingsScreen: () => {},
    getCurrentEffectiveSettings: () => ctx.loadedSettingsData.effective,
    isDispatchDrawerOpen: () => true,
    isDrawerDispatchWorktreeSelected: () => false,
    formatSshPayloadSize: (n) => `${Number(n) || 0} B`,
    syncHostConversationScope: async () => {},
    buildScopePayload: (o = {}) => ({ workspaceKey: 'repo-a', workspacePath: '/repo-a', ...o }),
    postApi: async (url, _get, payload) => {
      apiPosts.push({ url, payload });
      return { ok: true, effective: ctx.loadedSettingsData.effective };
    },
    flashToast: () => {},
    flashClaudeToast: () => {},
    clearClaudeToast: () => {},
    supportsClaudeEngine: () => true,
    supportsClaudeSshTransport: () => true,
    supportsClaudeSshRemoteMirror: () => true,
    api: {},
  };

  vm.createContext(ctx);
  vm.runInContext(
    `
    ${appJs.slice(i18nStart, i18nEnd)}
    function L() { return I18N[curLocale] || I18N.en; }
    const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    ${maxMapMatch[0]}
    ${mirrorLimMatch[0]}
    ${extractBalancedFn(appJs, 'supportsClaudeSshMirrorFilters')}
    ${extractBalancedFn(appJs, 'supportsClaudeSshMirrorContentScanToggle')}
    ${extractBalancedFn(appJs, 'getEffectiveClaudeSettingsSafe')}
    ${extractBalancedFn(appJs, 'getClaudeSettingsScopeInfo')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveTransport')}
    ${extractBalancedFn(appJs, 'getClaudeDraftEffectiveSshMode')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorRootInput')}
    ${extractBalancedFn(appJs, 'parseClaudeSshMirrorBundleBytes')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleInput')}
    ${extractBalancedFn(appJs, 'formatClaudeSshMirrorBundleMeta')}
    ${extractBalancedFn(appJs, 'validateClaudeSshMirrorInputs')}
    ${extractBalancedFn(appJs, 'getSettingsTabsDom')}
    ${extractBalancedFn(appJs, 'syncSettingsTabIndicators')}
    ${extractBalancedFn(appJs, 'syncClaudeSshContentScanControls')}
    ${extractBalancedFn(appJs, 'buildClaudeSshSettingsDraftFromInputs')}
    ${extractBalancedFn(appJs, 'renderClaudeSettingsCard')}
    ${extractBalancedFn(appJs, 'submitClaudeSettingsSave')}
    ${extractBalancedFn(appJs, 'renderDispatchClaudeSshPreviewResult')}
    ${extractBalancedFn(appJs, 'syncDispatchClaudeSshUi')}
    ${extractBalancedFn(appJs, 'invalidateDispatchClaudeSshPreview')}
    ${extractBalancedFn(appJs, 'formatDispatchErrorMessage')}
    for (const [btn, scanVal] of [
      [elBtnClaudeSshContentScanInherit, 'inherit'],
      [elBtnClaudeSshContentScanStrict, 'strict'],
      [elBtnClaudeSshContentScanOff, 'off'],
    ]) {
      if (!btn) continue;
      btn.addEventListener('click', () => {
        if (claudeSaving) return;
        claudeDraftSshContentScanMode = scanVal;
        claudeDirtyByUser = true;
        renderClaudeSettingsCard(false);
      });
    }
    api = {
      I18N,
      supportsClaudeSshMirrorContentScanToggle,
      renderClaudeSettingsCard,
      buildClaudeSshSettingsDraftFromInputs,
      submitClaudeSettingsSave,
      syncClaudeSshContentScanControls,
      syncDispatchClaudeSshUi,
      renderDispatchClaudeSshPreviewResult,
      formatDispatchErrorMessage,
      getState: () => ({
        claudeDirtyByUser,
        claudeDraftSshContentScanMode,
        settingsScope,
        curLocale,
      }),
      setState: (patch) => {
        if ('curLocale' in patch) curLocale = patch.curLocale;
        if ('settingsScope' in patch) settingsScope = patch.settingsScope;
        if ('claudeDraftTransport' in patch) claudeDraftTransport = patch.claudeDraftTransport;
        if ('claudeDraftSshMode' in patch) claudeDraftSshMode = patch.claudeDraftSshMode;
        if ('claudeDraftSshContentScanMode' in patch) claudeDraftSshContentScanMode = patch.claudeDraftSshContentScanMode;
        if ('claudeDirtyByUser' in patch) claudeDirtyByUser = patch.claudeDirtyByUser;
        if ('serverApiRevision' in patch) serverApiRevision = patch.serverApiRevision;
        if ('serverCapabilities' in patch) serverCapabilities = patch.serverCapabilities;
        if ('claudeSshPreviewState' in patch) claudeSshPreviewState = patch.claudeSshPreviewState;
        if ('loadedSettingsData' in patch) loadedSettingsData = patch.loadedSettingsData;
      },
    };
    `,
    ctx,
  );

  // 1. Visibility & capability gate: visible ONLY on remote_mirror + rev>=36/cap
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(byId.get('claude-ssh-content-scan-row').hidden, false);
  assert.equal(byId.get('btn-claude-ssh-content-scan-inherit').hidden, true, 'Global hides Follow Global option');
  assert.equal(byId.get('warn-set-claude-ssh-content-scan').hidden, true);
  assert.equal(byId.get('dot-tab-settings-engines').classList.contains('is-dirty'), false);

  // Switch to stdin_review / local -> row hidden
  ctx.api.setState({ claudeDraftSshMode: 'stdin_review' });
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(byId.get('claude-ssh-content-scan-row').hidden, true);
  ctx.api.setState({ claudeDraftTransport: 'local', claudeDraftSshMode: 'remote_mirror' });
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(byId.get('claude-ssh-content-scan-row').hidden, true);

  // Legacy rev 35 without capability -> row hidden and field omitted from clean draft
  ctx.api.setState({
    claudeDraftTransport: 'ssh',
    claudeDraftSshMode: 'remote_mirror',
    serverApiRevision: 35,
    serverCapabilities: new ctx.Set(['claude_engine', 'claude_ssh_transport', 'claude_ssh_remote_mirror', 'claude_ssh_mirror_filters']),
  });
  ctx.api.renderClaudeSettingsCard(false);
  assert.equal(byId.get('claude-ssh-content-scan-row').hidden, true);
  const legacyEffNoVal = JSON.parse(JSON.stringify(ctx.loadedSettingsData.effective.claude));
  delete legacyEffNoVal.global.ssh.mirrorContentSecretScanMode;
  delete legacyEffNoVal.ssh.mirrorContentSecretScanMode;
  const legacyDraft = ctx.api.buildClaudeSshSettingsDraftFromInputs('global', legacyEffNoVal);
  assert.equal('mirrorContentSecretScanMode' in legacyDraft, false);

  // Restore rev 36 + click 'off' in Global -> marks Engines tab dirty, shows high-risk warning & saves 'off'
  ctx.api.setState({
    serverApiRevision: 36,
    serverCapabilities: new ctx.Set(['claude_engine', 'claude_ssh_transport', 'claude_ssh_remote_mirror', 'claude_ssh_mirror_filters', 'claude_ssh_mirror_content_scan_toggle']),
  });
  ctx.api.renderClaudeSettingsCard(true);
  byId.get('btn-claude-ssh-content-scan-off').click();
  assert.equal(ctx.api.getState().claudeDirtyByUser, true);
  assert.equal(ctx.api.getState().claudeDraftSshContentScanMode, 'off');
  assert.equal(byId.get('dot-tab-settings-engines').classList.contains('is-dirty'), true);
  assert.equal(byId.get('claude-ssh-content-scan-row').classList.contains('is-off'), true);
  assert.equal(byId.get('warn-set-claude-ssh-content-scan').hidden, false);
  assert.ok(byId.get('warn-set-claude-ssh-content-scan').textContent.includes('Layer A'));

  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.at(-1).payload.claude.ssh.mirrorContentSecretScanMode, 'off');

  // Global reset sends 'strict'
  await ctx.api.submitClaudeSettingsSave(true);
  assert.equal(apiPosts.at(-1).payload.claude.ssh.mirrorContentSecretScanMode, 'strict');

  // Project scope inheriting Global 'off' shows 3 buttons, renders "(已关闭)" in Follow label, and keeps risk banner visible
  const nextData = JSON.parse(JSON.stringify(ctx.loadedSettingsData));
  nextData.effective.claude.global.ssh.mirrorContentSecretScanMode = 'off';
  nextData.effective.claude.ssh.mirrorContentSecretScanMode = 'off';
  ctx.api.setState({ settingsScope: 'project', claudeDirtyByUser: false, loadedSettingsData: nextData });
  ctx.api.renderClaudeSettingsCard(true);
  assert.equal(byId.get('btn-claude-ssh-content-scan-inherit').hidden, false);
  assert.equal(byId.get('btn-claude-ssh-content-scan-inherit').classList.contains('active'), true);
  assert.ok(byId.get('btn-claude-ssh-content-scan-inherit').textContent.includes(ctx.api.I18N['zh-CN'].claudeSshContentScanStateOff));
  assert.equal(byId.get('warn-set-claude-ssh-content-scan').hidden, false, 'Inherited off MUST still show high-risk warning');

  // Selecting 'strict' in Project hides risk banner and sends 'strict'; Reset sends null
  byId.get('btn-claude-ssh-content-scan-strict').click();
  assert.equal(byId.get('warn-set-claude-ssh-content-scan').hidden, true);
  await ctx.api.submitClaudeSettingsSave(false);
  assert.equal(apiPosts.at(-1).payload.claude.ssh.mirrorContentSecretScanMode, 'strict');
  await ctx.api.submitClaudeSettingsSave(true);
  assert.equal(apiPosts.at(-1).payload.claude.ssh.mirrorContentSecretScanMode, null);

  // Dispatch drawer alert before preview (#f-claude-ssh-content-scan-alert) -> replaced cleanly once preview renders (.claude-ssh-preview-scan-off-banner)
  ctx.api.setState({ claudeSshPreviewState: null });
  ctx.api.syncDispatchClaudeSshUi();
  assert.equal(byId.get('f-claude-ssh-content-scan-alert').hidden, false);
  assert.ok(byId.get('f-claude-ssh-content-scan-alert').innerHTML.includes(ctx.api.I18N['zh-CN'].claudeSshPreviewContentScanOffTitle));

  ctx.api.setState({
    claudeSshPreviewState: {
      ok: true,
      sshMode: 'remote_mirror',
      headBranch: 'dev',
      headShortOid: '1234abc',
      includedFiles: ['src/app.mjs'],
      deletedFiles: [],
      skippedFiles: [],
      contentSecretScanDisabled: true,
      estimatedDirtyBytes: 64,
      maxBundleBytes: 52428800,
    },
  });
  ctx.api.renderDispatchClaudeSshPreviewResult();
  assert.equal(byId.get('f-claude-ssh-content-scan-alert').hidden, true, 'Pre-preview alert must hide once preview banner renders');
  assert.ok(byId.get('claude-ssh-preview-result').className.includes('is-content-scan-off'));
  assert.ok(byId.get('claude-ssh-preview-result').innerHTML.includes('claude-ssh-preview-scan-off-banner'));

  // All 3 locales format error without U+00B7
  for (const loc of ['en', 'zh-CN', 'zh-TW']) {
    const msg = ctx.api.formatDispatchErrorMessage({ errorCode: 'invalid_claude_ssh_mirror_content_scan_mode' }, 'fallback', ctx.api.I18N[loc]);
    assert.equal(msg, ctx.api.I18N[loc].claudeErrMirrorContentScanModeInvalid);
    assert.equal(msg.includes('\u00B7'), false);
  }
});
