import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestChildEnv, makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { closeStoreDb, openStoreDb, queryActiveInFlightLockInDb } from '../lib/db.mjs';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import { createClaudeEngineAdapter } from '../lib/engines/claude-engine.mjs';
import {
  appendClaudeHostEvent,
  getClaudeEventsPath,
  reduceClaudeEvents,
  resetClaudeEventsCache,
  resolveClaudeToolFilePath,
  summarizeClaudeToolUse,
} from '../lib/engines/claude-events.mjs';
import {
  buildClaudeSshExecArgs,
  resetClaudeSshProbeCache,
} from '../lib/engines/claude-ssh.mjs';
import {
  buildMirrorApplyRemoteCommand,
  buildMirrorCleanupRemoteCommand,
  buildMirrorQueryRemoteCommand,
  buildRemoteMirrorRepoHash,
  cleanupRemoteMirrorSnapshot,
  previewRemoteMirrorSync,
  resetClaudeSshMirrorBlobCache,
  sanitizeRemoteMirrorSnapshotName,
  syncRemoteMirror,
} from '../lib/engines/claude-ssh-mirror.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  cancelThread,
  dispatchThread,
  loadRegistry,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_MJS_PATH = join(REPO_ROOT, 'sidecars/threads/main.mjs');

function unwrapExecShC(wrappedCmd) {
  if (typeof wrappedCmd === 'string' && wrappedCmd.startsWith("exec /bin/sh -c '") && wrappedCmd.endsWith("'")) {
    return wrappedCmd.slice("exec /bin/sh -c '".length, -1).replace(/'\\''/g, "'");
  }
  return String(wrappedCmd || '');
}

function makeEnv(t, prefix = 'pt-mirror-') {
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

function createFakeSshExe(dir, name = process.platform === 'win32' ? 'mock-ssh.exe' : 'mock-ssh') {
  const exePath = join(dir, name);
  writeFileSync(exePath, 'stub', 'utf8');
  return exePath;
}

function initRichGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  mkdirSync(join(repoDir, 'src'), { recursive: true });
  writeFileSync(join(repoDir, 'README.md'), '# Mirror Repo\n', 'utf8');
  writeFileSync(join(repoDir, '.gitignore'), '.env\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'obsolete.mjs'), 'export const old = true;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'rename-old.mjs'), 'export const moved = 1;\n', 'utf8');
  writeFileSync(join(repoDir, 'src', 'run.sh'), '#!/bin/sh\necho hi\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  if (process.platform === 'win32') {
    execFileSync('git', ['update-index', '--chmod=+x', 'src/run.sh'], { cwd: repoDir, stdio: 'ignore' });
  }
  // Add a symlink object (120000) directly into index without requiring OS symlink privilege
  const symBlobOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: repoDir,
    input: '/etc/passwd',
    encoding: 'utf8',
  }).trim();
  execFileSync(
    'git',
    ['update-index', '--add', '--cacheinfo', `120000,${symBlobOid},src/escape-link`],
    { cwd: repoDir, stdio: 'ignore' },
  );
  execFileSync('git', ['commit', '-m', 'init commit'], { cwd: repoDir, stdio: 'ignore' });
  // Normalize working copy symlink fallback file if OS did not materialize it
  if (!existsSync(join(repoDir, 'src', 'escape-link'))) {
    writeFileSync(join(repoDir, 'src', 'escape-link'), '/etc/passwd', 'utf8');
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function snapshotTreeState(rootDir) {
  const out = new Map();
  if (!existsSync(rootDir)) return out;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        out.set(rel, { type: 'dir' });
        walk(full);
      } else {
        const buf = readFileSync(full);
        const st = statSync(full);
        const hash = createHash('sha256').update(buf).digest('hex');
        out.set(rel, { type: 'file', size: st.size, hash });
      }
    }
  };
  walk(rootDir);
  return out;
}

/**
 * Simulates remote POSIX host `<mirrorRoot>` backed by a real local directory & real `git`,
 * verifying strict SSH hardening flags (`-o ForwardAgent=no`, `-o ClearAllForwardings=yes`,
 * `-o PermitLocalCommand=no`, `-o BatchMode=yes`) and `-c core.symlinks=false` checkout.
 */
function createFakeRemoteMirrorHarness(tempRoot, opts = {}) {
  const remoteMirrorDiskRoot = join(tempRoot, 'remote-mirror-disk');
  const remotePosixRoot = opts.remotePosixRoot || '/remote/mirrors';
  mkdirSync(join(remoteMirrorDiskRoot, 'snapshots'), { recursive: true });

  const state = {
    queryCalls: 0,
    applyCalls: 0,
    cleanupCalls: 0,
    killCalls: 0,
    sshCmds: [],
    applyHistory: [],
    simulateMissingGit: Boolean(opts.simulateMissingGit),
    extraRemoteKnownRefs: Array.isArray(opts.extraRemoteKnownRefs) ? [...opts.extraRemoteKnownRefs] : [],
    simulatePrereqFailCount: Number(opts.simulatePrereqFailCount) || 0,
    simulateApplyFailOnceCode: Number(opts.simulateApplyFailOnceCode) || 0,
    simulateLockBusyOnce: Boolean(opts.simulateLockBusyOnce),
    simulateDropSnapDirAfterQueryOnce: Boolean(opts.simulateDropSnapDirAfterQueryOnce),
    simulateCorruptMetaAfterQueryOnce: Boolean(opts.simulateCorruptMetaAfterQueryOnce),
    simulateRemoveFailedOnce: Boolean(opts.simulateRemoveFailedOnce),
    onApplyStart: typeof opts.onApplyStart === 'function' ? opts.onApplyStart : null,
  };

  function runMirrorAction({ args, stdinBuffer = null }) {
    assert.equal(args.includes('ForwardAgent=no'), true);
    assert.equal(args.includes('ClearAllForwardings=yes'), true);
    assert.equal(args.includes('PermitLocalCommand=no'), true);
    assert.equal(args.includes('BatchMode=yes'), true);
    const wrapped = args[args.length - 1] || '';
    const inner = unwrapExecShC(wrapped);
    state.sshCmds.push(inner);

    if (inner.includes('PT_MIRROR_GIT=')) {
      state.queryCalls += 1;
      const hashMatch = /BARE_DIR="\$MIRROR_ROOT\/([a-f0-9]{16})\.git"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$SNAP_REPO_DIR\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const oidMatch = /cat-file -e "([a-f0-9]{40})\^\{commit\}"/.exec(inner);
      const repoHash = hashMatch ? hashMatch[1] : '';
      const safeName = snapMatch ? snapMatch[1] : '';
      const snapshotOid = oidMatch ? oidMatch[1] : '';
      const localBare = join(remoteMirrorDiskRoot, `${repoHash}.git`);
      const snapRepoDir = join(remoteMirrorDiskRoot, 'snapshots', repoHash);
      const localSnap = join(snapRepoDir, safeName);
      const localMeta = join(snapRepoDir, '.meta', `${safeName}.oid`);
      const out = [
        `PT_MIRROR_ROOT=${remotePosixRoot}`,
        `PT_MIRROR_WORK_DIR=${remotePosixRoot}/snapshots/${repoHash}/${safeName}`,
      ];
      if (state.simulateMissingGit) {
        out.push('PT_MIRROR_GIT=0');
        return { exitCode: 127, stdout: `${out.join('\n')}\n`, stderr: '' };
      }
      out.push('PT_MIRROR_GIT=1');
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
        try {
          const logOut = execFileSync(
            'git',
            ['--git-dir', localBare, 'log', '--all', '--max-count=32', '--format=PT_MIRROR_REF=%H'],
            { encoding: 'utf8' },
          ).trim();
          if (logOut) {
            for (const line of logOut.split(/\r?\n/)) out.push(line.trim());
          }
        } catch {
          // Empty bare repo has no commits yet
        }
        for (const extraOid of state.extraRemoteKnownRefs) {
          out.push(`PT_MIRROR_REF=${extraOid}`);
        }
        if (snapshotOid) {
          let hasSnap = false;
          try {
            execFileSync('git', ['--git-dir', localBare, 'cat-file', '-e', `${snapshotOid}^{commit}`], { stdio: 'ignore' });
            hasSnap = true;
          } catch {
            hasSnap = false;
          }
          out.push(`PT_MIRROR_HAS_SNAP=${hasSnap ? '1' : '0'}`);
        }
      } else {
        out.push('PT_MIRROR_BARE=0');
        if (snapshotOid) out.push('PT_MIRROR_HAS_SNAP=0');
      }
      const curOid = existsSync(localSnap) && existsSync(localMeta) ? readFileSync(localMeta, 'utf8').trim() : '';
      const snapExists = existsSync(localSnap) && statSync(localSnap).isDirectory();
      let curExists = false;
      if (curOid && existsSync(join(localBare, 'objects'))) {
        try {
          execFileSync('git', ['--git-dir', localBare, 'cat-file', '-e', `${curOid}^{commit}`], { stdio: 'ignore' });
          curExists = true;
        } catch {
          curExists = false;
        }
      }
      out.push(`PT_MIRROR_CUR_OID=${curOid}`);
      out.push(`PT_MIRROR_SNAP_DIR=${snapExists ? '1' : '0'}`);
      out.push(`PT_MIRROR_CUR_EXISTS=${curExists ? '1' : '0'}`);
      if (snapshotOid) {
        out.push(`PT_MIRROR_SNAP_MATCH=${Boolean(curOid && curOid === snapshotOid && snapExists) ? '1' : '0'}`);
      }
      out.push(`PT_MIRROR_REF_SPEC=refs/apt/threads/${safeName}`);
      if (state.simulateDropSnapDirAfterQueryOnce && snapExists) {
        state.simulateDropSnapDirAfterQueryOnce = false;
        rmSync(localSnap, { recursive: true, force: true });
      }
      if (state.simulateCorruptMetaAfterQueryOnce && existsSync(localMeta)) {
        state.simulateCorruptMetaAfterQueryOnce = false;
        writeFileSync(localMeta, `${'deadbeef'.repeat(5)}\n`, 'utf8');
      }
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
      const skipMatch = /case '([^']+)' in/.exec(inner);
      const skipSet = new Set(
        skipMatch
          ? skipMatch[1].trim().split(/\s+/).filter(Boolean)
          : [safeName],
      );
      const ttlMatch = /-mmin \+(\d+)/.exec(inner);
      const ttlMinutes = ttlMatch ? Number(ttlMatch[1]) : 24 * 60;
      const leaseMatch = /-mmin -(\d+)/.exec(inner);
      const leaseMinutes = leaseMatch ? Number(leaseMatch[1]) : Math.min(120, Math.max(10, ttlMinutes));
      const maxMatch = /-le (\d+)/.exec(inner);
      const maxSnaps = maxMatch ? Number(maxMatch[1]) : 8;

      if (state.simulateLockBusyOnce) {
        state.simulateLockBusyOnce = false;
        return { exitCode: 73, stdout: '', stderr: 'Remote mirror lock busy\n' };
      }

      if (state.simulatePrereqFailCount > 0 && hasBundle) {
        state.simulatePrereqFailCount -= 1;
        state.applyHistory.push({ repoHash, safeName, hasBundle, skipCheckout, failedPrereq: true });
        return {
          exitCode: 74,
          stdout: '',
          stderr: 'fatal: Repository lacks these prerequisite commits (not our ref)\n',
        };
      }

      if (state.simulateApplyFailOnceCode > 0) {
        const failCode = state.simulateApplyFailOnceCode;
        state.simulateApplyFailOnceCode = 0;
        state.applyHistory.push({ repoHash, safeName, hasBundle, skipCheckout, forcedFailCode: failCode });
        return {
          exitCode: failCode,
          stdout: '',
          stderr: `Simulated remote failure exit ${failCode}\n`,
        };
      }

      const localBare = join(remoteMirrorDiskRoot, `${repoHash}.git`);
      const snapRepoDir = join(remoteMirrorDiskRoot, 'snapshots', repoHash);
      const metaDir = join(snapRepoDir, '.meta');
      const localSnap = join(snapRepoDir, safeName);
      const localMeta = join(metaDir, `${safeName}.oid`);
      const localLease = join(snapRepoDir, `.lease-${safeName}`);
      mkdirSync(snapRepoDir, { recursive: true });
      mkdirSync(metaDir, { recursive: true });
      if (!existsSync(join(localBare, 'objects'))) {
        execFileSync('git', ['init', '--bare', localBare], { stdio: 'ignore' });
      }

      let bundleByteLength = 0;
      if (hasBundle) {
        assert.ok(Buffer.isBuffer(stdinBuffer) && stdinBuffer.length > 0, 'Expected non-empty git bundle on stdin');
        bundleByteLength = stdinBuffer.length;
        const tmpBundle = join(localBare, `recv-${Date.now()}-${Math.random().toString(16).slice(2)}.bundle`);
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
        const metaRaw = existsSync(localMeta)
          ? execFileSync('node', ['-e', 'process.stdout.write(fs.readFileSync(process.argv[1], "utf8"))', localMeta], {
              encoding: 'utf8',
            }).trim()
          : '';
        if (!existsSync(localSnap) || !statSync(localSnap).isDirectory() || metaRaw !== snapshotOid) {
          state.applyHistory.push({ repoHash, safeName, hasBundle, skipCheckout, exit75: true });
          return { exitCode: 75, stdout: '', stderr: 'Snapshot dir or meta missing/mismatched on noop\n' };
        }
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
          rmSync(localMeta, { force: true });
          rmSync(localSnap, { recursive: true, force: true });
          execFileSync('node', ['-e', 'fs.renameSync(process.argv[1], process.argv[2])', stageDir, localSnap]);
          writeFileSync(localMeta, `${snapshotOid}\n`, 'utf8');
        } finally {
          rmSync(tmpIdx, { force: true });
          rmSync(stageDir, { recursive: true, force: true });
        }
      }

      writeFileSync(localLease, `${process.pid}\n`, 'utf8');

      // Lazy TTL + maxSnapshots LRU GC strictly inside snapRepoDir, respecting skipSet and active .lease-<name>
      const cutoffMs = Date.now() - ttlMinutes * 60 * 1000;
      const leaseCutoffMs = Date.now() - leaseMinutes * 60 * 1000;
      const hasActiveLease = (dirName) => {
        const lp = join(snapRepoDir, `.lease-${dirName}`);
        return existsSync(lp) && statSync(lp).mtimeMs >= leaseCutoffMs;
      };
      const dirs = readdirSync(snapRepoDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('th-'))
        .map((d) => ({
          name: d.name,
          full: join(snapRepoDir, d.name),
          mtimeMs: statSync(join(snapRepoDir, d.name)).mtimeMs,
        }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      let gcPruned = false;
      for (const item of dirs) {
        if (skipSet.has(item.name) || hasActiveLease(item.name)) continue;
        if (item.mtimeMs < cutoffMs) {
          rmSync(join(metaDir, `${item.name}.oid`), { force: true });
          rmSync(join(snapRepoDir, `.lease-${item.name}`), { force: true });
          rmSync(item.full, { recursive: true, force: true });
          try {
            execFileSync('git', ['--git-dir', localBare, 'update-ref', '-d', `refs/apt/threads/${item.name}`], { stdio: 'ignore' });
          } catch {
            // ignore missing ref
          }
          gcPruned = true;
        }
      }
      const remaining = readdirSync(snapRepoDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('th-'))
        .map((d) => ({
          name: d.name,
          full: join(snapRepoDir, d.name),
          mtimeMs: statSync(join(snapRepoDir, d.name)).mtimeMs,
        }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      let kept = 0;
      for (const item of remaining) {
        kept += 1;
        if (skipSet.has(item.name) || hasActiveLease(item.name)) continue;
        if (kept > maxSnaps) {
          rmSync(join(metaDir, `${item.name}.oid`), { force: true });
          rmSync(join(snapRepoDir, `.lease-${item.name}`), { force: true });
          rmSync(item.full, { recursive: true, force: true });
          try {
            execFileSync('git', ['--git-dir', localBare, 'update-ref', '-d', `refs/apt/threads/${item.name}`], { stdio: 'ignore' });
          } catch {
            // ignore missing ref
          }
          gcPruned = true;
        }
      }
      if (gcPruned && existsSync(join(localBare, 'objects'))) {
        try {
          execFileSync('git', ['--git-dir', localBare, 'repack', '-Ad'], { stdio: 'ignore' });
          execFileSync('git', ['--git-dir', localBare, 'prune', '--expire=now'], { stdio: 'ignore' });
        } catch {
          // ignore
        }
      }

      state.applyHistory.push({ repoHash, safeName, hasBundle, bundleByteLength, skipCheckout, snapshotOid });
      return {
        exitCode: 0,
        stdout: `PT_MIRROR_WORK_DIR=${remotePosixRoot}/snapshots/${repoHash}/${safeName}\nPT_MIRROR_APPLIED=1\n`,
        stderr: '',
      };
    }

    if (inner.includes('PT_MIRROR_CLEAN=')) {
      state.cleanupCalls += 1;
      const hashMatch = /SNAP_REPO_DIR="\$MIRROR_ROOT\/snapshots\/([a-f0-9]{16})"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$SNAP_REPO_DIR\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const repoHash = hashMatch ? hashMatch[1] : '';
      const safeName = snapMatch ? snapMatch[1] : '';
      if (state.simulateRemoveFailedOnce) {
        state.simulateRemoveFailedOnce = false;
        return { exitCode: 1, stdout: 'PT_MIRROR_CLEAN=remove_failed\n', stderr: 'rm permission denied\n' };
      }
      const snapRepoDir = join(remoteMirrorDiskRoot, 'snapshots', repoHash);
      const localSnap = join(snapRepoDir, safeName);
      const localMeta = join(snapRepoDir, '.meta', `${safeName}.oid`);
      const localLease = join(snapRepoDir, `.lease-${safeName}`);
      const existed = existsSync(localSnap) || existsSync(localMeta) || existsSync(localLease);
      rmSync(localMeta, { force: true });
      rmSync(localLease, { force: true });
      rmSync(localSnap, { recursive: true, force: true });
      if (repoHash) {
        const localBare = join(remoteMirrorDiskRoot, `${repoHash}.git`);
        if (existsSync(join(localBare, 'objects'))) {
          try {
            execFileSync('git', ['--git-dir', localBare, 'update-ref', '-d', `refs/apt/threads/${safeName}`], { stdio: 'ignore' });
            execFileSync('git', ['--git-dir', localBare, 'repack', '-Ad'], { stdio: 'ignore' });
            execFileSync('git', ['--git-dir', localBare, 'prune', '--expire=now'], { stdio: 'ignore' });
          } catch {
            // ignore
          }
        }
      }
      return {
        exitCode: 0,
        stdout: `${existed ? 'PT_MIRROR_CLEAN=removed' : 'PT_MIRROR_CLEAN=already_absent'}\n`,
        stderr: '',
      };
    }

    if (inner.includes('PT_REMOTE_KILL=')) {
      state.killCalls += 1;
      return { exitCode: 0, stdout: 'PT_REMOTE_KILL=killed\n', stderr: '' };
    }

    return { exitCode: 1, stdout: '', stderr: `Unhandled fake SSH script: ${inner.slice(0, 120)}` };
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
        if (res.exitCode === 0) {
          cb(null, res.stdout, res.stderr);
        } else {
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
    child.stdin.write = (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      return true;
    };
    child.stdin.end = (chunk) => {
      if (closed) return;
      closed = true;
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
      const stdinBuffer = chunks.length > 0 ? Buffer.concat(chunks) : null;
      const execRun = async () => {
        if (state.onApplyStart) await state.onApplyStart({ args });
        try {
          const res = runMirrorAction({ args, stdinBuffer });
          if (res.stdout) child.stdout.emit('data', Buffer.from(res.stdout, 'utf8'));
          if (res.stderr) child.stderr.emit('data', Buffer.from(res.stderr, 'utf8'));
          child.emit('close', res.exitCode, null);
        } catch (err) {
          child.stderr.emit('data', Buffer.from(String(err?.message || err), 'utf8'));
          child.emit('close', 1, null);
        }
      };
      setImmediate(execRun);
    };
    child.kill = () => {
      child.emit('close', null, 'SIGTERM');
    };
    return child;
  }

  return {
    remoteMirrorDiskRoot,
    remotePosixRoot,
    state,
    execFileShim,
    spawnShim,
  };
}

test('remote_mirror zero writes to host .git/, worktree support, packer filter, symlink neutralization, and 32-ref incremental sync', async (t) => {
  const env = makeEnv(t, 'pt-mirror-git-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  const mainRepo = join(env.tempRoot, 'main-repo');
  const baseCommit = initRichGitRepo(mainRepo);

  // Create a real linked Git worktree under sibling `.worktrees/<repoName>/` (`.git` pointer file)
  const linkedWt = join(env.tempRoot, '.worktrees', 'main-repo', 'wt-feature');
  mkdirSync(join(env.tempRoot, '.worktrees', 'main-repo'), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'feat/mirror', linkedWt, baseCommit], { cwd: mainRepo, stdio: 'ignore' });
  assert.equal(lstatSync(join(linkedWt, '.git')).isFile(), true, 'Worktree .git must be a pointer file');

  // Populate staged + unstaged + untracked + deleted + renamed + secret-env + lockfile + binary in linkedWt
  writeFileSync(join(linkedWt, 'src', 'app.mjs'), 'export const v = 2;\n', 'utf8'); // modified unstaged
  writeFileSync(join(linkedWt, 'src', 'staged-new.mjs'), 'export const s = 1;\n', 'utf8');
  execFileSync('git', ['add', 'src/staged-new.mjs'], { cwd: linkedWt, stdio: 'ignore' });
  writeFileSync(join(linkedWt, 'src', 'untracked.mjs'), 'export const u = 1;\n', 'utf8');
  unlinkSync(join(linkedWt, 'src', 'obsolete.mjs')); // unstaged delete
  execFileSync('git', ['mv', 'src/rename-old.mjs', 'src/rename-new.mjs'], { cwd: linkedWt, stdio: 'ignore' });
  const envLeakToken = ['sk', 'ant', 'api03', 'ENVFILEONLY99999999999999999999'].join('-');
  writeFileSync(join(linkedWt, '.env'), `ANTHROPIC_API_KEY=${envLeakToken}\n`, 'utf8');
  writeFileSync(join(linkedWt, 'package-lock.json'), '{"name":"lock","lockfileVersion":3}\n', 'utf8');
  writeFileSync(
    join(linkedWt, 'logo.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64',
    ),
  );

  // Optional OS symlink outside repo if supported (skip silently on Windows without DevMode)
  let createdOsSymlink = false;
  try {
    symlinkSync(join(env.tempRoot, 'nonexistent-outside-target'), join(linkedWt, 'dirty-symlink.txt'));
    createdOsSymlink = true;
  } catch {
    createdOsSymlink = false;
  }

  // Snapshot host `.git/` state BEFORE preview & sync inside isolated per-test tmpDir
  const resolvedOsTmp = resolve(tmpdir());
  const resolvedEnvTmp = resolve(env.tmpDir);
  assert.equal(
    process.platform === 'win32' ? resolvedOsTmp.toLowerCase() : resolvedOsTmp,
    process.platform === 'win32' ? resolvedEnvTmp.toLowerCase() : resolvedEnvTmp,
    'os.tmpdir() must resolve to the isolated per-test tmpDir',
  );
  const commonGitBefore = snapshotTreeState(join(mainRepo, '.git'));
  const wtPointerBefore = readFileSync(join(linkedWt, '.git'), 'utf8');
  const tmpMirrorBefore = new Set(
    readdirSync(env.tmpDir).filter((n) => n.startsWith('apt-claude-mirror-')),
  );
  assert.equal(tmpMirrorBefore.size, 0, 'Isolated test tmpDir must start with zero apt-claude-mirror-* dirs');

  // 1. Dry-run preview must make ZERO SSH calls & ZERO host `.git/` mutations
  const previewRes = await previewRemoteMirrorSync({
    repoRoot: mainRepo,
    targetDir: linkedWt,
    mirrorRoot: harness.remotePosixRoot,
  });
  assert.equal(previewRes.ok, true);
  assert.equal(previewRes.sshMode, 'remote_mirror');
  assert.equal(previewRes.headCommit, baseCommit);
  assert.equal(previewRes.repoHash, buildRemoteMirrorRepoHash(mainRepo));
  assert.equal(previewRes.includedFiles.includes('src/app.mjs'), true);
  assert.equal(previewRes.includedFiles.includes('src/staged-new.mjs'), true);
  assert.equal(previewRes.includedFiles.includes('src/untracked.mjs'), true);
  assert.equal(previewRes.includedFiles.includes('src/rename-new.mjs'), true);
  assert.equal(previewRes.deletedFiles.includes('src/obsolete.mjs'), true);
  assert.equal(previewRes.deletedFiles.includes('src/rename-old.mjs'), true);
  assert.equal(previewRes.includedFiles.includes('.env'), false);
  assert.equal(previewRes.includedFiles.includes('package-lock.json'), false);
  assert.equal(previewRes.includedFiles.includes('logo.png'), false);
  assert.equal(harness.state.queryCalls, 0);
  assert.equal(harness.state.applyCalls, 0);

  // 2. Turn 1 full mirror sync from linked Git worktree (observe active staging dir inside isolated tmpDir)
  let observedMirrorDirsDuringSync = [];
  const prevOnApplyStart = harness.state.onApplyStart;
  harness.state.onApplyStart = async (ctx) => {
    if (observedMirrorDirsDuringSync.length === 0) {
      observedMirrorDirsDuringSync = readdirSync(env.tmpDir).filter((n) =>
        n.startsWith('apt-claude-mirror-'),
      );
    }
    if (prevOnApplyStart) await prevOnApplyStart(ctx);
  };
  let sync1;
  try {
    sync1 = await syncRemoteMirror({
      threadId: 'thr-101',
      host: 'work-vm',
      sshBinaryPath: fakeSsh,
      mirrorRoot: harness.remotePosixRoot,
      repoRoot: mainRepo,
      targetDir: linkedWt,
      execFileFn: harness.execFileShim,
      spawnFn: harness.spawnShim,
      skipSystemPathLookup: true,
    });
  } finally {
    harness.state.onApplyStart = prevOnApplyStart;
  }
  const expectedRepoHash = buildRemoteMirrorRepoHash(mainRepo);
  assert.equal(sync1.ok, true);
  assert.equal(sync1.syncMode, 'full');
  assert.equal(sync1.repoHash, expectedRepoHash);
  assert.equal(sync1.remoteWorkDir, `${harness.remotePosixRoot}/snapshots/${expectedRepoHash}/th-thr-101`);
  assert.ok(sync1.bundleBytes > 0);
  assert.equal(
    observedMirrorDirsDuringSync.length,
    1,
    'Expected syncRemoteMirror to stage its temp workspace inside isolated env.tmpDir',
  );

  // Assert zero host `.git/` modifications and zero leaked temp dirs
  const commonGitAfter = snapshotTreeState(join(mainRepo, '.git'));
  assert.equal(commonGitAfter.size, commonGitBefore.size, 'Host .git/ entry count must be completely unchanged');
  for (const [rel, metaBefore] of commonGitBefore.entries()) {
    const metaAfter = commonGitAfter.get(rel);
    assert.deepEqual(metaAfter, metaBefore, `Host .git/${rel} must not be modified`);
  }
  assert.equal(readFileSync(join(linkedWt, '.git'), 'utf8'), wtPointerBefore);
  assert.equal(
    readdirSync(join(mainRepo, '.git', 'refs')).includes('apt'),
    false,
    'Host .git/refs must NEVER contain refs/apt',
  );
  const tmpMirrorAfter = readdirSync(env.tmpDir).filter((n) => n.startsWith('apt-claude-mirror-'));
  const leakedMirrorDirs = tmpMirrorAfter.filter((n) => !tmpMirrorBefore.has(n));
  assert.deepEqual(leakedMirrorDirs, [], 'No leaked apt-claude-mirror-* temp dirs');

  // Assert checked-out snapshot safety & completeness (isolated inside repoHash namespace)
  const snap1Disk = join(harness.remoteMirrorDiskRoot, 'snapshots', expectedRepoHash, 'th-thr-101');
  assert.equal(existsSync(join(snap1Disk, '.git')), false, 'Remote snapshot must NOT contain .git');
  assert.equal(readFileSync(join(snap1Disk, 'src', 'app.mjs'), 'utf8'), 'export const v = 2;\n');
  assert.equal(readFileSync(join(snap1Disk, 'src', 'staged-new.mjs'), 'utf8'), 'export const s = 1;\n');
  assert.equal(readFileSync(join(snap1Disk, 'src', 'untracked.mjs'), 'utf8'), 'export const u = 1;\n');
  assert.equal(readFileSync(join(snap1Disk, 'src', 'rename-new.mjs'), 'utf8'), 'export const moved = 1;\n');
  assert.equal(existsSync(join(snap1Disk, 'src', 'obsolete.mjs')), false);
  assert.equal(existsSync(join(snap1Disk, 'src', 'rename-old.mjs')), false);
  assert.equal(existsSync(join(snap1Disk, '.env')), false);
  assert.equal(existsSync(join(snap1Disk, 'package-lock.json')), false);
  assert.equal(existsSync(join(snap1Disk, 'logo.png')), false);
  if (createdOsSymlink) {
    assert.equal(existsSync(join(snap1Disk, 'dirty-symlink.txt')), false);
  }
  const escapeLinkPath = join(snap1Disk, 'src', 'escape-link');
  assert.equal(existsSync(escapeLinkPath), false, 'Committed 120000 symlink must be excluded completely from filtered tree');
  assert.equal(
    sync1.excludedFiles.some((e) => e.path === 'src/escape-link' && e.reason === 'symlink'),
    true,
  );

  // 3. Re-sync identical state -> `noop` (0 bundle bytes)
  const syncNoop = await syncRemoteMirror({
    threadId: 'thr-101',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetDir: linkedWt,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncNoop.syncMode, 'noop');
  assert.equal(syncNoop.bundleBytes, 0);

  // Remove checked-out snapshot dir only (bare cache keeps OID) -> `bare_cached`
  rmSync(snap1Disk, { recursive: true, force: true });
  const syncCached = await syncRemoteMirror({
    threadId: 'thr-101',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetDir: linkedWt,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncCached.syncMode, 'bare_cached');
  assert.equal(syncCached.bundleBytes, 0);
  assert.equal(existsSync(join(snap1Disk, 'src', 'app.mjs')), true);

  // 4. Local edit + commit -> incremental bundle sync (with >32 remote candidate truncation!)
  for (let i = 0; i < 36; i++) {
    harness.state.extraRemoteKnownRefs.push(`${String(i + 10).padStart(2, '0')}${'a'.repeat(38)}`);
  }
  writeFileSync(join(linkedWt, 'src', 'app.mjs'), 'export const v = 3;\n', 'utf8');
  execFileSync('git', ['add', 'src/app.mjs'], { cwd: linkedWt, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'second commit'], { cwd: linkedWt, stdio: 'ignore' });
  const syncInc = await syncRemoteMirror({
    threadId: 'thr-101',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetDir: linkedWt,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncInc.syncMode, 'incremental');
  assert.ok(syncInc.basisCount >= 1 && syncInc.basisCount <= 32, `basisCount=${syncInc.basisCount}`);
  assert.equal(readFileSync(join(snap1Disk, 'src', 'app.mjs'), 'utf8'), 'export const v = 3;\n');

  // 5. Fallback to full bundle when remote reports prerequisite commit missing once
  harness.state.extraRemoteKnownRefs.length = 0;
  writeFileSync(join(linkedWt, 'src', 'app.mjs'), 'export const v = 4;\n', 'utf8');
  harness.state.simulatePrereqFailCount = 1;
  const syncFallback = await syncRemoteMirror({
    threadId: 'thr-102',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetDir: linkedWt,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncFallback.syncMode, 'full');
  assert.equal(
    readFileSync(join(harness.remoteMirrorDiskRoot, 'snapshots', expectedRepoHash, 'th-thr-102', 'src', 'app.mjs'), 'utf8'),
    'export const v = 4;\n',
  );

  // 6. Distinct repository hash isolation (mainRepo vs mainRepo/worktree match, other repo differs)
  const otherRepo = join(env.tempRoot, 'other-repo');
  initRichGitRepo(otherRepo);
  assert.equal(buildRemoteMirrorRepoHash(mainRepo), buildRemoteMirrorRepoHash(mainRepo));
  assert.notEqual(buildRemoteMirrorRepoHash(otherRepo), buildRemoteMirrorRepoHash(mainRepo));

  const tmpMirrorEnd = readdirSync(env.tmpDir).filter((n) => n.startsWith('apt-claude-mirror-'));
  const leakedEndDirs = tmpMirrorEnd.filter((n) => !tmpMirrorBefore.has(n));
  assert.deepEqual(
    leakedEndDirs,
    [],
    'No leaked apt-claude-mirror-* temp dirs across noop/bare_cached/incremental/fallback syncs',
  );
});

test('remote_mirror fail-closed 400 secret & bundle size guards, remote git missing, lazy GC, and safe archive cleanup', async (t) => {
  const env = makeEnv(t, 'pt-mirror-guards-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  const repo = join(env.tempRoot, 'repo-guards');
  initRichGitRepo(repo);

  // 1. Fail-closed secret in prompt -> zero SSH dials
  const promptSecret = ['sk', 'ant', 'api03', 'PROMPTTESTSECRET1234567890ABCDEF'].join('-');
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-sec-prompt',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repo,
        targetDir: repo,
        taskPrompt: `Please inspect token ${promptSecret}`,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected',
  );
  assert.equal(harness.state.queryCalls, 0);

  // 2. Fail-closed secret in dirty tracked/untracked file -> zero SSH dials
  const fileSecret = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyzABCD'].join('_');
  writeFileSync(join(repo, 'src', 'leak.mjs'), `export const gh = "${fileSecret}";\n`, 'utf8');
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-sec-file',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repo,
        targetDir: repo,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected',
  );
  assert.equal(harness.state.queryCalls, 0);
  unlinkSync(join(repo, 'src', 'leak.mjs'));

  // 3. Oversized maxBundleBytes check -> zero SSH dials
  writeFileSync(join(repo, 'src', 'huge.txt'), 'X'.repeat(12_000), 'utf8');
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-big',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repo,
        targetDir: repo,
        maxBundleBytes: 1200,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_bundle_too_large' && err.maxBundleBytes === 1200,
  );
  assert.equal(harness.state.queryCalls, 0);
  unlinkSync(join(repo, 'src', 'huge.txt'));

  // 4. Remote host missing `git` -> 400 claude_ssh_mirror_remote_git_missing
  harness.state.simulateMissingGit = true;
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-nogit',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repo,
        targetDir: repo,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_mirror_remote_git_missing',
  );
  harness.state.simulateMissingGit = false;

  // 5. Lazy GC (TTL + maxSnapshots) protects active threads & archive cleanup spares siblings/bare cache
  const r1 = await syncRemoteMirror({
    threadId: 'thr-gc-keep-active',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repo,
    targetDir: repo,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  const snapNsDir = join(harness.remoteMirrorDiskRoot, 'snapshots', r1.repoHash);
  const metaNsDir = join(snapNsDir, '.meta');
  mkdirSync(metaNsDir, { recursive: true });
  const staleSnapDir = join(snapNsDir, 'th-stale-expired');
  const activeOtherDir = join(snapNsDir, 'th-thr-other-active');
  const leasedSnapDir = join(snapNsDir, 'th-leased-other');
  mkdirSync(staleSnapDir, { recursive: true });
  mkdirSync(activeOtherDir, { recursive: true });
  mkdirSync(leasedSnapDir, { recursive: true });
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(staleSnapDir, twoDaysAgo, twoDaysAgo);
  utimesSync(activeOtherDir, twoDaysAgo, twoDaysAgo);
  utimesSync(leasedSnapDir, twoDaysAgo, twoDaysAgo);
  // Active external lease file outside snapshot directory protects leasedSnapDir from GC
  writeFileSync(join(snapNsDir, '.lease-th-leased-other'), '9999\n', 'utf8');

  const applyCmdPreview = buildMirrorApplyRemoteCommand({
    mirrorRoot: '~/.apt-mirrors',
    repoHash: r1.repoHash,
    safeName: 'th-thr-gc-trigger',
    snapshotOid: r1.snapshotOid,
    hasBundle: false,
    skipCheckout: false,
    snapshotTtlHours: 12,
    maxSnapshots: 3,
    skipSafeNames: ['th-thr-other-active'],
  });
  assert.match(unwrapExecShC(applyCmdPreview), /-mmin \+720/);
  assert.match(unwrapExecShC(applyCmdPreview), /-le 3/);
  assert.match(unwrapExecShC(applyCmdPreview), /th-thr-other-active/);

  await syncRemoteMirror({
    threadId: 'thr-gc-trigger',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repo,
    targetDir: repo,
    snapshotTtlHours: 24,
    maxSnapshots: 8,
    skipSafeThreadIds: ['thr-other-active'],
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(existsSync(staleSnapDir), false, 'Expired inactive snapshot must be GCed');
  assert.equal(existsSync(activeOtherDir), true, 'Active thread snapshot must be protected from TTL GC');
  assert.equal(existsSync(leasedSnapDir), true, 'Snapshot with fresh external .lease-* file must be protected from TTL GC');

  // Cleanup safety: invalid/traversal/foreign-mirrorRoot snapshotDir rejected cleanly
  const badClean = await cleanupRemoteMirrorSnapshot({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoHash: r1.repoHash,
    threadId: 'thr-gc-keep-active',
    snapshotDir: `${harness.remotePosixRoot}/${r1.repoHash}.git`,
    execFileFn: harness.execFileShim,
    skipSystemPathLookup: true,
  });
  assert.equal(badClean.ok, false);
  assert.equal(badClean.status, 'unsafe_snapshot_path');

  const foreignMirrorClean = await cleanupRemoteMirrorSnapshot({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoHash: r1.repoHash,
    threadId: 'thr-gc-keep-active',
    snapshotDir: `/unrelated/mirror/snapshots/${r1.repoHash}/th-thr-gc-keep-active`,
    execFileFn: harness.execFileShim,
    skipSystemPathLookup: true,
  });
  assert.equal(foreignMirrorClean.ok, false);
  assert.equal(foreignMirrorClean.status, 'unsafe_snapshot_path');

  harness.state.simulateRemoveFailedOnce = true;
  const failClean = await cleanupRemoteMirrorSnapshot({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoHash: r1.repoHash,
    threadId: 'thr-gc-keep-active',
    snapshotDir: r1.mirrorSnapshotDir,
    execFileFn: harness.execFileShim,
    skipSystemPathLookup: true,
  });
  assert.equal(failClean.ok, false);
  assert.equal(failClean.status, 'remove_failed');

  const okClean = await cleanupRemoteMirrorSnapshot({
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoHash: r1.repoHash,
    threadId: 'thr-gc-keep-active',
    snapshotDir: r1.mirrorSnapshotDir,
    execFileFn: harness.execFileShim,
    skipSystemPathLookup: true,
  });
  assert.equal(okClean.ok, true);
  assert.equal(okClean.cleaned, true);
  assert.equal(existsSync(join(snapNsDir, 'th-thr-gc-keep-active')), false);
  assert.equal(existsSync(join(harness.remoteMirrorDiskRoot, `${r1.repoHash}.git`, 'objects')), true, 'Bare cache preserved');
  assert.equal(existsSync(join(snapNsDir, 'th-thr-gc-trigger')), true, 'Sibling snapshot preserved');

  // Check exported command builders directly too
  assert.match(unwrapExecShC(buildMirrorQueryRemoteCommand({
    mirrorRoot: '~/.apt-mirrors',
    repoHash: r1.repoHash,
    safeName: sanitizeRemoteMirrorSnapshotName('thr-1'),
    snapshotOid: r1.snapshotOid,
  })), /PT_MIRROR_GIT=1/);
  assert.match(unwrapExecShC(buildMirrorCleanupRemoteCommand({
    mirrorRoot: '~/.apt-mirrors',
    repoHash: r1.repoHash,
    safeName: sanitizeRemoteMirrorSnapshotName('thr-1'),
  })), /PT_MIRROR_CLEAN=/);
});

test('claude-events maps remote_mirror Read/Grep/Glob POSIX snapshot paths back to local repo URIs and blocks escapes', () => {
  const localWorkDir = process.platform === 'win32' ? 'C:\\work\\demo-repo' : '/work/demo-repo';
  const remoteSnapDir = '/remote/mirrors/snapshots/0123456789abcdef/th-thr-701';
  const mirrorThread = {
    threadId: 'thr-701',
    worktreePath: '',
    workspacePath: localWorkDir,
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        mirrorRemoteWorkDir: remoteSnapDir,
        mirrorLocalDir: localWorkDir,
        remoteWorkDir: remoteSnapDir,
      },
    },
  };

  const pathOpts = {
    baseWorkDir: localWorkDir,
    transport: 'ssh',
    sshMode: 'remote_mirror',
    sshRemoteWorkDir: remoteSnapDir,
  };

  assert.equal(
    resolveClaudeToolFilePath(`${remoteSnapDir}/src/index.mjs`, pathOpts).path,
    join(localWorkDir, 'src', 'index.mjs'),
  );
  assert.equal(
    resolveClaudeToolFilePath(`${remoteSnapDir}/../th-other/secret.mjs`, pathOpts).fileUri,
    '',
  );
  assert.equal(resolveClaudeToolFilePath('/etc/passwd', pathOpts).fileUri, '');

  const readSum = summarizeClaudeToolUse('Read', { file_path: `${remoteSnapDir}/src/app.mjs` }, pathOpts);
  assert.equal(readSum.shortFile, 'app.mjs');
  assert.equal(readSum.fileUri, pathToFileURL(join(localWorkDir, 'src', 'app.mjs')).href);

  const grepSum = summarizeClaudeToolUse('Grep', { pattern: 'syncRemoteMirror', path: `${remoteSnapDir}/lib` }, pathOpts);
  assert.match(grepSum.detail, /lib/);

  const reduced = reduceClaudeEvents(
    [
      {
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'tu1', name: 'Grep', input: { pattern: 'hello', path: remoteSnapDir } },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: `${remoteSnapDir}/src/app.mjs:1:hello\n` },
          ],
        },
      },
      { type: 'result', subtype: 'success', is_error: false, result: 'Done' },
    ],
    { thread: mirrorThread },
  );
  const traceItem = reduced.items.find((it) => it.kind === 'trace');
  assert.ok(traceItem);
  const toolCall = traceItem.calls.find((c) => c.name === 'Grep');
  assert.ok(toolCall);
  assert.equal(String(toolCall.outputPreview || '').includes(remoteSnapDir), false, 'Remote snapshot prefix stripped from search output');
  assert.match(String(toolCall.outputPreview || ''), /src\/app\.mjs:1:hello/);
});

test('remote_mirror full Store & Engine lifecycle: Turn 1/2 resume + prompt injection, bare-sync serialization vs concurrent inference, cancel, archive cleanup, and Sidecar HTTP zero-dial E2E', async (t) => {
  const env = makeEnv(t, 'pt-mirror-life-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  const repoDir = join(env.tempRoot, 'repo-life');
  initRichGitRepo(repoDir);
  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-mirror-1';

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Mirror',
    directiveVersion: 24,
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
        maxBundleBytes: 10 * 1024 * 1024,
        snapshotTtlHours: 24,
        maxSnapshots: 8,
        cleanupMirrorOnArchive: true,
        serialOnly: false,
      },
    },
  });

  const spawned = [];
  const alivePids = new Set();
  let nextPid = 71001;
  let activeApplyCount = 0;
  let maxConcurrentApplies = 0;
  let maxConcurrentClaude = 0;

  harness.state.onApplyStart = async () => {
    activeApplyCount += 1;
    maxConcurrentApplies = Math.max(maxConcurrentApplies, activeApplyCount);
    await new Promise((r) => setTimeout(r, 40));
    activeApplyCount -= 1;
  };

  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      const sp = spawned.find((item) => item.pid === Number(pid));
      if (sp) await sp.kill();
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ spawnTarget, args, cwd, promptText, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      maxConcurrentClaude = Math.max(maxConcurrentClaude, alivePids.size);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      const runToken = tokMatch ? tokMatch[1] : `tok_${pid}`;
      appendClaudeHostEvent(eventsFilePath, { type: 'pt.ssh_meta', remotePid: 80000 + pid, runToken });
      const handle = {
        pid,
        args,
        inner,
        cwd,
        promptText,
        eventsFilePath,
        runToken,
        onExit,
        spawnCommand: `${spawnTarget.command} ${args.join(' ')}`,
        finish: (code = 0, sessionId = `sess-${pid}`, toolPath = '') => {
          if (!alivePids.has(pid)) return;
          alivePids.delete(pid);
          appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: sessionId });
          if (toolPath) {
            appendClaudeHostEvent(eventsFilePath, {
              type: 'assistant',
              message: { content: [{ type: 'tool_use', id: `tu-${pid}`, name: 'Read', input: { file_path: toolPath } }] },
            });
          }
          appendClaudeHostEvent(eventsFilePath, {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: sessionId,
            result: `Mirror review done (${pid})`,
          });
          return onExit?.({ code, signal: '' });
        },
        kill: () => {
          alivePids.delete(pid);
          return onExit?.({ code: null, signal: 'SIGTERM' });
        },
      };
      spawned.push(handle);
      return handle;
    },
  };

  // 1. Forbids createWorktree: true (400 zero side-effect) & images (400)
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: coordId,
        title: 'Illegal Worktree',
        taskPrompt: 'Check repo',
        createWorktree: true,
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_remote_mirror_worktree_forbidden',
  );
  assert.throws(
    () =>
      buildClaudeSshExecArgs({
        sshMode: 'remote_mirror',
        hasImageAttachments: true,
        images: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }],
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_remote_mirror_images_forbidden',
  );
  assert.equal(existsSync(join(repoDir, '.agents', 'rules', 'project-memory.md')), false, 'remote_mirror must skip rule/memory creation into checkout');

  // 2. Dispatch two concurrent threads when serialOnly=false -> bare syncs serialize (maxConcurrentApplies === 1) while remote claude runs concurrently (maxConcurrentClaude === 2)
  const [thr1, thr2] = await Promise.all([
    dispatchThread({
      workspacePath: repoDir,
      coordinatorId: coordId,
      threadType: 'review',
      createWorktree: false,
      title: 'Mirror One',
      taskPrompt: 'Inspect src/app.mjs',
      claudeDeps,
    }),
    dispatchThread({
      workspacePath: repoDir,
      coordinatorId: coordId,
      threadType: 'review',
      createWorktree: false,
      title: 'Mirror Two',
      taskPrompt: 'Inspect README.md',
      claudeDeps,
    }),
  ]);
  assert.equal(maxConcurrentApplies, 1, 'Same host:repoHash bare mirror syncs MUST serialize');
  assert.equal(maxConcurrentClaude, 2, 'Remote Claude inference MUST run concurrently when serialOnly=false');
  assert.equal(thr1.claude?.ssh?.mode, 'remote_mirror');
  assert.equal(
    thr1.claude?.ssh?.mirrorSnapshotDir || '',
    `${harness.remotePosixRoot}/snapshots/${thr1.claude?.ssh?.mirrorRepoHash}/${sanitizeRemoteMirrorSnapshotName(thr1.threadId)}`,
  );
  const sp1 = spawned.find((s) => s.inner.includes(thr1.claude.ssh.mirrorSnapshotDir));
  assert.ok(sp1, 'Expected spawn entry for thr1');
  assert.match(sp1.inner, /'--permission-mode' 'dontAsk' '--tools' 'Read,Grep,Glob'/);
  assert.match(sp1.inner, /'--strict-mcp-config' '--disallowedTools' 'mcp__\*'/);
  assert.match(sp1.promptText, /remote_mirror/);
  assert.match(sp1.promptText, /without `\.git\/` metadata/);
  assert.match(sp1.inner, new RegExp(`cd '${thr1.claude.ssh.mirrorSnapshotDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));

  // Complete Turn 1 for thr1 with a remote Read event & confirm local reverse fileUri
  await sp1.finish(0, 'sess-mirror-1', `${thr1.claude.ssh.mirrorSnapshotDir}/src/app.mjs`);
  await new Promise((r) => setTimeout(r, 30));
  const detail1 = loadRegistry({ bypassCache: true }).threads[thr1.threadId];
  assert.equal(detail1.claude.sessionId, 'sess-mirror-1');

  // Cancel thr2 cleanly via remote PID + runToken
  const cancelRes = await cancelThread(
    {
      threadId: thr2.threadId,
      workspacePath: repoDir,
      coordinatorId: coordId,
    },
    {
      claudeDeps,
      killClaudeProcessTree: claudeDeps.killClaudeProcessTree,
    },
  );
  assert.equal(cancelRes.ok, true);
  assert.ok(harness.state.killCalls >= 1, 'Cancel must dispatch remote PID kill');

  // 3. Turn 2 follow-up on thr1: modify file -> incremental sync + `--resume sess-mirror-1`!
  const validPngB64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: thr1.threadId,
        workspacePath: repoDir,
        coordinatorId: coordId,
        message: 'Check attached image',
        attachments: [{ kind: 'image', name: 'b.png', mimeType: 'image/png', dataBase64: validPngB64 }],
        claudeDeps,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_remote_mirror_images_forbidden',
  );

  writeFileSync(join(repoDir, 'src', 'app.mjs'), 'export const v = 99;\n', 'utf8');
  const sendRes = await sendThreadMessage({
    threadId: thr1.threadId,
    workspacePath: repoDir,
    coordinatorId: coordId,
    message: 'Re-read src/app.mjs after my edit',
    claudeDeps,
  });
  assert.equal(sendRes.ok, true);
  const sp3 = spawned[spawned.length - 1];
  assert.match(sp3.inner, /'--resume' 'sess-mirror-1'/);
  const diskSnap1 = join(
    harness.remoteMirrorDiskRoot,
    'snapshots',
    thr1.claude.ssh.mirrorRepoHash,
    sanitizeRemoteMirrorSnapshotName(thr1.threadId),
  );
  assert.equal(readFileSync(join(diskSnap1, 'src', 'app.mjs'), 'utf8'), 'export const v = 99;\n');
  await sp3.finish(0, 'sess-mirror-1', `${thr1.claude.ssh.mirrorSnapshotDir}/src/app.mjs`);
  await new Promise((r) => setTimeout(r, 30));

  // 4. Archive thr1 -> triggers cleanupRemoteMirrorSnapshot when cleanupMirrorOnArchive=true
  await archiveThread(thr1.threadId, {
    workspacePath: repoDir,
    coordinatorId: coordId,
    claudeDeps,
  });
  assert.equal(existsSync(diskSnap1), false, 'Archive with cleanupMirrorOnArchive=true must delete remote snapshot');
  assert.ok(harness.state.cleanupCalls >= 1);

  // 5. Project-level `mode: 'inherit'` inherits global remote_mirror settings, and Sidecar HTTP preview + probe make 0 SSH calls
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    workspacePath: repoDir,
    claude: { transport: 'ssh', ssh: { mode: 'inherit' } },
  });

  // Sidecar HTTP test (driver subprocess with mocked sidecar_sdk & zero real SSH)
  const sshLogFile = join(env.tempRoot, 'sidecar-ssh-dials.log');
  const mockSshScript = join(env.tempRoot, 'sidecar-ssh-stub.mjs');
  writeFileSync(
    mockSshScript,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(sshLogFile)}, process.argv.slice(2).join(' ') + '\\n');\n`,
    'utf8',
  );
  const sdkStub = join(env.tempRoot, 'sdk-stub.mjs');
  writeFileSync(
    sdkStub,
    `export class Response { constructor(body, init = {}) { this.body = body; this.init = init; } }
export class SidecarApp {
  constructor() { globalThis.__PT_ROUTES = []; }
  page() {}
  api(path, handler, method) { globalThis.__PT_ROUTES.push({ path, handler, method: String(method || 'GET').toUpperCase() }); }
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

  // GET /api/claude_probe returns remote_mirror mode cleanly with 0 SSH dials
  const probeGet = await reqJson(
    `/api/claude_probe?workspaceKey=${encodeURIComponent(scopeKey)}&workspacePath=${encodeURIComponent(repoDir)}&coordinatorId=${encodeURIComponent(coordId)}`,
  );
  assert.equal(probeGet.status, 200);
  assert.equal(probeGet.json.claude.sshMode, 'remote_mirror');
  assert.equal(existsSync(sshLogFile), false, 'GET /api/claude_probe must trigger 0 SSH dials');

  // POST /api/claude_ssh_preview returns remote_mirror dirty diff stats with 0 SSH dials
  const previewHttp = await reqJson('/api/claude_ssh_preview', {
    method: 'POST',
    body: JSON.stringify({
      workspaceKey: scopeKey,
      workspacePath: repoDir,
      coordinatorId: coordId,
    }),
  });
  assert.equal(previewHttp.status, 200);
  assert.equal(previewHttp.json.ok, true);
  assert.equal(previewHttp.json.sshMode, 'remote_mirror');
  assert.equal(previewHttp.json.includedFiles.includes('src/app.mjs'), true);
  assert.equal(existsSync(sshLogFile), false, 'POST /api/claude_ssh_preview must trigger 0 SSH dials');

  // Changing global mirrorRoot invalidates probe cache in handleSaveSettings cleanly
  const saveMirrorRoot = await reqJson('/api/settings_save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'global',
      section: 'claude',
      claude: {
        ssh: { mirrorRoot: '/srv/other-mirrors' },
      },
    }),
  });
  assert.equal(saveMirrorRoot.json.ok, true);
  assert.equal(saveMirrorRoot.json.claudeProbe.checked, false);

  // Confirm settings reject serialOnly=true concurrent lock conflict (409) as final lock check
  saveSettings({
    scope: 'global',
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        serialOnly: true,
      },
    },
  });
  const s1 = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadType: 'review',
    createWorktree: false,
    title: 'Serial Holder',
    taskPrompt: 'Hold serial lock',
    claudeDeps,
  });
  const activeLock = queryActiveInFlightLockInDb(openStoreDb(), {
    lockKind: 'claude_ssh_serial',
    lockKey: s1.claude.ssh.serialLockKey,
  });
  assert.ok(activeLock, 'serialOnly=true must claim global host in-flight lock');
  await assert.rejects(
    () =>
      dispatchThread({
        workspacePath: repoDir,
        coordinatorId: coordId,
        threadType: 'review',
        createWorktree: false,
        title: 'Serial Contender',
        taskPrompt: 'Should fail 409',
        claudeDeps,
      }),
    (err) => err.statusCode === 409 && err.code === 'claude_ssh_serial_busy',
  );
  await spawned[spawned.length - 1].finish(0, 'sess-serial-1');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s1.claude.ssh.mode, 'remote_mirror');
});

test('thr-619 P0/P1/P2/P3 regressions: POSIX sh -n syntax, deleted/committed .env & secret purge, zero raw Git history, shallow clone, subdir targetDir, cross-repo GC isolation, noop exit-75 & fallback, and numeric/cache guards', async (t) => {
  const env = makeEnv(t, 'pt-mirror-sec-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  // P0-1 + P2-2/P2-3/P2-4/P2-7/P2-8/P2-9/P3 static + real POSIX `sh -n` syntax checks on all 3 generated scripts
  const qScript = unwrapExecShC(
    buildMirrorQueryRemoteCommand({
      mirrorRoot: '~/.apt-mirrors',
      repoHash: '0123456789abcdef',
      safeName: 'th-thr-sec-1',
      snapshotOid: 'a'.repeat(40),
    }),
  );
  const applyScript = unwrapExecShC(
    buildMirrorApplyRemoteCommand({
      mirrorRoot: '~/.apt-mirrors',
      repoHash: '0123456789abcdef',
      safeName: 'th-thr-sec-1',
      snapshotOid: 'a'.repeat(40),
      hasBundle: true,
      skipCheckout: false,
      snapshotTtlHours: 24,
      maxSnapshots: 8,
      skipSafeNames: ['th-thr-2'],
    }),
  );
  const noopScript = unwrapExecShC(
    buildMirrorApplyRemoteCommand({
      mirrorRoot: '~/.apt-mirrors',
      repoHash: '0123456789abcdef',
      safeName: 'th-thr-sec-1',
      snapshotOid: 'a'.repeat(40),
      hasBundle: false,
      skipCheckout: true,
    }),
  );
  const cleanupScript = unwrapExecShC(
    buildMirrorCleanupRemoteCommand({
      mirrorRoot: '~/.apt-mirrors',
      repoHash: '0123456789abcdef',
      safeName: 'th-thr-sec-1',
    }),
  );

  const applyRawScript = unwrapExecShC(
    buildMirrorApplyRemoteCommand({
      mirrorRoot: '~/.apt-mirrors',
      repoHash: '0123456789abcdef',
      safeName: 'th-thr-sec-1',
      snapshotOid: 'a'.repeat(40),
      hasBundle: true,
      base64Bundle: false,
      skipCheckout: false,
      snapshotTtlHours: 24,
      maxSnapshots: 8,
      skipSafeNames: ['th-thr-2'],
    }),
  );

  // Structural assertions (passes regardless of external sh binary availability)
  assert.equal(qScript.includes('--format="PT_MIRROR_REF=%(objectname)"'), true);
  assert.equal(qScript.includes('--format="PT_MIRROR_REF=%H"'), true);
  assert.equal(/--format=PT_MIRROR_REF=%\(objectname\)/.test(qScript), false, 'P0-1: unquoted %(objectname) is a POSIX sh syntax error');
  for (const s of [qScript, applyScript, applyRawScript, noopScript, cleanupScript]) {
    assert.match(s, /umask 077/);
    assert.match(s, /LC_ALL=C/);
    assert.match(s, /GIT_CONFIG_NOSYSTEM=1/);
    assert.match(s, /GIT_CONFIG_GLOBAL=\/dev\/null/);
    assert.match(s, /GIT_LFS_SKIP_SMUDGE=1/);
    assert.match(s, /-c gc\.auto=0 -c maintenance\.auto=false "\$@" 9>&-/);
  }
  assert.match(applyScript, /chmod 700 "\$MIRROR_RAW"/);
  assert.equal(applyScript.includes('flock -w'), false, 'P2-F: BusyBox flock does not support -w');
  assert.equal(cleanupScript.includes('flock -w'), false, 'P2-F: BusyBox flock does not support -w');
  assert.match(applyScript, /while ! flock -n 9 2>\/dev\/null/);
  assert.match(applyScript, /LOCK_TOK_FILE="\$LOCK_DIR\/token"/);
  assert.match(applyScript, /mkdir "\$LOCK_DIR"/);
  assert.match(applyScript, /CUR_LOCK_TOK=.*LOCK_TOKEN/);
  assert.match(applyScript, /\( GIT_INDEX_FILE="\$TMP_IDX"; export GIT_INDEX_FILE; rgit /);
  assert.equal(/\bGIT_INDEX_FILE="\$TMP_IDX" rgit\b/.test(applyScript), false, 'P2-F: dash/FreeBSD subshell export required for function rgit');
  assert.match(applyScript, /rm -f "\$META_FILE"/);
  assert.match(applyScript, /for stale_g in "\$SNAP_REPO_DIR"\/\.trash-\* "\$SNAP_REPO_DIR"\/\.stage-\* "\$SNAP_REPO_DIR"\/\.old-\*/);
  assert.match(applyScript, /rm -f "\$META_DIR\/\$bname\.oid" "\$LEASE_F".*GC_TRASH=.*mv "\$p" "\$GC_TRASH"/s);
  assert.match(applyScript, /rgit --git-dir="\$BARE_DIR" repack -Ad/);
  assert.match(applyScript, /rgit --git-dir="\$BARE_DIR" prune --expire=now/);
  assert.match(applyScript, /trap 'on_sig_mirror' HUP INT TERM/);
  assert.equal(applyScript.includes('$(cd "$SNAP_BASE" && ls'), false, 'P3: forbidden $(ls ...) in GC');
  assert.match(noopScript, /\[ -d "\$SNAP_DIR" \] \|\| exit 75/);
  assert.match(noopScript, /CUR_SNAP_META=\$\(cat "\$META_FILE" 2>\/dev\/null \| tr -d/);
  assert.match(noopScript, /\[ "\$CUR_SNAP_META" = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' \] \|\| exit 75/);
  assert.match(noopScript, /touch -c "\$SNAP_DIR"/);
  // P2-E/F/G: cleanup also holds repoHash lock, deletes meta before .trash mv, and compacts bare repo
  assert.match(cleanupScript, /while ! flock -n 9 2>\/dev\/null/);
  assert.match(cleanupScript, /LOCK_TOK_FILE="\$LOCK_DIR\/token"/);
  assert.match(cleanupScript, /rm -f "\$META_FILE" "\$LEASE_FILE".*mv "\$SNAP_DIR" "\$TRASH_DIR"/s);
  assert.match(cleanupScript, /rgit --git-dir="\$BARE_DIR" repack -Ad/);
  assert.match(cleanupScript, /rgit --git-dir="\$BARE_DIR" prune --expire=now/);

  const shCandidate = [
    'C:\\Program Files\\Git\\bin\\sh.exe',
    'C:\\Program Files\\Git\\usr\\bin\\sh.exe',
    'sh',
  ].find((p) => p === 'sh' || existsSync(p));
  const shProbe = spawnSync(shCandidate, ['-n'], { input: 'echo ok\n', encoding: 'utf8' });
  if (!shProbe.error && shProbe.status === 0) {
    for (const [label, script] of [
      ['query', qScript],
      ['apply-b64', applyScript],
      ['apply-raw', applyRawScript],
      ['noop', noopScript],
      ['cleanup', cleanupScript],
    ]) {
      const checkRes = spawnSync(shCandidate, ['-n'], { input: script, encoding: 'utf8' });
      assert.equal(checkRes.status, 0, `POSIX sh -n failed for ${label}: ${checkRes.stderr}`);
    }
  }

  // P3: snapshot name collision disambiguation + invalid git ref char rejection
  const sanColon = sanitizeRemoteMirrorSnapshotName('thr:1');
  const sanUnder = sanitizeRemoteMirrorSnapshotName('thr_1');
  assert.notEqual(sanColon, sanUnder, 'Sanitized names replacing unsafe chars must append hash to avoid collisions');
  assert.equal(sanitizeRemoteMirrorSnapshotName('thr-101'), 'th-thr-101');
  assert.equal(sanitizeRemoteMirrorSnapshotName('th-foo'), 'th-th-foo');
  assert.equal(/\.lock$/i.test(sanitizeRemoteMirrorSnapshotName('bad.lock')), false);
  assert.equal(sanitizeRemoteMirrorSnapshotName('foo..bar').includes('..'), false);
  assert.equal(sanitizeRemoteMirrorSnapshotName('x'.repeat(120)).length <= 99, true);

  // P2-6: strict finite integer maxBundleBytes validation & dual preview estimates
  const repoMain = join(env.tempRoot, 'repo-sec-main');
  mkdirSync(join(repoMain, 'src', 'nested'), { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: repoMain, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoMain, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoMain, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoMain, stdio: 'ignore' });

  // Commit historical secret in commit 1, then remove secret cleanly in commit 2;
  // also commit `.env` & `.env.local` & `deleted.env` directly into HEAD!
  const histSecret = ['sk', 'ant', 'api03', 'HISTONLYSECRET1234567890ABCDEF'].join('-');
  writeFileSync(join(repoMain, 'src', 'hist.mjs'), `export const k = "${histSecret}";\n`, 'utf8');
  writeFileSync(join(repoMain, 'src', 'big-clean.txt'), 'A'.repeat(3000), 'utf8');
  writeFileSync(join(repoMain, '.env'), 'SECRET_ENV=committed\n', 'utf8');
  writeFileSync(join(repoMain, '.env.local'), 'LOCAL_ENV=committed\n', 'utf8');
  writeFileSync(join(repoMain, 'deleted.env'), 'DEL_ENV=committed\n', 'utf8');
  writeFileSync(join(repoMain, 'README.md'), '# Root Doc\n', 'utf8');
  execFileSync('git', ['add', '-f', '.'], { cwd: repoMain, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'c1 with historical secret and .env'], { cwd: repoMain, stdio: 'ignore' });

  writeFileSync(join(repoMain, 'src', 'hist.mjs'), 'export const k = process.env.MY_KEY;\n', 'utf8');
  execFileSync('git', ['rm', '-f', 'deleted.env'], { cwd: repoMain, stdio: 'ignore' });
  writeFileSync(join(repoMain, 'src', 'nested', 'mod.mjs'), 'export const n = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoMain, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'c2 removes historical secret and deletes deleted.env'], { cwd: repoMain, stdio: 'ignore' });

  for (const badMax of [Number.NaN, '10mb', -100, 1.5, 512]) {
    await assert.rejects(
      () => previewRemoteMirrorSync({ repoRoot: repoMain, targetDir: repoMain, maxBundleBytes: badMax }),
      { statusCode: 400 },
    );
    await assert.rejects(
      () =>
        syncRemoteMirror({
          threadId: 'thr-bad-max',
          host: 'work-vm',
          sshBinaryPath: fakeSsh,
          repoRoot: repoMain,
          targetDir: repoMain,
          maxBundleBytes: badMax,
          execFileFn: harness.execFileShim,
          spawnFn: harness.spawnShim,
          skipSystemPathLookup: true,
        }),
      { statusCode: 400 },
    );
  }

  // Subdirectory targetDir (P1-3) + small dirty edit + sibling README deletion -> accurate whole-tree budget check
  writeFileSync(join(repoMain, 'src', 'nested', 'mod.mjs'), 'export const n = 2;\n', 'utf8');
  unlinkSync(join(repoMain, 'README.md'));
  const prevBudget = await previewRemoteMirrorSync({
    repoRoot: repoMain,
    targetDir: join(repoMain, 'src'),
    maxBundleBytes: 2048,
  });
  assert.equal(prevBudget.checkoutRoot, realpathSync(repoMain));
  assert.equal(prevBudget.estimatedDirtyBytes, Buffer.byteLength('export const n = 2;\n'));
  assert.ok(prevBudget.estimatedFirstSyncBytes > 3000);
  assert.equal(prevBudget.overLimit, true, 'overLimit must reflect whole-tree first sync budget vs maxBundleBytes');

  // Sync from subdirectory `src/` -> zero history leak (orphan commit, zero .env, zero README.md, zero histSecret!)
  const syncOrphan = await syncRemoteMirror({
    threadId: 'thr-sec-orphan',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoMain,
    targetDir: join(repoMain, 'src'),
    maxBundleBytes: 1024 * 1024,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  const mainRepoHash = syncOrphan.repoHash;
  const bareMainDisk = join(harness.remoteMirrorDiskRoot, `${mainRepoHash}.git`);
  const snapOrphanDisk = join(harness.remoteMirrorDiskRoot, 'snapshots', mainRepoHash, 'th-thr-sec-orphan');
  assert.equal(syncOrphan.syncMode, 'full');
  assert.equal(syncOrphan.checkoutRoot, realpathSync(repoMain));
  assert.equal(existsSync(join(snapOrphanDisk, '.env')), false, 'Committed .env MUST be stripped from filtered tree');
  assert.equal(existsSync(join(snapOrphanDisk, '.env.local')), false, 'Committed .env.local MUST be stripped');
  assert.equal(existsSync(join(snapOrphanDisk, 'deleted.env')), false);
  assert.equal(existsSync(join(snapOrphanDisk, 'README.md')), false, 'Root deletion must apply cleanly from subdir targetDir');
  assert.equal(readFileSync(join(snapOrphanDisk, 'src', 'nested', 'mod.mjs'), 'utf8'), 'export const n = 2;\n');

  const commitCountRemote = Number(
    execFileSync('git', ['--git-dir', bareMainDisk, 'rev-list', '--count', '--all'], { encoding: 'utf8' }).trim(),
  );
  assert.equal(commitCountRemote, 1, 'Remote bare repo must hold ONLY 1 orphan commit with ZERO raw Git history');
  const remoteParents = execFileSync(
    'git',
    ['--git-dir', bareMainDisk, 'rev-list', '--parents', '-n', '1', syncOrphan.snapshotOid],
    { encoding: 'utf8' },
  ).trim().split(/\s+/);
  assert.equal(remoteParents.length, 1, 'Initial filtered snapshot commit must be a pure parentless orphan');
  const revPickaxe = execFileSync('git', ['--git-dir', bareMainDisk, 'log', '--all', '-S', histSecret, '--format=%H'], { encoding: 'utf8' }).trim();
  assert.equal(revPickaxe, '', 'Historical secret must NOT appear anywhere in remote bare objects/history');
  const logOut = execFileSync('git', ['--git-dir', bareMainDisk, 'log', '--all', '--grep=c1', '--format=%H'], { encoding: 'utf8' }).trim();
  assert.equal(logOut, '', 'Original raw git commit messages must NOT leak to remote bare repo');

  // Turn 2 edit -> uses APT independent local cache chain (S1 -> S2) without touching user `.git/`!
  writeFileSync(join(repoMain, 'src', 'nested', 'mod.mjs'), 'export const n = 3;\n', 'utf8');
  const syncChain2 = await syncRemoteMirror({
    threadId: 'thr-sec-orphan',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoMain,
    targetDir: repoMain,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncChain2.syncMode, 'incremental');
  assert.equal(syncChain2.basisCount, 1);
  assert.equal(
    execFileSync('git', ['--git-dir', bareMainDisk, 'rev-parse', `${syncChain2.snapshotOid}^`], { encoding: 'utf8' }).trim(),
    syncOrphan.snapshotOid,
    'Incremental commit S2 parent must strictly point to sanitized commit S1',
  );

  // P2-4 & P2-5: noop exit-75 re-checkout + bare_cached fail fallback to full orphan bundle + remote lock busy 73 -> 409
  harness.state.simulateDropSnapDirAfterQueryOnce = true;
  const syncNoopRecovered = await syncRemoteMirror({
    threadId: 'thr-sec-orphan',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoMain,
    targetDir: repoMain,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncNoopRecovered.syncMode, 'bare_cached');
  assert.equal(existsSync(join(snapOrphanDisk, 'src', 'nested', 'mod.mjs')), true);

  rmSync(snapOrphanDisk, { recursive: true, force: true });
  harness.state.simulateApplyFailOnceCode = 76;
  const syncBareFallback = await syncRemoteMirror({
    threadId: 'thr-sec-orphan',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoMain,
    targetDir: repoMain,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(syncBareFallback.syncMode, 'full', 'Failed bare_cached must fall back once to full orphan bundle');

  harness.state.simulateLockBusyOnce = true;
  writeFileSync(join(repoMain, 'src', 'nested', 'mod.mjs'), 'export const n = 4;\n', 'utf8');
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-sec-orphan',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoMain,
        targetDir: repoMain,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 409 && err.code === 'claude_ssh_mirror_sync_busy',
  );

  // P1-2: Committed unmodified text file containing hardcoded AWS key MUST fail closed 400 (even with 0 dirty edits)
  const committedAws = ['AKIA', '1234567890ABCDEF'].join('');
  writeFileSync(join(repoMain, 'src', 'committed-leak.mjs'), `export const aws = "${committedAws}";\n`, 'utf8');
  execFileSync('git', ['add', 'src/committed-leak.mjs'], { cwd: repoMain, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'commit unmodified secret'], { cwd: repoMain, stdio: 'ignore' });
  const callsBeforeCommittedSecret = harness.state.queryCalls;
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-committed-sec',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoMain,
        targetDir: repoMain,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) =>
      err.statusCode === 400 &&
      err.code === 'claude_ssh_secret_detected' &&
      err.findings?.[0]?.path === 'src/committed-leak.mjs',
  );
  assert.equal(harness.state.queryCalls, callsBeforeCommittedSecret, 'Zero SSH dials on committed secret detection');

  // P2-1: Native support for `--depth=1` shallow clones (both full Turn 1 & incremental Turn 2)
  const shallowSource = join(env.tempRoot, 'shallow-src');
  initRichGitRepo(shallowSource);
  writeFileSync(join(shallowSource, 'src', 'app.mjs'), 'export const v = 10;\n', 'utf8');
  execFileSync('git', ['add', 'src/app.mjs'], { cwd: shallowSource, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'c2 for shallow'], { cwd: shallowSource, stdio: 'ignore' });
  const shallowClone = join(env.tempRoot, 'shallow-clone');
  execFileSync('git', ['clone', '--depth=1', pathToFileURL(shallowSource).href, shallowClone], { stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: shallowClone, stdio: 'ignore' });

  const sClone1 = await syncRemoteMirror({
    threadId: 'thr-shallow-1',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: shallowClone,
    targetDir: shallowClone,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(sClone1.syncMode, 'full');
  writeFileSync(join(shallowClone, 'src', 'app.mjs'), 'export const v = 11;\n', 'utf8');
  const sClone2 = await syncRemoteMirror({
    threadId: 'thr-shallow-1',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: shallowClone,
    targetDir: shallowClone,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(sClone2.syncMode, 'incremental');

  // P1-4: Cross-repo namespace isolation (same threadId 'thr-shallow-1' in two repos never collide or GC each other)
  const repoOther = join(env.tempRoot, 'repo-iso-other');
  initRichGitRepo(repoOther);
  const sOther = await syncRemoteMirror({
    threadId: 'thr-shallow-1',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoOther,
    targetDir: repoOther,
    maxSnapshots: 1,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.notEqual(sOther.repoHash, sClone2.repoHash);
  assert.equal(
    existsSync(join(harness.remoteMirrorDiskRoot, 'snapshots', sClone2.repoHash, 'th-thr-shallow-1', 'src', 'app.mjs')),
    true,
    'Repo B maxSnapshots=1 GC must NEVER touch Repo A snapshot with same threadId',
  );

  // Partial clone & SHA-256 repo error codes
  execFileSync('git', ['config', 'extensions.partialclone', 'origin'], { cwd: shallowClone, stdio: 'ignore' });
  await assert.rejects(
    () =>
      previewRemoteMirrorSync({
        repoRoot: shallowClone,
        targetDir: shallowClone,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_remote_mirror_partial_clone_unsupported',
  );

  const sha256Repo = join(env.tempRoot, 'repo-sha256');
  mkdirSync(sha256Repo, { recursive: true });
  let sha256Inited = false;
  try {
    execFileSync('git', ['init', '--object-format=sha256'], { cwd: sha256Repo, stdio: 'ignore' });
    sha256Inited = true;
  } catch {
    sha256Inited = false;
  }
  if (sha256Inited) {
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: sha256Repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: sha256Repo, stdio: 'ignore' });
    writeFileSync(join(sha256Repo, 'a.txt'), 'hi\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: sha256Repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: sha256Repo, stdio: 'ignore' });
    await assert.rejects(
      () => previewRemoteMirrorSync({ repoRoot: sha256Repo, targetDir: sha256Repo }),
      (err) => err.statusCode === 400 && err.code === 'claude_ssh_remote_mirror_unsupported_repo_format',
    );
  }
});

test('thr-631 P2-A..P2-H security and portability regressions: git-replace secret bypass, concurrent cold-cache worktrees, corrupt cache self-healing, --no-renames, noop meta verification, chain depth cap, and archive compaction', async (t) => {
  const { readFileSync: nodeReadFileSync, renameSync: nodeRenameSync } = await import('node:fs');
  const engineIdx = await import('../lib/engines/index.mjs');
  assert.equal(engineIdx.CLAUDE_SSH_MIRROR_MAX_CHAIN_DEPTH, 32);

  const env = makeEnv(t, 'pt-mirror-p2-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);
  const customCacheRoot = join(env.tempRoot, 'custom-mirror-cache');

  // 1. P2-A: GIT_NO_REPLACE_OBJECTS=1 must defeat `git replace` masking of a committed secret blob
  const repoReplace = join(env.tempRoot, 'repo-replace');
  initRichGitRepo(repoReplace);
  const realSecret = ['sk', 'ant', 'api03', 'REPLACETHR631SECRET1234567890A'].join('-');
  writeFileSync(join(repoReplace, 'src', 'clean-donor.mjs'), 'export const safe = 1;\n', 'utf8');
  writeFileSync(join(repoReplace, 'src', 'replaced-secret.mjs'), `export const key = "${realSecret}";\n`, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoReplace, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add donor and secret'], { cwd: repoReplace, stdio: 'ignore' });
  const cleanBlobOid = execFileSync('git', ['rev-parse', 'HEAD:src/clean-donor.mjs'], {
    cwd: repoReplace,
    encoding: 'utf8',
  }).trim();
  const secretBlobOid = execFileSync('git', ['rev-parse', 'HEAD:src/replaced-secret.mjs'], {
    cwd: repoReplace,
    encoding: 'utf8',
  }).trim();
  execFileSync('git', ['replace', secretBlobOid, cleanBlobOid], { cwd: repoReplace, stdio: 'ignore' });
  const spoofedRead = execFileSync('git', ['cat-file', '-p', 'HEAD:src/replaced-secret.mjs'], {
    cwd: repoReplace,
    encoding: 'utf8',
  });
  assert.equal(spoofedRead.includes('REPLACETHR631SECRET'), false, 'Default git without GIT_NO_REPLACE_OBJECTS sees clean blob');

  await assert.rejects(
    () => previewRemoteMirrorSync({ repoRoot: repoReplace, targetDir: repoReplace }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected',
  );
  await assert.rejects(
    () =>
      syncRemoteMirror({
        threadId: 'thr-p2a-replace',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        repoRoot: repoReplace,
        targetDir: repoReplace,
        localMirrorCacheDir: customCacheRoot,
        execFileFn: harness.execFileShim,
        spawnFn: harness.spawnShim,
        skipSystemPathLookup: true,
      }),
    (err) => err.statusCode === 400 && err.code === 'claude_ssh_secret_detected',
  );

  // 2. P2-D: --no-renames ensures renamed-and-add-N old file never leaks into snapshot
  const repoRename = join(env.tempRoot, 'repo-rename');
  initRichGitRepo(repoRename);
  writeFileSync(join(repoRename, 'src', 'legacy-old.mjs'), 'export const leg = 42;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoRename, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add legacy-old'], { cwd: repoRename, stdio: 'ignore' });
  nodeRenameSync(join(repoRename, 'src', 'legacy-old.mjs'), join(repoRename, 'src', 'modern-new.mjs'));
  execFileSync('git', ['add', '-N', 'src/modern-new.mjs'], { cwd: repoRename, stdio: 'ignore' });
  const rRename = await syncRemoteMirror({
    threadId: 'thr-p2d-rename',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoRename,
    targetDir: repoRename,
    localMirrorCacheDir: customCacheRoot,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  const renameSafeName = sanitizeRemoteMirrorSnapshotName('thr-p2d-rename');
  const renameSnapDir = join(harness.remoteMirrorDiskRoot, 'snapshots', rRename.repoHash, renameSafeName);
  assert.equal(existsSync(join(renameSnapDir, 'src', 'modern-new.mjs')), true);
  assert.equal(existsSync(join(renameSnapDir, 'src', 'legacy-old.mjs')), false, 'P2-D: old path after rename + add -N must be removed');

  // 3. P2-B + P2-C + P2-H: concurrent Promise.all initial sync across two worktrees on empty cache
  const repoConc = join(env.tempRoot, 'repo-concurrent');
  initRichGitRepo(repoConc);
  const wtConcB = join(env.tempRoot, 'repo-concurrent-wt-b');
  execFileSync('git', ['worktree', 'add', '-b', 'feat-conc-b', wtConcB], { cwd: repoConc, stdio: 'ignore' });
  writeFileSync(join(repoConc, 'src', 'wt-a-only.mjs'), 'export const a = 1;\n', 'utf8');
  writeFileSync(join(wtConcB, 'src', 'wt-b-only.mjs'), 'export const b = 2;\n', 'utf8');
  const concCacheRoot = join(env.tempRoot, 'concurrent-cold-cache');
  const [resConcA, resConcB] = await Promise.all([
    syncRemoteMirror({
      threadId: 'thr-conc-a',
      host: 'work-vm',
      sshBinaryPath: fakeSsh,
      mirrorRoot: harness.remotePosixRoot,
      repoRoot: repoConc,
      targetDir: repoConc,
      localMirrorCacheDir: concCacheRoot,
      execFileFn: harness.execFileShim,
      spawnFn: harness.spawnShim,
      skipSystemPathLookup: true,
    }),
    syncRemoteMirror({
      threadId: 'thr-conc-b',
      host: 'work-vm',
      sshBinaryPath: fakeSsh,
      mirrorRoot: harness.remotePosixRoot,
      repoRoot: wtConcB,
      targetDir: wtConcB,
      localMirrorCacheDir: concCacheRoot,
      execFileFn: harness.execFileShim,
      spawnFn: harness.spawnShim,
      skipSystemPathLookup: true,
    }),
  ]);
  assert.equal(resConcA.repoHash, resConcB.repoHash);
  const concASafeName = sanitizeRemoteMirrorSnapshotName('thr-conc-a');
  const concBSafeName = sanitizeRemoteMirrorSnapshotName('thr-conc-b');
  const snapConcA = join(harness.remoteMirrorDiskRoot, 'snapshots', resConcA.repoHash, concASafeName);
  const snapConcB = join(harness.remoteMirrorDiskRoot, 'snapshots', resConcB.repoHash, concBSafeName);
  assert.equal(existsSync(join(snapConcA, 'src', 'wt-a-only.mjs')), true);
  assert.equal(existsSync(join(snapConcA, 'src', 'wt-b-only.mjs')), false);
  assert.equal(existsSync(join(snapConcB, 'src', 'wt-b-only.mjs')), true);
  assert.equal(existsSync(join(snapConcB, 'src', 'wt-a-only.mjs')), false);

  // Verify isolated local cache config core.sharedRepository=0600 and alternates exist
  const concCacheBare = join(concCacheRoot, `${resConcA.repoHash}.git`);
  const sharedCfg = execFileSync('git', ['--git-dir', concCacheBare, 'config', '--local', '--get', 'core.sharedRepository'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(sharedCfg, '0600');
  assert.equal(existsSync(join(concCacheBare, 'objects', 'info', 'alternates')), true);
  if (process.platform !== 'win32') {
    assert.equal(statSync(concCacheRoot).mode & 0o777, 0o700);
    assert.equal(statSync(concCacheBare).mode & 0o777, 0o700);
  }

  // Corrupt local cache HEAD (while keeping objects/) + stale marker -> next sync self-heals by quarantining corrupt dir and rebuilding
  writeFileSync(join(concCacheBare, '.stale-corrupt-marker'), 'corrupt-cache\n', 'utf8');
  writeFileSync(join(concCacheBare, 'HEAD'), 'BROKEN_HEAD_DATA\n', 'utf8');
  writeFileSync(join(repoConc, 'src', 'wt-a-only.mjs'), 'export const a = 2;\n', 'utf8');
  const healedSync = await syncRemoteMirror({
    threadId: 'thr-conc-a',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoConc,
    targetDir: repoConc,
    localMirrorCacheDir: concCacheRoot,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(healedSync.ok, true);
  assert.equal(
    existsSync(join(concCacheBare, '.stale-corrupt-marker')),
    false,
    'P2-C: corrupt local cache dir must be quarantined & replaced with clean rebuild',
  );
  assert.match(nodeReadFileSync(join(concCacheBare, 'HEAD'), 'utf8'), /^ref: refs\/heads\//);
  assert.equal(existsSync(join(concCacheBare, 'objects')), true);

  // 4. P2-E: noop must exit 75 when .meta/<safeName>.oid mismatches under TOCTOU race and auto-fallback to bare_cached
  const metaPathConcA = join(harness.remoteMirrorDiskRoot, 'snapshots', resConcA.repoHash, '.meta', `${concASafeName}.oid`);
  harness.state.simulateCorruptMetaAfterQueryOnce = true;
  const beforeApplyLen = harness.state.applyHistory.length;
  const noopHeal = await syncRemoteMirror({
    threadId: 'thr-conc-a',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoConc,
    targetDir: repoConc,
    localMirrorCacheDir: concCacheRoot,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  assert.equal(noopHeal.syncMode, 'bare_cached');
  assert.equal(noopHeal.bundleBytes, 0);
  const recentApplies = harness.state.applyHistory.slice(beforeApplyLen);
  assert.equal(recentApplies.length, 2);
  assert.equal(recentApplies[0].exit75, true);
  assert.equal(recentApplies[1].skipCheckout, false);
  assert.equal(nodeReadFileSync(metaPathConcA, 'utf8').trim(), healedSync.snapshotOid);

  // Persistent unrecoverable local cache write failure (file blocking parent dir) logs stderr warning without failing remote sync
  const blockingFile = join(env.tempRoot, 'not-a-dir-cache-parent');
  writeFileSync(blockingFile, 'blocker\n', 'utf8');
  const blockedCacheRoot = join(blockingFile, 'mirror-cache');
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  let capturedStderr = '';
  process.stderr.write = (chunk, ...rest) => {
    capturedStderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return origStderrWrite(chunk, ...rest);
  };
  try {
    writeFileSync(join(repoConc, 'src', 'wt-a-only.mjs'), 'export const a = 3;\n', 'utf8');
    const resUnwritableCache = await syncRemoteMirror({
      threadId: 'thr-conc-a',
      host: 'work-vm',
      sshBinaryPath: fakeSsh,
      mirrorRoot: harness.remotePosixRoot,
      repoRoot: repoConc,
      targetDir: repoConc,
      localMirrorCacheDir: blockedCacheRoot,
      execFileFn: harness.execFileShim,
      spawnFn: harness.spawnShim,
      skipSystemPathLookup: true,
    });
    assert.equal(resUnwritableCache.ok, true);
  } finally {
    process.stderr.write = origStderrWrite;
  }
  assert.match(capturedStderr, /warning: local cache persist skipped/);

  // 5. P2-G: maxChainDepth cap resets snapshot chain & cleanup deletes local cache ref + compacts exclusive unreachable blobs
  const repoDepth = join(env.tempRoot, 'repo-depth-cap');
  initRichGitRepo(repoDepth);
  const depthCacheRoot = join(env.tempRoot, 'depth-cache');
  const oids = [];
  for (let step = 1; step <= 4; step += 1) {
    writeFileSync(
      join(repoDepth, 'src', 'depth-exclusive.mjs'),
      `export const stepVal = ${step}; export const uniqueTag = "ONLY_IN_STEP_${step}";\n`,
      'utf8',
    );
    const rStep = await syncRemoteMirror({
      threadId: 'thr-depth-a',
      host: 'work-vm',
      sshBinaryPath: fakeSsh,
      mirrorRoot: harness.remotePosixRoot,
      repoRoot: repoDepth,
      targetDir: repoDepth,
      localMirrorCacheDir: depthCacheRoot,
      maxChainDepth: 3,
      execFileFn: harness.execFileShim,
      spawnFn: harness.spawnShim,
      skipSystemPathLookup: true,
    });
    oids.push(rStep);
  }
  assert.equal(oids[0].syncMode, 'full');
  assert.equal(oids[1].syncMode, 'incremental');
  assert.equal(oids[2].syncMode, 'incremental');
  assert.equal(oids[3].syncMode, 'full', 'P2-G: depth >= maxChainDepth (3) must reset to fresh orphan snapshot');
  const depthCacheBare = join(depthCacheRoot, `${oids[3].repoHash}.git`);
  const depthRemoteBare = join(harness.remoteMirrorDiskRoot, `${oids[3].repoHash}.git`);
  const revCountAfterReset = Number(
    execFileSync('git', ['--git-dir', depthCacheBare, 'rev-list', '--count', oids[3].snapshotOid], {
      encoding: 'utf8',
    }).trim(),
  );
  assert.equal(revCountAfterReset, 1);

  // Capture exclusive dirty blob OID from step 4 before removing file and cleaning thread mirror
  const exclusiveBlobOid = execFileSync(
    'git',
    ['--git-dir', depthCacheBare, 'rev-parse', `${oids[3].snapshotOid}:src/depth-exclusive.mjs`],
    { encoding: 'utf8' },
  ).trim();
  rmSync(join(repoDepth, 'src', 'depth-exclusive.mjs'), { force: true });

  const depthSafeName = sanitizeRemoteMirrorSnapshotName('thr-depth-a');
  const cleanDepth = await cleanupRemoteMirrorSnapshot({
    threadId: 'thr-depth-a',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoHash: oids[3].repoHash,
    snapshotDir: oids[3].mirrorSnapshotDir,
    localMirrorCacheDir: depthCacheRoot,
    execFileFn: harness.execFileShim,
    skipSystemPathLookup: true,
  });
  assert.equal(cleanDepth.cleaned, true);
  assert.throws(
    () =>
      execFileSync('git', ['--git-dir', depthCacheBare, 'rev-parse', '--verify', `refs/apt/threads/${depthSafeName}`], {
        stdio: 'pipe',
      }),
    'P2-G: local cache thread ref must be deleted on cleanup',
  );
  assert.throws(
    () => execFileSync('git', ['--git-dir', depthCacheBare, 'cat-file', '-e', exclusiveBlobOid], { stdio: 'pipe' }),
    'P2-G: exclusive unreachable blob must be purged from local cache after repack -Ad -l && prune',
  );
  assert.throws(
    () => execFileSync('git', ['--git-dir', depthRemoteBare, 'cat-file', '-e', exclusiveBlobOid], { stdio: 'pipe' }),
    'P2-G: exclusive unreachable blob must be purged from remote bare repo after repack -Ad && prune',
  );

  // Verify claude-engine adapter archiveCleanup forwards localMirrorCacheDir end-to-end
  const rDepthEngine = await syncRemoteMirror({
    threadId: 'thr-depth-engine',
    host: 'work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: repoDepth,
    targetDir: repoDepth,
    localMirrorCacheDir: depthCacheRoot,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
    skipSystemPathLookup: true,
  });
  const engAdapter = engineIdx.createClaudeEngineAdapter({
    localMirrorCacheDir: depthCacheRoot,
    execFile: harness.execFileShim,
  });
  const engCleanRes = await engAdapter.archiveCleanup({
    threadId: 'thr-depth-engine',
    runState: 'RUN_STATE_COMPLETED',
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        host: 'work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        mirrorRepoHash: rDepthEngine.repoHash,
        mirrorSnapshotDir: rDepthEngine.mirrorSnapshotDir,
        cleanupMirrorOnArchive: true,
      },
    },
  });
  assert.equal(engCleanRes.mirrorCleaned, true);
  assert.throws(
    () =>
      execFileSync(
        'git',
        ['--git-dir', depthCacheBare, 'rev-parse', '--verify', `refs/apt/threads/${sanitizeRemoteMirrorSnapshotName('thr-depth-engine')}`],
        { stdio: 'pipe' },
      ),
    'archiveCleanup through claude-engine must clear local cache thread ref too',
  );
});

test('Audit 2 (thr-660): dispatchThread forwards reviewContext.targetWorktreePath to mirror sync and Turn 2 sendMessage without falling back to main repo', async (t) => {
  const env = makeEnv(t, 'pt-mirror-audit2-wt-');
  const fakeSsh = createFakeSshExe(env.tempRoot);
  const harness = createFakeRemoteMirrorHarness(env.tempRoot);

  const repoDir = join(env.tempRoot, 'repo-main');
  initRichGitRepo(repoDir);
  const wtBase = join(env.tempRoot, '.worktrees', 'repo-main');
  mkdirSync(wtBase, { recursive: true });
  const wtDir = join(wtBase, 'thr-audit2-wt');
  execFileSync('git', ['worktree', 'add', '-b', 'feat/audit2-wt', wtDir], { cwd: repoDir, stdio: 'pipe' });

  // Main repo has main-only dirty file; worktree has wt-unique dirty/modified files
  writeFileSync(join(repoDir, 'main-only-dirty.mjs'), 'export const onlyMain = true;\n', 'utf8');
  writeFileSync(join(wtDir, 'wt-unique.mjs'), 'export const fromWorktree = 42;\n', 'utf8');
  writeFileSync(join(wtDir, 'src', 'app.mjs'), 'export const v = "wt-modified";\n', 'utf8');

  const scopeKey = normalizeKey(repoDir);
  const coordId = 'conv-coord-audit2-wt';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: repoDir,
    repoRoot: repoDir,
    defaultBranch: 'dev',
    title: '[Coordinator] Audit2 WT',
    directiveVersion: 24,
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
        maxBundleBytes: 10 * 1024 * 1024,
        snapshotTtlHours: 24,
        maxSnapshots: 8,
        cleanupMirrorOnArchive: true,
        serialOnly: false,
      },
    },
  });

  const spawned = [];
  const alivePids = new Set();
  let nextPid = 73001;
  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ spawnTarget, args, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      const runToken = tokMatch ? tokMatch[1] : `tok_${pid}`;
      appendClaudeHostEvent(eventsFilePath, { type: 'pt.ssh_meta', remotePid: 90000 + pid, runToken });
      const handle = {
        pid,
        inner,
        finish: (code = 0, sessionId = `sess-${pid}`) => {
          alivePids.delete(pid);
          appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: sessionId });
          appendClaudeHostEvent(eventsFilePath, {
            type: 'result',
            subtype: 'success',
            is_error: false,
            session_id: sessionId,
            result: 'Worktree mirror done',
          });
          return onExit?.({ code, signal: '' });
        },
      };
      spawned.push(handle);
      return handle;
    },
  };

  const thr = await dispatchThread({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadType: 'review',
    createWorktree: false,
    title: 'Audit2 Target Worktree',
    taskPrompt: 'Inspect wt-unique.mjs',
    reviewContext: { mode: 'prompt_only', targetWorktreePath: wtDir },
    claudeDeps,
  });

  const expectedWtReal = realpathSync(wtDir);
  assert.equal(thr.worktreePath, '', 'remote_mirror review creates no thread-owned worktree');
  assert.equal(thr.claude?.ssh?.mirrorLocalDir, expectedWtReal);
  const safeName = sanitizeRemoteMirrorSnapshotName(thr.threadId);
  const snapDiskDir = join(
    harness.remoteMirrorDiskRoot,
    'snapshots',
    thr.claude.ssh.mirrorRepoHash,
    safeName,
  );
  assert.equal(existsSync(join(snapDiskDir, 'wt-unique.mjs')), true, 'Remote snapshot must include target worktree untracked file');
  assert.match(readFileSync(join(snapDiskDir, 'src', 'app.mjs'), 'utf8'), /wt-modified/);
  assert.equal(existsSync(join(snapDiskDir, 'main-only-dirty.mjs')), false, 'Remote snapshot must NOT contain main repo dirty files');

  await spawned[0].finish(0, 'sess-wt-1');
  await new Promise((r) => setTimeout(r, 30));

  // Turn 2 adds a new file only in targetWorktreePath & confirms incremental resync reads wtDir
  writeFileSync(join(wtDir, 'wt-turn2.mjs'), 'export const turn2 = true;\n', 'utf8');
  await sendThreadMessage({
    workspacePath: repoDir,
    coordinatorId: coordId,
    threadId: thr.threadId,
    message: 'Check wt-turn2.mjs too',
    claudeDeps,
  });
  assert.equal(existsSync(join(snapDiskDir, 'wt-turn2.mjs')), true, 'Turn 2 incremental sync must target wtDir');
  assert.equal(existsSync(join(snapDiskDir, 'main-only-dirty.mjs')), false);
  await spawned[1].finish(0, 'sess-wt-1');
  await new Promise((r) => setTimeout(r, 30));
});
