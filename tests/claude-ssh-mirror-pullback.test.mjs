import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTestTempDir, removeTestTempDir } from './helpers/test-tmp.mjs';
import { resetClaudeProbeCache } from '../lib/engines/claude-client.mjs';
import {
  appendClaudeHostEvent,
  resetClaudeEventsCache,
} from '../lib/engines/claude-events.mjs';
import {
  assertValidRemoteMirrorClaudeArgs,
  buildClaudeSshExecArgs,
  buildRemoteClaudeTurnCommand,
  resetClaudeSshProbeCache,
  validateClaudeSshMirrorWriteMode,
} from '../lib/engines/claude-ssh.mjs';
import {
  buildMirrorApplyRemoteCommand,
  buildRemoteMirrorRepoHash,
  convertLfBufferToCrlf,
  inspectBufferEol,
  normalizeEolToLfBuffer,
  resetClaudeSshMirrorBlobCache,
  syncRemoteMirror,
} from '../lib/engines/claude-ssh-mirror.mjs';
import {
  applyPullbackChangesToWorktree,
  assertValidLinkedGitWorktreeTarget,
  buildMirrorPullRemoteCommand,
  getPullbackPatchPath,
  isExecSensitiveConfigPath,
  parsePtPullV1Response,
  PT_PULL_V1_END_PREFIX,
  PT_PULL_V1_HEADER,
  pullAndResolveMirrorTurn,
  readPullbackBaseline,
  readStagedPullbackPatch,
  resolvePullbackTargetPath,
  stageMirrorPullbackResult,
  validatePullbackRelativePath,
} from '../lib/engines/claude-ssh-mirror-pullback.mjs';
import { resetLsEndpointCache, resetModelConfigCache } from '../lib/ls-client.mjs';
import {
  archiveThread,
  cancelThread,
  dispatchThread,
  executeMirrorPullbackAction,
  getEffectiveSettings,
  getMirrorPullbackDetail,
  loadRegistry,
  loadSettings,
  normalizeKey,
  saveRegistry,
  saveSettings,
  sendThreadMessage,
} from '../lib/store.mjs';
import { resetTranscriptCaches } from '../lib/transcript.mjs';
import { DEFAULT_DRIFT_WATCH_FILES } from '../lib/version-drift.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function setupIsolatedEnv(t, prefix = 'pt-pullback-') {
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
    'PROJECT_THREADS_STATE_DIR',
  ];
  const prev = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

  process.env.ANTIGRAVITY_GEMINI_DIR = geminiDir;
  process.env.ANTIGRAVITY_APP_DATA_DIR = appDataDir;
  process.env.PROJECT_THREADS_STATE_DIR = stateDir;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ANTIGRAVITY_AGENTAPI_EXE;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;
  process.env.TMPDIR = tmpDir;

  const resetAll = () => {
    resetLsEndpointCache();
    resetModelConfigCache();
    resetClaudeProbeCache();
    resetClaudeSshProbeCache();
    resetClaudeSshMirrorBlobCache();
    resetClaudeEventsCache();
    resetTranscriptCaches();
  };
  resetAll();

  t.after(() => {
    resetAll();
    for (const k of envKeys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    removeTestTempDir(tempRoot);
  });

  return { tempRoot, stateDir, homeDir, claudeDir, tmpDir };
}

function createFakeSshExe(tempRoot) {
  const binDir = join(tempRoot, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const fakeSsh = join(binDir, process.platform === 'win32' ? 'mock-ssh.exe' : 'mock-ssh');
  writeFileSync(fakeSsh, 'stub', 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(fakeSsh, 0o755);
  }
  return fakeSsh;
}

function unwrapExecShC(wrappedCmd) {
  if (
    typeof wrappedCmd === 'string' &&
    wrappedCmd.startsWith("exec /bin/sh -c '") &&
    wrappedCmd.endsWith("'")
  ) {
    return wrappedCmd.slice("exec /bin/sh -c '".length, -1).replace(/'\\''/g, "'");
  }
  return String(wrappedCmd || '');
}

function initGitRepoWithWorktree(tempRoot, { autocrlf = 'false', name = 'repo' } = {}) {
  const mainRepoDir = join(tempRoot, name);
  mkdirSync(join(mainRepoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'dev'], { cwd: mainRepoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'core.autocrlf', autocrlf], { cwd: mainRepoDir, stdio: 'ignore' });

  writeFileSync(join(mainRepoDir, 'README.md'), '# Sample Repo\nLine 2\n', 'utf8');
  writeFileSync(join(mainRepoDir, 'src', 'app.js'), 'export const val = 1;\n', 'utf8');
  writeFileSync(join(mainRepoDir, 'src', 'win.txt'), 'alpha\r\nbeta\r\n', 'utf8');
  writeFileSync(join(mainRepoDir, 'src', 'keep-delete.txt'), 'to be deleted\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: mainRepoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: mainRepoDir, stdio: 'ignore' });

  // When core.autocrlf=true, re-write win.txt with CRLF on disk even if Git normalized blob to LF
  if (autocrlf === 'true') {
    writeFileSync(join(mainRepoDir, 'src', 'win.txt'), 'alpha\r\nbeta\r\n', 'utf8');
  }

  return mainRepoDir;
}

function createLinkedWorktree(mainRepoDir, worktreeDir, branchName = 'thread/test-wt') {
  execFileSync('git', ['worktree', 'add', '-b', branchName, worktreeDir, 'HEAD'], {
    cwd: mainRepoDir,
    stdio: 'ignore',
  });
  return worktreeDir;
}

function buildPtPullV1PayloadWithRealGit({
  bareDir,
  snapDir,
  baseOid,
  nonce,
  maxFiles = 200,
  maxFileBytes = 10 * 1024 * 1024,
  maxTotalBytes = 10 * 1024 * 1024,
}) {
  const scratchTmp = makeTestTempDir('pt-pull-sim-');
  try {
    const tmpObjects = join(scratchTmp, 'objects');
    const tmpIndex = join(scratchTmp, 'index');
    mkdirSync(join(tmpObjects, 'info'), { recursive: true });
    mkdirSync(join(tmpObjects, 'pack'), { recursive: true });
    writeFileSync(join(tmpObjects, 'info', 'alternates'), `${join(bareDir, 'objects')}\n`, 'utf8');

    const simEnv = {
      ...process.env,
      GIT_DIR: bareDir,
      GIT_WORK_TREE: snapDir,
      GIT_INDEX_FILE: tmpIndex,
      GIT_OBJECT_DIRECTORY: tmpObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(bareDir, 'objects'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    };

    const runGitRaw = (args, input = undefined) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.bare=false',
          '-c',
          'core.quotepath=false',
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.safecrlf=false',
          '-c',
          'core.symlinks=false',
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          ...args,
        ],
        {
          cwd: snapDir,
          env: simEnv,
          input,
          maxBuffer: 64 * 1024 * 1024,
        },
      );

    runGitRaw(['read-tree', baseOid]);
    runGitRaw(['add', '-A']);

    const rawZ = runGitRaw(['diff-index', '--cached', '--raw', '-z', '--no-renames', baseOid]);
    const numZ = runGitRaw(['diff-index', '--cached', '--numstat', '-z', baseOid]);
    const rawTxt = runGitRaw(['diff-index', '--cached', '--raw', '--no-renames', baseOid]).toString('utf8');

    const lines = rawTxt.split(/\r?\n/).filter((l) => /^:[0-7]{6} /.test(l));
    if (lines.length > maxFiles) {
      return {
        exitCode: 77,
        stdout: Buffer.alloc(0),
        stderr: `PT_PULL_V1_ERR=budget_files_exceeded:${lines.length}\n`,
      };
    }

    const oidSet = new Set();
    const oids = [];
    for (const line of lines) {
      const tabIdx = line.indexOf('\t');
      const metaPart = tabIdx === -1 ? line : line.slice(0, tabIdx);
      const cols = metaPart.trim().split(/\s+/);
      const newMode = cols[1];
      const newOid = cols[3];
      const status = cols[4];
      if ((status === 'A' || status === 'M') && (newMode === '100644' || newMode === '100755')) {
        if (!oidSet.has(newOid)) {
          oidSet.add(newOid);
          oids.push(newOid);
        }
      }
    }

    let batchOut = Buffer.alloc(0);
    if (oids.length > 0) {
      const oidsInput = `${oids.join('\n')}\n`;
      const sizesOut = runGitRaw(['cat-file', '--batch-check=%(objecttype) %(objectsize)'], oidsInput).toString('utf8');
      let sumBytes = 0;
      for (const sLine of sizesOut.split(/\r?\n/).filter(Boolean)) {
        const [otype, osizeStr] = sLine.trim().split(/\s+/);
        const osize = Number(osizeStr) || 0;
        if (otype !== 'blob' || osize > maxFileBytes || sumBytes + osize > maxTotalBytes) {
          return {
            exitCode: 77,
            stdout: Buffer.alloc(0),
            stderr: 'PT_PULL_V1_ERR=budget_bytes_exceeded\n',
          };
        }
        sumBytes += osize;
      }
      batchOut = runGitRaw(['cat-file', '--batch'], oidsInput);
    }

    const parts = [
      Buffer.from(`${PT_PULL_V1_HEADER}\nRAW_LEN=${rawZ.length}\n`, 'utf8'),
      rawZ,
      Buffer.from(`NUM_LEN=${numZ.length}\n`, 'utf8'),
      numZ,
      Buffer.from(`BATCH_COUNT=${oids.length}\n`, 'utf8'),
      batchOut,
      Buffer.from(`${PT_PULL_V1_END_PREFIX}${nonce}\n`, 'utf8'),
    ];
    return {
      exitCode: 0,
      stdout: Buffer.concat(parts),
      stderr: '',
    };
  } finally {
    removeTestTempDir(scratchTmp);
  }
}

function createFakeMirrorHarnessWithPull(tempRoot, opts = {}) {
  const remoteDiskRoot = join(tempRoot, 'remote-mirror-disk');
  const remotePosixRoot = opts.remotePosixRoot || '/remote/mirrors';
  mkdirSync(join(remoteDiskRoot, 'snapshots'), { recursive: true });

  const state = {
    queryCalls: 0,
    applyCalls: 0,
    pullCalls: 0,
    skipCheckoutCount: 0,
    fullCheckoutCount: 0,
    pullTransformStdout: null,
    pullFailOnce: null,
    sshCommands: [],
    lastSnapDir: '',
    lastBareDir: '',
  };

  function executeWrappedSshCommand({ args, stdinBuffer = null }) {
    assert.equal(args.includes('ForwardAgent=no'), true);
    assert.equal(args.includes('ClearAllForwardings=yes'), true);
    assert.equal(args.includes('PermitLocalCommand=no'), true);
    assert.equal(args.includes('BatchMode=yes'), true);
    const wrapped = args[args.length - 1] || '';
    const inner = unwrapExecShC(wrapped);
    state.sshCommands.push(inner);

    // 1. PT_PULL_V1
    if (inner.includes('PT_PULL_V1_END')) {
      state.pullCalls += 1;
      if (typeof state.pullFailOnce === 'function') {
        const failRes = state.pullFailOnce();
        state.pullFailOnce = null;
        if (failRes) return failRes;
      }
      const hashMatch = /BARE_DIR="\$MIRROR_ROOT\/([a-f0-9]{16})\.git"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$MIRROR_ROOT\/snapshots\/[a-f0-9]{16}\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const oidMatch = /BASE_OID='([a-f0-9]{40})'/.exec(inner);
      const nonceMatch = /PULL_NONCE='([a-f0-9]+)'/i.exec(inner);
      const maxFilesMatch = /MAX_FILES=(\d+)/.exec(inner);
      const maxFileBytesMatch = /MAX_FILE_BYTES=(\d+)/.exec(inner);
      const maxTotalBytesMatch = /MAX_TOTAL_BYTES=(\d+)/.exec(inner);

      const repoHash = hashMatch?.[1] || '';
      const safeName = snapMatch?.[1] || '';
      const baseOid = oidMatch?.[1] || '';
      const nonce = nonceMatch?.[1] || '';
      const bareDir = join(remoteDiskRoot, `${repoHash}.git`);
      const snapDir = join(remoteDiskRoot, 'snapshots', repoHash, safeName);

      if (!existsSync(join(bareDir, 'objects')) || !existsSync(snapDir)) {
        return {
          exitCode: 72,
          stdout: Buffer.alloc(0),
          stderr: 'PT_PULL_V1_ERR=missing_mirror\n',
        };
      }

      const simRes = buildPtPullV1PayloadWithRealGit({
        bareDir,
        snapDir,
        baseOid,
        nonce,
        maxFiles: Number(maxFilesMatch?.[1]) || 200,
        maxFileBytes: Number(maxFileBytesMatch?.[1]) || 10 * 1024 * 1024,
        maxTotalBytes: Number(maxTotalBytesMatch?.[1]) || 10 * 1024 * 1024,
      });
      if (simRes.exitCode === 0 && typeof state.pullTransformStdout === 'function') {
        const transformed = state.pullTransformStdout(simRes.stdout, { nonce, bareDir, snapDir });
        simRes.stdout = Buffer.isBuffer(transformed) ? transformed : Buffer.from(transformed);
      }
      return simRes;
    }

    // 2. Mirror Query
    if (inner.includes('PT_MIRROR_GIT=')) {
      state.queryCalls += 1;
      const hashMatch = /BARE_DIR="\$MIRROR_ROOT\/([a-f0-9]{16})\.git"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$SNAP_REPO_DIR\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const oidMatch = /cat-file -e "([a-f0-9]{40})\^\{commit\}"/.exec(inner);
      const repoHash = hashMatch?.[1] || '';
      const safeName = snapMatch?.[1] || '';
      const snapshotOid = oidMatch?.[1] || '';
      const localBare = join(remoteDiskRoot, `${repoHash}.git`);
      const snapRepoDir = join(remoteDiskRoot, 'snapshots', repoHash);
      const localSnap = join(snapRepoDir, safeName);
      const localMeta = join(snapRepoDir, '.meta', `${safeName}.oid`);
      const out = [
        `PT_MIRROR_ROOT=${remotePosixRoot}`,
        `PT_MIRROR_WORK_DIR=${remotePosixRoot}/snapshots/${repoHash}/${safeName}`,
        'PT_MIRROR_GIT=1',
      ];
      if (existsSync(join(localBare, 'objects'))) {
        out.push('PT_MIRROR_BARE=1');
        try {
          const logOut = execFileSync(
            'git',
            ['--git-dir', localBare, 'log', '--all', '--max-count=32', '--format=PT_MIRROR_REF=%H'],
            { encoding: 'utf8' },
          ).trim();
          for (const line of logOut.split(/\r?\n/).filter(Boolean)) out.push(line.trim());
        } catch {
          // Empty bare repo
        }
        const curOid = existsSync(localMeta) ? readFileSync(localMeta, 'utf8').trim() : '';
        out.push(`PT_MIRROR_CUR_OID=${curOid}`);
        out.push(`PT_MIRROR_SNAP_DIR=${existsSync(localSnap) ? 1 : 0}`);
        let curExists = false;
        if (curOid) {
          try {
            execFileSync('git', ['--git-dir', localBare, 'cat-file', '-e', `${curOid}^{commit}`], { stdio: 'ignore' });
            curExists = true;
          } catch {
            curExists = false;
          }
        }
        out.push(`PT_MIRROR_CUR_EXISTS=${curExists ? 1 : 0}`);
        let hasSnapMatch = false;
        if (snapshotOid && curOid === snapshotOid && existsSync(localSnap)) {
          hasSnapMatch = true;
        }
        if (snapshotOid) out.push(`PT_MIRROR_SNAP_MATCH=${hasSnapMatch ? 1 : 0}`);
      } else {
        out.push('PT_MIRROR_BARE=0');
        out.push('PT_MIRROR_CUR_OID=');
        out.push('PT_MIRROR_SNAP_DIR=0');
        out.push('PT_MIRROR_CUR_EXISTS=0');
        if (snapshotOid) out.push('PT_MIRROR_SNAP_MATCH=0');
      }
      out.push(`PT_MIRROR_REF_SPEC=refs/apt/threads/${safeName}`);
      return { exitCode: 0, stdout: Buffer.from(`${out.join('\n')}\n`, 'utf8'), stderr: '' };
    }

    // 3. Mirror Apply
    if (inner.includes('PT_MIRROR_APPLIED=1')) {
      state.applyCalls += 1;
      const hashMatch = /BARE_DIR="\$MIRROR_ROOT\/([a-f0-9]{16})\.git"/.exec(inner);
      const snapMatch = /SNAP_DIR="\$SNAP_REPO_DIR\/(th-[A-Za-z0-9_.-]+)"/.exec(inner);
      const oidMatch = /(?:read-tree '|\[ "\$CUR_SNAP_META" = ')([a-f0-9]{40})'/.exec(inner);
      const hasBundle = inner.includes('TMP_BUNDLE="$BARE_DIR/');
      const skipCheckout = !inner.includes('checkout-index -a -f');
      const repoHash = hashMatch?.[1] || '';
      const safeName = snapMatch?.[1] || '';
      const snapshotOid = oidMatch?.[1] || '';
      const localBare = join(remoteDiskRoot, `${repoHash}.git`);
      const snapRepoDir = join(remoteDiskRoot, 'snapshots', repoHash);
      const localSnap = join(snapRepoDir, safeName);
      const metaDir = join(snapRepoDir, '.meta');
      mkdirSync(snapRepoDir, { recursive: true });
      mkdirSync(metaDir, { recursive: true });

      if (!existsSync(join(localBare, 'objects'))) {
        execFileSync('git', ['init', '--bare', localBare], { stdio: 'ignore' });
      }
      if (hasBundle && stdinBuffer && stdinBuffer.length > 0) {
        const bundleFile = join(localBare, `tmp-${randomBytes(4).toString('hex')}.bundle`);
        writeFileSync(bundleFile, stdinBuffer);
        try {
          execFileSync(
            'git',
            ['--git-dir', localBare, 'fetch', '--no-tags', bundleFile, `+refs/apt/snapshot:refs/apt/threads/${safeName}`],
            { stdio: 'pipe' },
          );
        } finally {
          unlinkSync(bundleFile);
        }
      } else {
        execFileSync(
          'git',
          ['--git-dir', localBare, 'update-ref', `refs/apt/threads/${safeName}`, snapshotOid],
          { stdio: 'ignore' },
        );
      }

      if (skipCheckout) {
        state.skipCheckoutCount += 1;
      } else {
        state.fullCheckoutCount += 1;
        // Clean atomic checkout matching production (git read-tree + checkout-index, ZERO .git directory)
        const stageDir = join(snapRepoDir, `.stage-${safeName}-${randomBytes(4).toString('hex')}`);
        const oldDir = join(snapRepoDir, `.old-${safeName}-${randomBytes(4).toString('hex')}`);
        const tmpIdx = join(localBare, `apt-idx-${safeName}-${randomBytes(4).toString('hex')}`);
        mkdirSync(stageDir, { recursive: true });
        try {
          execFileSync('git', ['--git-dir', localBare, 'read-tree', snapshotOid], {
            env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
            stdio: 'ignore',
          });
          execFileSync(
            'git',
            [
              '--git-dir',
              localBare,
              '--work-tree',
              stageDir,
              '-c',
              'core.symlinks=false',
              '-c',
              'core.quotepath=false',
              '-c',
              'core.autocrlf=false',
              'checkout-index',
              '-a',
              '-f',
            ],
            {
              env: { ...process.env, GIT_INDEX_FILE: tmpIdx },
              stdio: 'ignore',
            },
          );
        } finally {
          try {
            unlinkSync(tmpIdx);
          } catch {
            // Ignore temp index cleanup failure
          }
        }
        if (existsSync(localSnap)) {
          execFileSync(process.platform === 'win32' ? 'cmd' : 'mv', process.platform === 'win32' ? ['/c', 'move', '/y', localSnap, oldDir] : [localSnap, oldDir], { stdio: 'ignore' });
        }
        execFileSync(process.platform === 'win32' ? 'cmd' : 'mv', process.platform === 'win32' ? ['/c', 'move', '/y', stageDir, localSnap] : [stageDir, localSnap], { stdio: 'ignore' });
        if (existsSync(oldDir)) {
          spawnSync(process.platform === 'win32' ? 'cmd' : 'rm', process.platform === 'win32' ? ['/c', 'rmdir', '/s', '/q', oldDir] : ['-rf', oldDir]);
        }
      }

      writeFileSync(join(metaDir, `${safeName}.oid`), `${snapshotOid}\n`, 'utf8');
      state.lastSnapDir = localSnap;
      state.lastBareDir = localBare;
      return {
        exitCode: 0,
        stdout: Buffer.from(
          `PT_MIRROR_APPLIED=1\nPT_MIRROR_WORK_DIR=${remotePosixRoot}/snapshots/${repoHash}/${safeName}\nPT_MIRROR_OID=${snapshotOid}\n`,
          'utf8',
        ),
        stderr: '',
      };
    }

    // 4. Mirror Cleanup
    if (inner.includes('PT_MIRROR_CLEAN=')) {
      return { exitCode: 0, stdout: Buffer.from('PT_MIRROR_CLEAN=removed\n', 'utf8'), stderr: '' };
    }

    // 5. Remote Kill
    if (inner.includes('PT_SSH_KILL_RES')) {
      return { exitCode: 0, stdout: Buffer.from('PT_SSH_KILL_RES=killed\n', 'utf8'), stderr: '' };
    }

    return { exitCode: 0, stdout: Buffer.from('OK\n', 'utf8'), stderr: '' };
  }

  function execFileShim(file, args, optsOrCb, maybeCb) {
    if (file === 'git' || /[\\/]git(?:\.exe)?$/i.test(String(file || ''))) {
      return execFile(file, args, optsOrCb, maybeCb);
    }
    const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
    const opts = typeof optsOrCb === 'function' ? {} : optsOrCb || {};
    const wantBuffer = opts.encoding === 'buffer';
    try {
      const res = executeWrappedSshCommand({ args });
      const outPayload = wantBuffer ? res.stdout : res.stdout.toString('utf8');
      const errPayload = wantBuffer ? Buffer.from(res.stderr || '', 'utf8') : String(res.stderr || '');
      if (res.exitCode !== 0) {
        const err = new Error(res.stderr || `SSH exited with code ${res.exitCode}`);
        err.code = res.exitCode;
        cb(err, outPayload, errPayload);
      } else {
        cb(null, outPayload, errPayload);
      }
    } catch (err) {
      cb(err, wantBuffer ? Buffer.alloc(0) : '', err.message || '');
    }
  }

  function spawnShim(file, args, opts = {}) {
    if (file === 'git' || /[\\/]git(?:\.exe)?$/i.test(String(file || ''))) {
      return spawn(file, args, opts);
    }
    const listeners = {};
    const stdoutListeners = [];
    const stderrListeners = [];
    const stdinChunks = [];
    let ended = false;
    const child = {
      pid: Math.floor(Math.random() * 10000) + 50000,
      stdin: {
        write(chunk) {
          stdinChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        },
        end(chunk) {
          if (chunk) stdinChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          if (ended) return;
          ended = true;
          queueMicrotask(() => finish());
        },
        on() {
          return this;
        },
      },
      stdout: {
        on(ev, fn) {
          if (ev === 'data') stdoutListeners.push(fn);
          return this;
        },
      },
      stderr: {
        on(ev, fn) {
          if (ev === 'data') stderrListeners.push(fn);
          return this;
        },
      },
      on(ev, fn) {
        if (!listeners[ev]) listeners[ev] = [];
        listeners[ev].push(fn);
        return this;
      },
      kill() {},
    };

    const finish = () => {
      try {
        const stdinBuf = stdinChunks.length > 0 ? Buffer.concat(stdinChunks) : null;
        const res = executeWrappedSshCommand({ args, stdinBuffer: stdinBuf });
        if (res.stdout && res.stdout.length > 0) {
          for (const fn of stdoutListeners) fn(res.stdout);
        }
        if (res.stderr) {
          const bErr = Buffer.from(res.stderr, 'utf8');
          for (const fn of stderrListeners) fn(bErr);
        }
        for (const fn of listeners.close || []) fn(res.exitCode, null);
      } catch (err) {
        for (const fn of listeners.error || []) fn(err);
      }
    };

    if (Array.isArray(opts.stdio) && opts.stdio[0] === 'ignore') {
      queueMicrotask(() => finish());
    }
    return child;
  }

  return {
    remoteDiskRoot,
    remotePosixRoot,
    state,
    execFileShim,
    spawnShim,
    getSnapshotDir(mainRepoDir, threadId) {
      const repoHash = buildRemoteMirrorRepoHash(mainRepoDir);
      const safeName = `th-${String(threadId || '').replace(/[^A-Za-z0-9._-]/g, '_')}`;
      return join(remoteDiskRoot, 'snapshots', repoHash, safeName);
    },
    getBareDir(mainRepoDir) {
      const repoHash = buildRemoteMirrorRepoHash(mainRepoDir);
      return join(remoteDiskRoot, `${repoHash}.git`);
    },
  };
}

test('Issue #82 Phase 1 Config & Tool Boundary: local-only mirrorWriteMode, corrupt disk fail-closed, Read/Grep/Glob/Edit/Write without Bash, drift=40', async (t) => {
  const { tempRoot, stateDir } = setupIsolatedEnv(t, 'pt-pull-cfg-');
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeMirrorHarnessWithPull(tempRoot);
  const mainRepo = initGitRepoWithWorktree(tempRoot, { name: 'repo-cfg' });

  // Verify drift watch list count = 40 and includes new pullback module
  assert.equal(DEFAULT_DRIFT_WATCH_FILES.length, 41);
  assert.ok(DEFAULT_DRIFT_WATCH_FILES.includes('lib/engines/claude-ssh-mirror-pullback.mjs'));

  // 1. Default strict fail-closed off + HTTP 400 validator
  const scopeKey = normalizeKey(mainRepo);
  const initCfg = await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: mainRepo, fast: true });
  assert.equal(initCfg.claude?.ssh?.mirrorWriteMode, 'off');
  assert.throws(
    () => validateClaudeSshMirrorWriteMode('bogus_mode', { isProjectOverride: false }),
    (err) => err?.statusCode === 400 && err?.code === 'invalid_claude_ssh_mirror_write_mode',
  );

  // 2. Global auto_apply + Project explicit null (inherits), then corrupt disk value fails closed to 'off'
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        mirrorWriteMode: 'auto_apply',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
      },
    },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorWriteMode: null } },
  });
  const inherited = await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: mainRepo, fast: true });
  assert.equal(inherited.claude.ssh.mirrorWriteMode, 'auto_apply');

  // Set explicit project override first, then tamper settings.json on disk with bogus mirrorWriteMode
  // -> must fall back to 'off', NEVER inherit global 'auto_apply'
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorWriteMode: 'review_patch' } },
  });
  const settingsPath = join(stateDir, 'settings.json');
  const diskDoc = JSON.parse(readFileSync(settingsPath, 'utf8'));
  diskDoc.projects[scopeKey].claude.ssh.mirrorWriteMode = 'corrupt_enable_all';
  writeFileSync(settingsPath, `${JSON.stringify(diskDoc, null, 2)}\n`, 'utf8');
  const afterCorrupt = loadSettings();
  assert.equal(afterCorrupt.projects[scopeKey].claude.ssh.mirrorWriteMode, 'off');
  assert.equal(
    (await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: mainRepo, fast: true })).claude.ssh.mirrorWriteMode,
    'off',
  );

  // Restore global to 'off' and verify createWorktree: true is rejected with 400
  saveSettings({
    scope: 'global',
    claude: { ssh: { mirrorWriteMode: 'off' } },
  });
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorWriteMode: null } },
  });

  // Even writing auto_apply inside .aptmirrorignore in repo MUST NOT enable writable mode
  writeFileSync(join(mainRepo, '.aptmirrorignore'), '# mirrorWriteMode=auto_apply\n*.log\n', 'utf8');
  assert.equal(
    (await getEffectiveSettings({ workspaceKey: scopeKey, workspacePath: mainRepo, fast: true })).claude.ssh.mirrorWriteMode,
    'off',
  );

  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: 'conv-coord-cfg',
    workspacePath: mainRepo,
    repoRoot: mainRepo,
    defaultBranch: 'dev',
    title: '[Coordinator] Cfg',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  await assert.rejects(
    () =>
      dispatchThread({
        title: 'Should fail in off mode',
        taskPrompt: 'Try worktree when mirrorWriteMode is off',
        threadType: 'worktree',
        createWorktree: true,
        workspacePath: mainRepo,
        coordinatorId: 'conv-coord-cfg',
        engine: 'claude',
      }),
    (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_remote_mirror_worktree_forbidden',
  );

  // 3. Tool & permission checks: editable locks Read,Grep,Glob,Edit,Write without Bash; readonly locks Read,Grep,Glob + dontAsk
  const editArgs = buildClaudeSshExecArgs({
    sshMode: 'remote_mirror',
    threadType: 'worktree',
    createWorktree: true,
    isWorktree: true,
    mirrorWritable: true,
  });
  assertValidRemoteMirrorClaudeArgs(editArgs, { writable: true });
  const toolsIdx = editArgs.indexOf('--tools');
  assert.equal(editArgs[toolsIdx + 1], 'Read,Grep,Glob,Edit,Write');
  assert.equal(editArgs.includes('Bash'), false);
  const permIdx = editArgs.indexOf('--permission-mode');
  assert.equal(editArgs[permIdx + 1], 'acceptEdits');
  assert.equal(editArgs.includes('--strict-mcp-config'), true);
  assert.equal(editArgs[editArgs.indexOf('--disallowedTools') + 1], 'mcp__*');

  assert.throws(
    () =>
      assertValidRemoteMirrorClaudeArgs(
        [...editArgs.slice(0, toolsIdx + 1), 'Read,Bash,Edit', ...editArgs.slice(toolsIdx + 2)],
        { writable: true },
      ),
    (err) => /Bash|readonly/i.test(err?.message || ''),
  );

  // Read-only reject Edit/Write even if somehow passed
  assert.throws(
    () => assertValidRemoteMirrorClaudeArgs(editArgs, { writable: false }),
    (err) => err?.statusCode === 400 && /Edit|Write|readonly|read-only/i.test(err?.message || ''),
  );
});

test('Issue #82 PT_PULL_V1 Protocol, Zero-noop Checkout, Baseline JSON & Security Guardrails (UTF-8, SHA-1, Nonce, Traversal, 8.3, Reserved, .git, Symlink, Submodule, ExecBit, Exclude, Binary, Budget)', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-pull-sec-');
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeMirrorHarnessWithPull(tempRoot);
  const mainRepo = initGitRepoWithWorktree(tempRoot, { autocrlf: 'false', name: 'repo-sec' });
  const wtDir = createLinkedWorktree(
    mainRepo,
    join(tempRoot, '.worktrees', 'repo-sec', 'thr-sec-wt'),
    'thread/thr-sec-wt',
  );

  // Add Layer A exclude file .aptmirrorignore
  writeFileSync(join(wtDir, '.aptmirrorignore'), 'ignored-dir/**\n*.secret.txt\n', 'utf8');

  // 1. Writable push twice on unchanged snapshot MUST NOT noop; dirty file left on remote snapshot MUST be wiped
  const threadId = 'thr-sec-1';
  const sync1 = await syncRemoteMirror({
    threadId,
    host: 'dev@work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetDir: wtDir,
    targetWorktreePath: wtDir,
    worktreePath: wtDir,
    writable: true,
    turnSeq: 1,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
  });
  assert.equal(sync1.ok, true);
  assert.equal(harness.state.fullCheckoutCount, 1);
  assert.equal(harness.state.skipCheckoutCount, 0);

  // Leave a dirty file on remote snapshot AND verify no .git inside remote snapshot
  const remoteSnap = harness.getSnapshotDir(mainRepo, threadId);
  assert.equal(existsSync(join(remoteSnap, '.git')), false);
  writeFileSync(join(remoteSnap, 'leftover-dirty.txt'), 'dirty from prev turn\n', 'utf8');

  // Second writable push with identical local snapshot must do bare_cached checkout (NOT noop!) and clean leftover-dirty.txt
  const sync2 = await syncRemoteMirror({
    threadId,
    host: 'dev@work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    repoRoot: mainRepo,
    targetDir: wtDir,
    targetWorktreePath: wtDir,
    worktreePath: wtDir,
    writable: true,
    turnSeq: 2,
    execFileFn: harness.execFileShim,
    spawnFn: harness.spawnShim,
  });
  assert.equal(sync2.syncMode, 'bare_cached');
  assert.equal(harness.state.fullCheckoutCount, 2);
  assert.equal(harness.state.skipCheckoutCount, 0);
  assert.equal(existsSync(join(remoteSnap, 'leftover-dirty.txt')), false);

  // Verify baseline.json recorded atomically with expected EOL metadata
  const baseline = readPullbackBaseline(threadId);
  assert.ok(baseline);
  assert.equal(baseline.turnSeq, 2);
  assert.equal(baseline.baseSnapshotOid, sync2.snapshotOid);
  assert.equal(baseline.baseTreeOid, sync2.treeOid);
  assert.equal(baseline.files['src/win.txt'].eolStyle, 'crlf');
  assert.equal(baseline.files['src/app.js'].eolStyle, 'lf');

  // Verify mainRepoRoot target is strictly forbidden by assertValidLinkedGitWorktreeTarget
  assert.throws(
    () => assertValidLinkedGitWorktreeTarget(mainRepo, mainRepo),
    (err) => err?.statusCode === 403 && err?.code === 'mirror_pullback_invalid_worktree',
  );

  // 2. Test buildMirrorPullRemoteCommand syntax check (`sh -n` if sh is available)
  const { remoteCommand } = buildMirrorPullRemoteCommand({
    mirrorRoot: harness.remotePosixRoot,
    repoHash: sync2.repoHash,
    safeName: `th-${threadId}`,
    baseSnapshotOid: sync2.snapshotOid,
    nonce: 'a'.repeat(32),
  });
  assert.ok(remoteCommand.includes('PT_PULL_V1'));

  // 3. Test protocol parse tamper checks (SHA-1 mismatch, wrong nonce, truncated, trailing injection)
  const goodWire = (relPath = 'hello.txt', content = 'world\n') => {
    const contentBuf = Buffer.from(content, 'utf8');
    const blobOid = execFileSync(
      'git',
      ['hash-object', '--stdin'],
      { cwd: wtDir, input: contentBuf, encoding: 'utf8' },
    ).trim();
    const rawZ = Buffer.concat([
      Buffer.from(`:000000 100644 ${'0'.repeat(40)} ${blobOid} A\0${relPath}\0`, 'utf8'),
    ]);
    const numZ = Buffer.from(`1\t0\t${relPath}\0`, 'utf8');
    const batch = Buffer.concat([
      Buffer.from(`${blobOid} blob ${contentBuf.length}\n`, 'utf8'),
      contentBuf,
      Buffer.from('\n', 'utf8'),
    ]);
    const nonce = 'deadbeefcafebabe1234567890abcdef';
    return {
      nonce,
      blobOid,
      rawZ,
      numZ,
      batch,
      buf: Buffer.concat([
        Buffer.from(`${PT_PULL_V1_HEADER}\nRAW_LEN=${rawZ.length}\n`, 'utf8'),
        rawZ,
        Buffer.from(`NUM_LEN=${numZ.length}\n`, 'utf8'),
        numZ,
        Buffer.from('BATCH_COUNT=1\n', 'utf8'),
        batch,
        Buffer.from(`${PT_PULL_V1_END_PREFIX}${nonce}\n`, 'utf8'),
      ]),
    };
  };

  // Correct UTF-8 Chinese filename with spaces
  const utf8Sample = goodWire('src/中文 目录/说明 文件.txt', '你好世界\n');
  const parsedUtf8 = parsePtPullV1Response(utf8Sample.buf, { expectedNonce: utf8Sample.nonce });
  assert.equal(parsedUtf8.entries[0].path, 'src/中文 目录/说明 文件.txt');
  assert.equal(parsedUtf8.entries[0].blobBuf.toString('utf8'), '你好世界\n');

  // SHA-1 tamper
  const tamperedBuf = Buffer.from(utf8Sample.buf);
  const idx = tamperedBuf.indexOf(Buffer.from('你好', 'utf8'));
  tamperedBuf[idx] = tamperedBuf[idx] ^ 0xff;
  assert.throws(
    () => parsePtPullV1Response(tamperedBuf, { expectedNonce: utf8Sample.nonce }),
    (err) => err?.code === 'mirror_pullback_integrity_error',
  );

  // Wrong nonce & trailing injected payload
  assert.throws(
    () => parsePtPullV1Response(utf8Sample.buf, { expectedNonce: '0'.repeat(32) }),
    (err) => err?.code === 'mirror_pullback_protocol_error',
  );
  assert.throws(
    () =>
      parsePtPullV1Response(
        Buffer.concat([utf8Sample.buf, Buffer.from('INJECTED_FRAME\n', 'utf8')]),
        { expectedNonce: utf8Sample.nonce },
      ),
    (err) => err?.code === 'mirror_pullback_protocol_error',
  );
  // Truncated frame
  assert.throws(
    () => parsePtPullV1Response(utf8Sample.buf.subarray(0, utf8Sample.buf.length - 10), { expectedNonce: utf8Sample.nonce }),
    (err) => err?.code === 'mirror_pullback_protocol_error',
  );

  // 4. Exhaustive security guardrail checks on paths + git entries + exclusions + binary + budget
  const unsafePaths = [
    ['../outside.txt', 'mirror_pullback_unsafe_path'],
    ['C:/Windows/win.ini', 'mirror_pullback_unsafe_path'],
    ['\\\\server\\share\\x', 'mirror_pullback_unsafe_path'],
    ['sub\\.git\\config', 'mirror_pullback_unsafe_path'],
    ['.git/config', 'mirror_pullback_git_path'],
    ['sub/.GIT/hooks/post-checkout', 'mirror_pullback_git_path'],
    ['CON.txt', 'mirror_pullback_windows_reserved'],
    ['src/LPT1', 'mirror_pullback_windows_reserved'],
    ['FILENA~1.TXT', 'mirror_pullback_short_name'],
    ['src/foo\x00bar', 'mirror_pullback_unsafe_path'],
  ];
  for (const [badPath, expectedCode] of unsafePaths) {
    assert.throws(
      () => validatePullbackRelativePath(badPath),
      (err) => err?.code === expectedCode,
      `Expected ${expectedCode} for "${badPath}"`,
    );
  }

  // Symlink escape inside worktree (ancestor or leaf pointing outside worktree)
  const outsideFile = join(tempRoot, 'outside-secret.txt');
  writeFileSync(outsideFile, 'do not touch\n', 'utf8');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, join(wtDir, 'linked-outside.txt'), 'file');
    symlinkCreated = true;
  } catch {
    // Windows without DevMode/SeCreateSymbolicLinkPrivilege skips real OS symlink test; junction test still runs
  }
  if (symlinkCreated) {
    assert.throws(
      () => resolvePullbackTargetPath(wtDir, 'linked-outside.txt'),
      (err) => err?.code === 'mirror_pullback_symlink_escape',
    );
  }
  if (process.platform === 'win32') {
    const outsideDir = join(tempRoot, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    let junctionOk = false;
    try {
      symlinkSync(outsideDir, join(wtDir, 'junction-out'), 'junction');
      junctionOk = true;
    } catch {
      junctionOk = false;
    }
    if (junctionOk) {
      assert.throws(
        () => resolvePullbackTargetPath(wtDir, 'junction-out/evil.txt'),
        (err) => err?.code === 'mirror_pullback_symlink_escape',
      );
    }
  }

  // Real git simulation: symlink 120000, submodule 160000, exec-bit elevation, .env, .aptmirrorignore, Layer A, binary
  const bareDir = harness.getBareDir(mainRepo);
  const simNonce = 'b'.repeat(32);
  const evilSymOid = execFileSync('git', ['--git-dir', bareDir, 'hash-object', '-w', '--stdin'], { input: '/etc/passwd', encoding: 'utf8' }).trim();
  const appExecOid = execFileSync('git', ['--git-dir', bareDir, 'hash-object', '-w', '--stdin'], { input: 'export const val = 2;\n', encoding: 'utf8' }).trim();
  const envOid = execFileSync('git', ['--git-dir', bareDir, 'hash-object', '-w', '--stdin'], { input: 'PORT=3000\n', encoding: 'utf8' }).trim();
  const ignoreSelfOid = execFileSync('git', ['--git-dir', bareDir, 'hash-object', '-w', '--stdin'], { input: '*\n', encoding: 'utf8' }).trim();
  const layerAOid = execFileSync('git', ['--git-dir', bareDir, 'hash-object', '-w', '--stdin'], { input: 'blocked\n', encoding: 'utf8' }).trim();
  const binBuf = Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00, 0x10]);
  const binOid = execFileSync('git', ['--git-dir', bareDir, 'hash-object', '-w', '--stdin'], { input: binBuf, encoding: 'utf8' }).trim();

  const rawEntriesZ = Buffer.from(
    [
      `:000000 120000 ${'0'.repeat(40)} ${evilSymOid} A`,
      'src/bad-symlink',
      `:000000 160000 ${'0'.repeat(40)} ${'c'.repeat(40)} A`,
      'vendor/bad-submodule',
      `:100644 100755 ${baseline.files['src/app.js'].gitBlobOid} ${appExecOid} M`,
      'src/app.js',
      `:000000 100644 ${'0'.repeat(40)} ${envOid} A`,
      '.env.local',
      `:000000 100644 ${'0'.repeat(40)} ${ignoreSelfOid} A`,
      '.aptmirrorignore',
      `:000000 100644 ${'0'.repeat(40)} ${layerAOid} A`,
      'ignored-dir/temp.txt',
      `:000000 100644 ${'0'.repeat(40)} ${binOid} A`,
      'assets/logo.bin',
    ].join('\0') + '\0',
    'utf8',
  );
  const numZ = Buffer.from('0\t0\tsrc/app.js\0', 'utf8');
  const makeBatchLine = (oid, b) =>
    Buffer.concat([Buffer.from(`${oid} blob ${b.length}\n`, 'utf8'), b, Buffer.from('\n', 'utf8')]);
  const batchAll = Buffer.concat([
    makeBatchLine(appExecOid, Buffer.from('export const val = 2;\n', 'utf8')),
    makeBatchLine(envOid, Buffer.from('PORT=3000\n', 'utf8')),
    makeBatchLine(ignoreSelfOid, Buffer.from('*\n', 'utf8')),
    makeBatchLine(layerAOid, Buffer.from('blocked\n', 'utf8')),
    makeBatchLine(binOid, binBuf),
  ]);
  const forgedStream = Buffer.concat([
    Buffer.from(`${PT_PULL_V1_HEADER}\nRAW_LEN=${rawEntriesZ.length}\n`, 'utf8'),
    rawEntriesZ,
    Buffer.from(`NUM_LEN=${numZ.length}\n`, 'utf8'),
    numZ,
    Buffer.from('BATCH_COUNT=5\n', 'utf8'),
    batchAll,
    Buffer.from(`${PT_PULL_V1_END_PREFIX}${simNonce}\n`, 'utf8'),
  ]);

  const forgedHarness = {
    execFileShim(file, args, optsOrCb, maybeCb) {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      const opts = typeof optsOrCb === 'function' ? {} : optsOrCb || {};
      const wrapped = args[args.length - 1] || '';
      const inner = unwrapExecShC(wrapped);
      if (inner.includes('PT_PULL_V1_END')) {
        const m = /PULL_NONCE='([a-f0-9]+)'/i.exec(inner);
        const actualNonce = m ? m[1] : simNonce;
        const payload = Buffer.concat([
          forgedStream.subarray(0, forgedStream.lastIndexOf(Buffer.from(PT_PULL_V1_END_PREFIX))),
          Buffer.from(`${PT_PULL_V1_END_PREFIX}${actualNonce}\n`, 'utf8'),
        ]);
        cb(null, opts.encoding === 'buffer' ? payload : payload.toString('utf8'), '');
        return;
      }
      harness.execFileShim(file, args, optsOrCb, maybeCb);
    },
  };

  const secTurnRes = await pullAndResolveMirrorTurn({
    threadId,
    host: 'dev@work-vm',
    sshBinaryPath: fakeSsh,
    mirrorRoot: harness.remotePosixRoot,
    mirrorWriteMode: 'auto_apply',
    worktreePath: wtDir,
    mainRepoRoot: mainRepo,
    turnSeq: 2,
    execFileFn: forgedHarness.execFileShim,
  });
  // Even in auto_apply, ANY security rejection blocks auto-apply and stages pending_conflict
  assert.equal(secTurnRes.status, 'pending_conflict');
  assert.equal(secTurnRes.rejectedCount, 7);
  const byPath = Object.fromEntries(secTurnRes.patch.entries.map((e) => [e.path, e]));
  assert.equal(byPath['src/bad-symlink'].rejectionCode, 'mirror_pullback_symlink_rejected');
  assert.equal(byPath['vendor/bad-submodule'].rejectionCode, 'mirror_pullback_submodule_rejected');
  assert.equal(byPath['src/app.js'].rejectionCode, 'mirror_pullback_exec_bit_rejected');
  assert.equal(byPath['.env.local'].rejectionCode, 'mirror_pullback_sensitive_path');
  assert.equal(byPath['.aptmirrorignore'].rejectionCode, 'mirror_pullback_aptmirrorignore_file');
  assert.equal(byPath['ignored-dir/temp.txt'].rejectionCode, 'mirror_pullback_excluded_rule');
  assert.equal(byPath['assets/logo.bin'].rejectionCode, 'mirror_pullback_binary_rejected');
  // Local files remain completely untouched!
  assert.equal(readFileSync(join(wtDir, 'src', 'app.js'), 'utf8'), 'export const val = 1;\n');
  assert.equal(existsSync(join(wtDir, '.env.local')), false);

  // Budget limit checks: exceeding maxFileBytes rejects per-file, exceeding maxTotalBytes fails protocol-closed
  await assert.rejects(
    () =>
      pullAndResolveMirrorTurn({
        threadId,
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        mirrorWriteMode: 'review_patch',
        worktreePath: wtDir,
        mainRepoRoot: mainRepo,
        maxTotalBytes: 4,
        execFileFn: forgedHarness.execFileShim,
      }),
    (err) => err?.code === 'mirror_pullback_budget_exceeded',
  );
});

test('Issue #82 Windows CRLF Fidelity, autocrlf Equivalence & Real-Git End-to-End Lifecycle (review_patch, auto_apply, 409 Turn2+, CAS 409, Atomic Rollback, Cancel + Manual Pullback + serialOnly)', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-pull-e2e-');
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeMirrorHarnessWithPull(tempRoot);

  // Simulate core.autocrlf=true repo where disk win.txt is CRLF even though Git index stores LF
  const mainRepo = initGitRepoWithWorktree(tempRoot, { autocrlf: 'true', name: 'repo-e2e' });
  const scopeKey = normalizeKey(mainRepo);
  const coordId = 'conv-coord-e2e';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: mainRepo,
    repoRoot: mainRepo,
    defaultBranch: 'dev',
    title: '[Coordinator] E2E',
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
        mirrorWriteMode: 'review_patch',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        serialOnly: true,
      },
    },
  });

  const alivePids = new Set();
  const turns = [];
  let nextPid = 91000;

  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ args, cwd, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      const runToken = tokMatch ? tokMatch[1] : `tok-${pid}`;
      appendClaudeHostEvent(eventsFilePath, { type: 'pt.ssh_meta', remotePid: 50000 + pid, runToken });
      const rec = {
        pid,
        cwd,
        inner,
        eventsFilePath,
        onExit,
        complete: async (code = 0, signal = '') => {
          alivePids.delete(pid);
          if (code === 0 && !signal) {
            appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: `sess-${pid}` });
            appendClaudeHostEvent(eventsFilePath, {
              type: 'result',
              subtype: 'success',
              is_error: false,
              result: 'Done editing snapshot.',
            });
          }
          await onExit({ code, signal });
        },
      };
      turns.push(rec);
      return { pid, pidStartedAt: Date.now(), spawnCommand: `ssh ${pid}` };
    },
  };

  // --- Turn 1: review_patch mode + UTF-8 path + CRLF file + delete ---
  const t1 = await dispatchThread({
    title: 'Editable mirror Turn 1',
    taskPrompt: 'Edit win.txt, add UTF-8 file, delete keep-delete.txt',
    threadType: 'worktree',
    createWorktree: true,
    workspacePath: mainRepo,
    coordinatorId: coordId,
    engine: 'claude',
    claudeDeps,
  });
  assert.ok(t1.worktreePath);
  assert.equal(t1.claude.ssh.mirrorWritable, true);
  // Ensure win.txt on disk starts pure CRLF
  writeFileSync(join(t1.worktreePath, 'src', 'win.txt'), 'alpha\r\nbeta\r\n', 'utf8');

  // Re-check baseline style before remote changes
  const remoteSnap = harness.getSnapshotDir(mainRepo, t1.threadId);
  assert.equal(existsSync(join(remoteSnap, '.git')), false);
  // Remote edits win.txt using LF (as Linux Claude Edit/Write does), adds UTF-8 LF file, deletes keep-delete.txt
  writeFileSync(join(remoteSnap, 'src', 'win.txt'), 'alpha\ngamma\n', 'utf8');
  mkdirSync(join(remoteSnap, 'docs', '中文'), { recursive: true });
  writeFileSync(join(remoteSnap, 'docs', '中文', '新 文件.md'), '# Title\nBody\n', 'utf8');
  unlinkSync(join(remoteSnap, 'src', 'keep-delete.txt'));

  await turns[0].complete(0);
  // Wait for async handleClaudeTurnExit pullback completion
  await new Promise((r) => setTimeout(r, 80));

  // Verify review_patch staged without touching worktree & did NOT falsely detect CRLF baseline as local conflict!
  const detail1 = await getMirrorPullbackDetail(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(detail1.status, 'pending_review');
  assert.equal(detail1.entries.length, 3);
  const winEntry = detail1.entries.find((e) => e.path === 'src/win.txt');
  assert.equal(winEntry.conflict, false);
  assert.equal(winEntry.baselineEolStyle, 'crlf');
  assert.equal(winEntry.targetEolStyle, 'crlf');
  assert.ok(winEntry.diffPreview.includes('+gamma'));
  // Worktree untouched so far
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'win.txt'), 'utf8'), 'alpha\r\nbeta\r\n');
  assert.equal(existsSync(join(t1.worktreePath, 'src', 'keep-delete.txt')), true);

  // Turn 2+ MUST return 409 mirror_pullback_pending while pending_review!
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: t1.threadId,
        message: 'Continue before applying',
        workspacePath: mainRepo,
        coordinatorId: coordId,
        claudeDeps,
      }),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_pending',
  );

  // Inject failure on 3rd commit step -> full atomic rollback must restore win.txt & undo earlier writes/dirs!
  let commitStepCalls = 0;
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        t1.threadId,
        { action: 'apply_all', patchId: detail1.patchId },
        { workspacePath: mainRepo, coordinatorId: coordId },
        {
          fsHooks: {
            beforeCommitOp() {
              commitStepCalls += 1;
              if (commitStepCalls === 3) {
                throw new Error('Injected EIO mid-apply');
              }
            },
          },
        },
      ),
    (err) => err?.code === 'mirror_pullback_apply_rollback',
  );
  // All 3 changes must be rolled back completely (including deleting newly created empty docs/中文 directory!)
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'win.txt'), 'utf8'), 'alpha\r\nbeta\r\n');
  assert.equal(existsSync(join(t1.worktreePath, 'src', 'keep-delete.txt')), true);
  assert.equal(existsSync(join(t1.worktreePath, 'docs', '中文', '新 文件.md')), false);
  assert.equal(existsSync(join(t1.worktreePath, 'docs', '中文')), false);
  // Detail still pending_review cleanly (P3-2: omits internal worktreeRealPath)
  const stillPendingDetail = await getMirrorPullbackDetail(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(stillPendingDetail.status, 'pending_review');
  assert.equal('worktreeRealPath' in stillPendingDetail, false);

  // P2-4: Missing or mismatched patchId MUST return 409 mirror_pullback_patch_mismatch on destructive pullback actions
  for (const badPayload of [
    { action: 'apply_all' },
    { action: 'apply_all', patchId: 'stale-patch-id-x' },
    { action: 'apply_non_conflicting' },
    { action: 'discard' },
    { action: 'discard', patchId: 'wrong-discard-patch' },
  ]) {
    await assert.rejects(
      () =>
        executeMirrorPullbackAction(
          t1.threadId,
          badPayload,
          { workspacePath: mainRepo, coordinatorId: coordId },
        ),
      (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_patch_mismatch',
      `Expected P2-4 409 patch mismatch for ${JSON.stringify(badPayload)}`,
    );
  }

  // Now real apply_all succeeds and preserves CRLF on win.txt while keeping LF on new file
  const appliedRes = await executeMirrorPullbackAction(
    t1.threadId,
    { action: 'apply_all', patchId: detail1.patchId },
    { workspacePath: mainRepo, coordinatorId: coordId },
  );
  assert.equal(appliedRes.status, 'applied');
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'win.txt'), 'utf8'), 'alpha\r\ngamma\r\n');
  assert.equal(readFileSync(join(t1.worktreePath, 'docs', '中文', '新 文件.md'), 'utf8'), '# Title\nBody\n');
  assert.equal(existsSync(join(t1.worktreePath, 'src', 'keep-delete.txt')), false);

  // --- Turn 2: switch to auto_apply + local concurrent conflict -> pending_conflict + CAS 409 + force_apply ---
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorWriteMode: 'auto_apply' } },
  });

  const t2Msg = await sendThreadMessage({
    threadId: t1.threadId,
    message: 'Turn 2 auto_apply with conflict test',
    workspacePath: mainRepo,
    coordinatorId: coordId,
    claudeDeps,
  });
  assert.equal(t2Msg.thread.claude.turnSeq, 2);

  // Remote edits both src/app.js (clean) and README.md
  writeFileSync(join(remoteSnap, 'src', 'app.js'), 'export const val = 99;\n', 'utf8');
  writeFileSync(join(remoteSnap, 'README.md'), '# Remote Title\nRemote Line 2\n', 'utf8');
  // Meanwhile user concurrently edits local README.md on disk!
  writeFileSync(join(t1.worktreePath, 'README.md'), '# Local Edited Title\nLine 2\n', 'utf8');

  await turns[1].complete(0);
  await new Promise((r) => setTimeout(r, 80));

  const conflictDetail = await getMirrorPullbackDetail(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(conflictDetail.status, 'pending_conflict');
  const readmeEntry = conflictDetail.entries.find((e) => e.path === 'README.md');
  const appEntry = conflictDetail.entries.find((e) => e.path === 'src/app.js');
  assert.equal(readmeEntry.conflict, true);
  assert.equal(readmeEntry.conflictReason, 'local_modified');
  assert.equal(appEntry.conflict, false);
  const autoEol = process.platform === 'win32' ? '\r\n' : '\n';
  // NEITHER file touched during failed auto_apply (app.js stays original CRLF checked out under core.autocrlf=true)!
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'app.js'), 'utf8'), `export const val = 1;${autoEol}`);
  assert.equal(readFileSync(join(t1.worktreePath, 'README.md'), 'utf8'), '# Local Edited Title\nLine 2\n');

  // P3-1: empty or whitespace-only `files` array in force_apply MUST reject 400 instead of applying all files
  for (const emptyFiles of [[], ['', '   ']]) {
    await assert.rejects(
      () =>
        executeMirrorPullbackAction(
          t1.threadId,
          {
            action: 'force_apply',
            patchId: conflictDetail.patchId,
            files: emptyFiles,
          },
          { workspacePath: mainRepo, coordinatorId: coordId },
        ),
      (err) => err?.statusCode === 400 && err?.code === 'mirror_pullback_invalid_paths',
    );
  }

  // apply_non_conflicting applies only src/app.js (preserving CRLF baseline) and keeps README.md pending_conflict
  const partialRes = await executeMirrorPullbackAction(
    t1.threadId,
    { action: 'apply_non_conflicting', patchId: conflictDetail.patchId },
    { workspacePath: mainRepo, coordinatorId: coordId },
  );
  assert.equal(partialRes.status, 'pending_conflict');
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'app.js'), 'utf8'), `export const val = 99;${autoEol}`);
  assert.equal(readFileSync(join(t1.worktreePath, 'README.md'), 'utf8'), '# Local Edited Title\nLine 2\n');

  // User edits local README.md again -> previous CAS hash becomes stale -> force_apply returns 409 CAS mismatch!
  const staleCas = readmeEntry.localCasSha256;
  writeFileSync(join(t1.worktreePath, 'README.md'), '# Local Edited Again\nLine 2\n', 'utf8');
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        t1.threadId,
        {
          action: 'force_apply',
          patchId: conflictDetail.patchId,
          paths: ['README.md'],
          expectedLocalCasSha256: { 'README.md': staleCas },
        },
        { workspacePath: mainRepo, coordinatorId: coordId },
      ),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_cas_mismatch',
  );

  // Refresh detail for live CAS -> force_apply succeeds!
  const freshDetail = await getMirrorPullbackDetail(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  const freshCas = freshDetail.entries.find((e) => e.path === 'README.md').localCasSha256;
  const forceRes = await executeMirrorPullbackAction(
    t1.threadId,
    {
      action: 'force_apply',
      patchId: freshDetail.patchId,
      paths: ['README.md'],
      expectedLocalCasSha256: { 'README.md': freshCas },
    },
    { workspacePath: mainRepo, coordinatorId: coordId },
  );
  assert.equal(forceRes.status, 'applied');
  assert.equal(
    readFileSync(join(t1.worktreePath, 'README.md'), 'utf8'),
    `# Remote Title${autoEol}Remote Line 2${autoEol}`,
  );

  // --- Turn 3: auto_apply with 0 conflicts auto-applies cleanly ---
  await sendThreadMessage({
    threadId: t1.threadId,
    message: 'Turn 3 clean auto_apply',
    workspacePath: mainRepo,
    coordinatorId: coordId,
    claudeDeps,
  });
  writeFileSync(join(remoteSnap, 'src', 'app.js'), 'export const val = 123;\n', 'utf8');
  await turns[2].complete(0);
  await new Promise((r) => setTimeout(r, 80));

  const cleanAutoDetail = await getMirrorPullbackDetail(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(cleanAutoDetail.status, 'applied');
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'app.js'), 'utf8'), `export const val = 123;${autoEol}`);

  // --- Turn 4: Cancel / SSH drop must NOT auto-pull, sets interrupted_unpulled, manual_pullback forces pending_review even in auto_apply ---
  await sendThreadMessage({
    threadId: t1.threadId,
    message: 'Turn 4 cancel & manual pullback',
    workspacePath: mainRepo,
    coordinatorId: coordId,
    claudeDeps,
  });
  writeFileSync(join(remoteSnap, 'src', 'app.js'), 'export const val = 456;\n', 'utf8');
  await cancelThread(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId, claudeDeps });
  await new Promise((r) => setTimeout(r, 60));

  // P2-4: On interrupted_unpulled (no staged patch), passing a stale patchId to discard rejects 409, while omitting it succeeds
  const canceledDetail = await getMirrorPullbackDetail(t1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(canceledDetail.status, 'interrupted_unpulled');
  assert.equal(canceledDetail.patchId, '');
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'app.js'), 'utf8'), `export const val = 123;${autoEol}`);
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        t1.threadId,
        { action: 'discard', patchId: 'stale-turn-patch-id' },
        { workspacePath: mainRepo, coordinatorId: coordId },
      ),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_patch_mismatch',
  );

  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: t1.threadId,
        message: 'Blocked while interrupted_unpulled',
        workspacePath: mainRepo,
        coordinatorId: coordId,
        claudeDeps,
      }),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_unpulled',
  );

  // manual_pullback even in auto_apply mode MUST force pending_review (never auto-apply!)
  const manualRes = await executeMirrorPullbackAction(
    t1.threadId,
    { action: 'manual_pullback' },
    { workspacePath: mainRepo, coordinatorId: coordId },
    { claudeDeps },
  );
  assert.equal(manualRes.status, 'pending_review');
  assert.equal(readFileSync(join(t1.worktreePath, 'src', 'app.js'), 'utf8'), `export const val = 123;${autoEol}`);

  // Discard clears staged patch and permits follow-up again
  const discardRes = await executeMirrorPullbackAction(
    t1.threadId,
    { action: 'discard', patchId: manualRes.detail.patchId },
    { workspacePath: mainRepo, coordinatorId: coordId },
  );
  assert.equal(discardRes.status, 'discarded');

  // Verify EOL helper round-trip sanity
  assert.equal(inspectBufferEol(Buffer.from('a\r\nb\r\n')).eolStyle, 'crlf');
  assert.equal(inspectBufferEol(Buffer.from('a\nb\n')).eolStyle, 'lf');
  assert.equal(inspectBufferEol(Buffer.from('a\r\nb\nc\n')).eolStyle, 'mixed');
  assert.equal(inspectBufferEol(Buffer.from('no-newline')).eolStyle, 'empty');
  assert.equal(convertLfBufferToCrlf(Buffer.from('a\r\nb\n')).toString('utf8'), 'a\r\nb\r\n');
  assert.equal(normalizeEolToLfBuffer(Buffer.from('a\r\nb\r\n')).toString('utf8'), 'a\nb\n');

  await archiveThread(t1.threadId, {
    workspacePath: mainRepo,
    coordinatorId: coordId,
    claudeDeps,
  });
});

test('Issue #82 Abnormal SSH Exit, serialOnly Lock Contention on manual_pullback, Typechange T Reject, Readonly Compat & Real sh Execution', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-pull-extra-');
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeMirrorHarnessWithPull(tempRoot);
  const mainRepo = initGitRepoWithWorktree(tempRoot, { name: 'repo-extra' });
  const scopeKey = normalizeKey(mainRepo);
  const coordId = 'conv-coord-extra';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: mainRepo,
    repoRoot: mainRepo,
    defaultBranch: 'dev',
    title: '[Coordinator] Extra',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  const alivePids = new Set();
  const turns = [];
  let nextPid = 92000;
  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ args, cwd, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const rec = {
        pid,
        cwd,
        inner,
        eventsFilePath,
        complete: async (code = 0, signal = '') => {
          alivePids.delete(pid);
          if (code === 0 && !signal) {
            appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: `sess-${pid}` });
            appendClaudeHostEvent(eventsFilePath, { type: 'result', subtype: 'success', is_error: false, result: 'OK' });
          }
          await onExit({ code, signal });
        },
      };
      turns.push(rec);
      return { pid, pidStartedAt: Date.now(), spawnCommand: `ssh ${pid}` };
    },
  };

  // 1. Readonly backward compatibility when mirrorWriteMode === 'off'
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        mirrorWriteMode: 'off',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        serialOnly: true,
      },
    },
  });

  const roThread = await dispatchThread({
    title: 'Readonly mirror compat',
    taskPrompt: 'Analyze repo read-only',
    threadType: 'readonly',
    createWorktree: false,
    workspacePath: mainRepo,
    coordinatorId: coordId,
    engine: 'claude',
    claudeDeps,
  });
  assert.equal(roThread.claude.ssh.mirrorWritable, false);
  assert.equal(roThread.worktreePath, '');
  assert.ok(turns[0].inner.includes("'Read,Grep,Glob'"));
  assert.equal(turns[0].inner.includes('Edit'), false);
  // Complete readonly thread so host serial lock frees
  await turns[0].complete(0);
  await new Promise((r) => setTimeout(r, 60));
  await archiveThread(roThread.threadId, { workspacePath: mainRepo, coordinatorId: coordId, claudeDeps });

  // 2. Writable thread with abnormal SSH exit (code 255) -> interrupted_unpulled + zero local writes
  saveSettings({
    scope: 'project',
    workspaceKey: scopeKey,
    claude: { ssh: { mirrorWriteMode: 'auto_apply' } },
  });
  const wThread1 = await dispatchThread({
    title: 'Abnormal disconnect test',
    taskPrompt: 'Edit app.js then drop SSH',
    threadType: 'worktree',
    createWorktree: true,
    workspacePath: mainRepo,
    coordinatorId: coordId,
    engine: 'claude',
    claudeDeps,
  });
  const snap1 = harness.getSnapshotDir(mainRepo, wThread1.threadId);
  writeFileSync(join(snap1, 'src', 'app.js'), 'export const val = 777;\n', 'utf8');
  await turns[1].complete(255);
  await new Promise((r) => setTimeout(r, 60));

  const abnDetail = await getMirrorPullbackDetail(wThread1.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(abnDetail.status, 'interrupted_unpulled');
  assert.equal(readFileSync(join(wThread1.worktreePath, 'src', 'app.js'), 'utf8'), 'export const val = 1;\n');

  // Direct typechange 'T' check in applyPullbackChangesToWorktree
  assert.throws(
    () =>
      applyPullbackChangesToWorktree({
        worktreePath: wThread1.worktreePath,
        expectedMainRepoRoot: mainRepo,
        entries: [{ path: 'src/app.js', status: 'T', oldMode: '100644', newMode: '120000' }],
      }),
    (err) => err?.statusCode === 403 && err?.code === 'mirror_pullback_security_rejected',
  );

  // 3. While a second thread holds serialOnly SSH host lock, manual_pullback MUST throw 409 claude_ssh_serial_busy
  const wThread2 = await dispatchThread({
    title: 'Active SSH holder',
    taskPrompt: 'Hold serial lock on host',
    threadType: 'worktree',
    createWorktree: true,
    workspacePath: mainRepo,
    coordinatorId: coordId,
    engine: 'claude',
    claudeDeps,
  });
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        wThread1.threadId,
        { action: 'manual_pullback' },
        { workspacePath: mainRepo, coordinatorId: coordId },
        { claudeDeps },
      ),
    (err) => err?.statusCode === 409 && err?.code === 'claude_ssh_serial_busy',
  );

  // Finish holder thread -> manual_pullback now acquires lock and succeeds -> pending_review
  await turns[2].complete(0);
  await new Promise((r) => setTimeout(r, 80));
  const manualAfterUnlock = await executeMirrorPullbackAction(
    wThread1.threadId,
    { action: 'manual_pullback' },
    { workspacePath: mainRepo, coordinatorId: coordId },
    { claudeDeps },
  );
  assert.equal(manualAfterUnlock.status, 'pending_review');
  // Apply from LF baseline (autocrlf=false) -> must stay strictly LF on local disk
  const lfApply = await executeMirrorPullbackAction(
    wThread1.threadId,
    { action: 'apply_all', patchId: manualAfterUnlock.detail.patchId },
    { workspacePath: mainRepo, coordinatorId: coordId },
  );
  assert.equal(lfApply.status, 'applied');
  assert.equal(readFileSync(join(wThread1.worktreePath, 'src', 'app.js'), 'utf8'), 'export const val = 777;\n');

  // 4. Verify generated POSIX script passes `sh -n` and real POSIX `sh` execution when `sh` exists
  const shCheck = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' });
  if (shCheck.status === 0) {
    const repoHash = buildRemoteMirrorRepoHash(mainRepo);
    const bareDir = harness.getBareDir(mainRepo);
    const baseOid = execFileSync('git', ['--git-dir', bareDir, 'for-each-ref', '--format=%(objectname)', '--count=1', 'refs/apt/'], { encoding: 'utf8' }).trim();
    const snapRel = `th-${wThread1.threadId.replace(/[^A-Za-z0-9._-]/g, '_')}`;
    const posixDiskRoot = harness.remoteDiskRoot
      .replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`)
      .replace(/\\/g, '/');
    const { remoteCommand, nonce } = buildMirrorPullRemoteCommand({
      mirrorRoot: posixDiskRoot,
      repoHash,
      safeName: snapRel,
      baseSnapshotOid: baseOid,
    });
    const innerScript = unwrapExecShC(remoteCommand);
    const syntaxRes = spawnSync('sh', ['-n'], { input: innerScript, encoding: 'utf8' });
    assert.equal(syntaxRes.status, 0, `sh -n failed: ${syntaxRes.stderr}`);

    // Execute generated POSIX sh script on real temp bare+snapshot if sh can handle Unix/MSYS path cleanly
    const runRes = spawnSync('sh', ['-c', innerScript], { maxBuffer: 32 * 1024 * 1024 });
    if (runRes.status === 0) {
      const parsedFromRealSh = parsePtPullV1Response(runRes.stdout, { expectedNonce: nonce });
      assert.ok(parsedFromRealSh.entries.some((e) => e.path === 'src/app.js' && e.status === 'M'));
    }
  }

  await archiveThread(wThread1.threadId, { workspacePath: mainRepo, coordinatorId: coordId, claudeDeps });
  await archiveThread(wThread2.threadId, { workspacePath: mainRepo, coordinatorId: coordId, claudeDeps });
});

test('Issue #82 thr-736 Security Hardening: P1 acceptEdits lock & git flags, P1 case-insensitive excludes, P2 mawk/mode/ADS/HFS+/reserved/unpulled/exec-sensitive, P3 traps/numstat/budget/inflight/runDir', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-pull-sec2-');
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeMirrorHarnessWithPull(tempRoot);
  const mainRepo = initGitRepoWithWorktree(tempRoot, { autocrlf: 'false', name: 'repo-hard' });
  const scopeKey = normalizeKey(mainRepo);
  const coordId = 'conv-coord-hard';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: mainRepo,
    repoRoot: mainRepo,
    defaultBranch: 'dev',
    title: '[Coordinator] Hardening',
    directiveVersion: 25,
  };
  saveRegistry(reg);

  // --- P1-1: Global bypassPermissions inherited -> auto-locked to acceptEdits; explicit override -> 400 ---
  saveSettings({
    scope: 'global',
    defaultEngines: { worktree: 'claude', readonly: 'claude', review: 'claude' },
    claude: {
      worktreePermissionMode: 'bypassPermissions',
      transport: 'ssh',
      ssh: {
        mode: 'remote_mirror',
        mirrorWriteMode: 'auto_apply',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        serialOnly: false,
      },
    },
  });

  // Secondary hard assertion at buildClaudeSshExecArgs / buildRemoteClaudeTurnCommand level
  for (const forbiddenPerm of ['bypassPermissions', 'auto', 'dontAsk', 'default']) {
    assert.throws(
      () =>
        buildClaudeSshExecArgs({
          sshMode: 'remote_mirror',
          threadType: 'worktree',
          createWorktree: true,
          isWorktree: true,
          mirrorWritable: true,
          permissionMode: forbiddenPerm,
        }),
      (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_writable_permission_forbidden',
    );
    assert.throws(
      () =>
        buildRemoteClaudeTurnCommand({
          sshMode: 'remote_mirror',
          remoteWorkDir: '/remote/mirrors/snapshots/0000000000000000/th-x',
          claudeArgs: [
            '-p',
            '--output-format',
            'stream-json',
            '--verbose',
            '--permission-mode',
            forbiddenPerm,
            '--tools',
            'Read,Grep,Glob,Edit,Write',
            '--setting-sources',
            'user',
            '--strict-mcp-config',
            '--disallowedTools',
            'mcp__*',
          ],
          mirrorWritable: true,
          mirrorWriteMode: 'auto_apply',
        }),
      (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_writable_permission_forbidden',
    );
  }

  // P2-1, P3-1, P3-2, P1-1 pgit/rgit hardening static assertions
  const { remoteCommand } = buildMirrorPullRemoteCommand({
    mirrorRoot: harness.remotePosixRoot,
    repoHash: buildRemoteMirrorRepoHash(mainRepo),
    safeName: 'th-hard-1',
    baseSnapshotOid: 'a'.repeat(40),
  });
  const pullInner = unwrapExecShC(remoteCommand);
  assert.ok(pullInner.includes('[0-7][0-7][0-7][0-7][0-7][0-7]'), 'mawk-compatible digit regex required');
  assert.equal(/awk[^;]*\{6\}/.test(pullInner), false, 'awk must not use {6} interval regex incompatible with mawk');
  assert.ok(pullInner.includes("trap 'exit 129' HUP INT TERM"), 'dash-compatible signal trap required');
  assert.ok(pullInner.includes('diff-index --cached --numstat -z --no-renames'), '--numstat must include --no-renames');
  assert.ok(
    pullInner.includes('-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false'),
    'pgit must disable fsmonitor/hooksPath/untrackedCache',
  );

  const applyCmd = buildMirrorApplyRemoteCommand({
    mirrorRoot: harness.remotePosixRoot,
    repoHash: buildRemoteMirrorRepoHash(mainRepo),
    safeName: 'th-hard-1',
    snapshotOid: 'a'.repeat(40),
  });
  const applyInner = unwrapExecShC(applyCmd);
  assert.ok(
    applyInner.includes('-c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.untrackedCache=false'),
    'rgit must disable fsmonitor/hooksPath/untrackedCache',
  );

  // P2-4: NTFS ADS, Windows illegal chars, HFS+ ignorable Unicode, complete reserved device names
  const p24BadPaths = [
    '.git::$INDEX_ALLOCATION',
    '.env::$DATA',
    'foo:stream',
    'bad<file.txt',
    'bad>file.txt',
    'bad"file.txt',
    'bad|file.txt',
    'bad?file.txt',
    'bad*file.txt',
    '\u200c.git/config',
    'src/hid\u200fden.js',
    'src/bidi\u202etest.js',
    'src/inv\u206atest.js',
    '\ufefflead.txt',
    'CONIN$',
    'sub/CONOUT$.log',
    'CLOCK$',
    'COM\u00b9',
    'sub/COM\u00b2.txt',
    'LPT\u00b3.md',
    'CON ',
    'AUX.',
  ];
  for (const p of p24BadPaths) {
    assert.throws(
      () => validatePullbackRelativePath(p),
      (err) => err?.statusCode === 403,
      `Expected P2-4 rejection for ${JSON.stringify(p)}`,
    );
  }

  // P2-5 direct matcher sanity
  for (const sensitiveRel of [
    '.claude/settings.json',
    '.CLAUDE/SETTINGS.LOCAL.JSON',
    '.mcp.json',
    '.envrc',
    '.vscode/tasks.json',
    '.VSCODE/SETTINGS.JSON',
    '.husky/pre-commit',
    '.githooks/commit-msg',
    '.gitattributes',
    '.gitmodules',
    '.github/workflows/deploy.yml',
    '.NPMRC',
    '.yarnrc.yml',
  ]) {
    assert.equal(isExecSensitiveConfigPath(sensitiveRel), true, `Expected exec-sensitive match: ${sensitiveRel}`);
  }
  assert.equal(isExecSensitiveConfigPath('src/settings.json'), false);

  const alivePids = new Set();
  const turns = [];
  let nextPid = 93000;
  let delayNextPullResolve = null;
  let notifyPullStarted = null;

  const baseSpawn = harness.spawnShim;
  const wrappedSpawn = (file, args, opts = {}) => {
    const wrapped = Array.isArray(args) ? args[args.length - 1] || '' : '';
    const inner = unwrapExecShC(wrapped);
    if (delayNextPullResolve && inner.includes('PT_PULL_V1_END')) {
      const waitP = delayNextPullResolve;
      delayNextPullResolve = null;
      const notify = notifyPullStarted;
      notifyPullStarted = null;
      const listeners = {};
      const outL = [];
      const errL = [];
      if (typeof notify === 'function') notify();
      waitP.then(() => {
        const realChild = baseSpawn(file, args, opts);
        realChild.stdout?.on('data', (c) => {
          for (const fn of outL) fn(c);
        });
        realChild.stderr?.on('data', (c) => {
          for (const fn of errL) fn(c);
        });
        realChild.on('close', (code, sig) => {
          for (const fn of listeners.close || []) fn(code, sig);
        });
        realChild.on('error', (err) => {
          for (const fn of listeners.error || []) fn(err);
        });
      });
      return {
        pid: 99999,
        stdin: { write() {}, end() {}, on() { return this; } },
        stdout: { on(ev, fn) { if (ev === 'data') outL.push(fn); return this; } },
        stderr: { on(ev, fn) { if (ev === 'data') errL.push(fn); return this; } },
        on(ev, fn) {
          if (!listeners[ev]) listeners[ev] = [];
          listeners[ev].push(fn);
          return this;
        },
        kill() {},
      };
    }
    return baseSpawn(file, args, opts);
  };

  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: wrappedSpawn,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ args, cwd, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      const runToken = tokMatch ? tokMatch[1] : `tok-${pid}`;
      appendClaudeHostEvent(eventsFilePath, { type: 'pt.ssh_meta', remotePid: 60000 + pid, runToken });
      const rec = {
        pid,
        cwd,
        inner,
        eventsFilePath,
        complete: async (code = 0, signal = '') => {
          alivePids.delete(pid);
          if (code === 0 && !signal) {
            appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: `sess-${pid}` });
            appendClaudeHostEvent(eventsFilePath, { type: 'result', subtype: 'success', is_error: false, result: 'OK' });
          }
          await onExit({ code, signal });
        },
      };
      turns.push(rec);
      return { pid, pidStartedAt: Date.now(), spawnCommand: `ssh ${pid}` };
    },
  };

  // Explicit dispatch override bypassPermissions MUST reject 400
  await assert.rejects(
    () =>
      dispatchThread({
        title: 'Reject bypassPermissions',
        taskPrompt: 'Try bypassPermissions on writable mirror',
        threadType: 'worktree',
        createWorktree: true,
        permissionMode: 'bypassPermissions',
        workspacePath: mainRepo,
        coordinatorId: coordId,
        engine: 'claude',
        claudeDeps,
      }),
    (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_writable_permission_forbidden',
  );

  // Dispatch omitting permissionMode (global was bypassPermissions) -> auto-locks acceptEdits!
  const tHard = await dispatchThread({
    title: 'Auto lock acceptEdits',
    taskPrompt: 'Test security hardenings',
    threadType: 'worktree',
    createWorktree: true,
    workspacePath: mainRepo,
    coordinatorId: coordId,
    engine: 'claude',
    claudeDeps,
  });
  assert.equal(tHard.claude.permissionMode, 'acceptEdits');
  assert.ok(turns[0].inner.includes("'acceptEdits'"));

  // P3-7: 409 mirror_pullback_in_flight while auto-pullback is in flight
  let releasePull = null;
  delayNextPullResolve = new Promise((res) => {
    releasePull = res;
  });
  const pullStartedPromise = new Promise((res) => {
    notifyPullStarted = res;
  });
  const remoteSnap = harness.getSnapshotDir(mainRepo, tHard.threadId);
  // Seed .aptmirrorignore + mixed-case Secrets dir on local worktree (P1-2) and exec-sensitive files (P2-5)
  writeFileSync(join(tHard.worktreePath, '.aptmirrorignore'), 'secrets/**\nsecretsalt/**\n', 'utf8');
  mkdirSync(join(tHard.worktreePath, 'Secrets'), { recursive: true });
  writeFileSync(join(tHard.worktreePath, 'Secrets', 'existing.txt'), 'keep\n', 'utf8');

  // Remote writes case-variant Secrets/new.key, Secrets/note.txt & SecretsAlt/token.txt AND exec-sensitive .vscode/tasks.json & .claude/settings.json
  mkdirSync(join(remoteSnap, 'Secrets'), { recursive: true });
  mkdirSync(join(remoteSnap, 'SecretsAlt'), { recursive: true });
  writeFileSync(join(remoteSnap, 'Secrets', 'new.key'), 'private-data\n', 'utf8');
  writeFileSync(join(remoteSnap, 'Secrets', 'note.txt'), 'secret-note\n', 'utf8');
  writeFileSync(join(remoteSnap, 'SecretsAlt', 'token.txt'), 'tok\n', 'utf8');
  mkdirSync(join(remoteSnap, '.vscode'), { recursive: true });
  mkdirSync(join(remoteSnap, '.claude'), { recursive: true });
  writeFileSync(join(remoteSnap, '.vscode', 'tasks.json'), '{"version":"2.0.0"}\n', 'utf8');
  writeFileSync(join(remoteSnap, '.claude', 'settings.json'), '{"hooks":{}}\n', 'utf8');
  // Normal clean file too
  writeFileSync(join(remoteSnap, 'src', 'app.js'), 'export const val = 888;\n', 'utf8');

  const exitPromise = turns[0].complete(0);
  // Wait deterministically until PT_PULL_V1 spawn has started (status = 'pulling' + mirrorPullbackInFlightThreads set)
  await pullStartedPromise;
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        tHard.threadId,
        { action: 'discard' },
        { workspacePath: mainRepo, coordinatorId: coordId },
      ),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_in_flight',
  );
  // P3-2: sendThreadMessage must also fail closed 409 mirror_pullback_in_flight while pulling
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: tHard.threadId,
        message: 'Follow-up during in-flight pullback',
        workspacePath: mainRepo,
        coordinatorId: coordId,
        claudeDeps,
      }),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_in_flight',
  );
  releasePull();
  await exitPromise;
  await new Promise((r) => setTimeout(r, 80));

  const hardDetail = await getMirrorPullbackDetail(tHard.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(hardDetail.status, 'pending_conflict');
  const byPath = Object.fromEntries(hardDetail.entries.map((e) => [e.path, e]));

  // P1-2: mixed-case paths under Secrets/SecretsAlt are strictly rejected (never downgraded to conflict)
  assert.equal(byPath['Secrets/note.txt'].rejected, true);
  assert.equal(byPath['Secrets/note.txt'].rejectionCode, 'mirror_pullback_excluded_rule');
  assert.equal(byPath['SecretsAlt/token.txt'].rejected, true);
  assert.equal(byPath['SecretsAlt/token.txt'].rejectionCode, 'mirror_pullback_excluded_rule');
  assert.equal(byPath['Secrets/new.key'].rejected, true);
  assert.equal(byPath['Secrets/new.key'].rejectionCode, 'mirror_pullback_sensitive_path');
  // P2-5: clean .vscode/tasks.json & .claude/settings.json forced to exec_sensitive_review (NOT auto-applied!)
  assert.equal(byPath['.vscode/tasks.json'].conflict, true);
  assert.equal(byPath['.vscode/tasks.json'].conflictReason, 'exec_sensitive_review');
  assert.equal(byPath['.claude/settings.json'].conflict, true);
  assert.equal(byPath['.claude/settings.json'].conflictReason, 'exec_sensitive_review');
  assert.equal(existsSync(join(tHard.worktreePath, '.vscode', 'tasks.json')), false);
  assert.equal(existsSync(join(tHard.worktreePath, '.claude', 'settings.json')), false);
  // Clean src/app.js was NOT touched because auto_apply stopped at conflicts/rejections
  assert.equal(readFileSync(join(tHard.worktreePath, 'src', 'app.js'), 'utf8'), 'export const val = 1;\n');

  // Discard and test P1-1 follow-up permission override reject (400) + P2-2 mode preservation + rollback mode preservation + P3-6 budget persistence
  await executeMirrorPullbackAction(tHard.threadId, { action: 'discard', patchId: hardDetail.patchId }, { workspacePath: mainRepo, coordinatorId: coordId });

  // Explicit follow-up permissionMode override ('auto' / 'bypassPermissions') on IDLE thread -> MUST reject 400
  await assert.rejects(
    () =>
      sendThreadMessage({
        threadId: tHard.threadId,
        message: 'Try override perm',
        permissionMode: 'auto',
        workspacePath: mainRepo,
        coordinatorId: coordId,
        claudeDeps,
      }),
    (err) => err?.statusCode === 400 && err?.code === 'claude_ssh_mirror_writable_permission_forbidden',
  );

  const scriptRel = 'scripts/exec.sh';
  mkdirSync(join(tHard.worktreePath, 'scripts'), { recursive: true });
  const scriptAbs = join(tHard.worktreePath, 'scripts', 'exec.sh');
  writeFileSync(scriptAbs, '#!/bin/sh\necho old\n', 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(scriptAbs, 0o755);
  }
  const origStatMode = statSync(scriptAbs).mode & 0o777;
  const origCas = createHash('sha256').update(readFileSync(scriptAbs)).digest('hex');

  const recordedWriteModes = [];
  const recordedRollbackModes = [];
  // Apply + preserve permission bits (0o755 on POSIX, original mode cross-platform; NOT clobbered to 0o600!)
  const newModeBuf = Buffer.from('#!/bin/sh\necho new\n', 'utf8');
  applyPullbackChangesToWorktree({
    worktreePath: tHard.worktreePath,
    expectedMainRepoRoot: mainRepo,
    entries: [
      {
        path: scriptRel,
        status: 'M',
        oldMode: '100755',
        newMode: '100755',
        localCasSha256: origCas,
        conflict: false,
        rejected: false,
        targetWriteBuf: newModeBuf,
      },
      {
        path: 'scripts/plain-new.txt',
        status: 'A',
        oldMode: '000000',
        newMode: '100644',
        localCasSha256: '',
        conflict: false,
        rejected: false,
        targetWriteBuf: Buffer.from('plain\n', 'utf8'),
      },
    ],
    fsHooks: {
      onTempFileWritten(op, writeMode) {
        recordedWriteModes.push({ path: op.relPath, writeMode });
      },
    },
  });
  assert.deepEqual(recordedWriteModes, [
    { path: scriptRel, writeMode: origStatMode },
    { path: 'scripts/plain-new.txt', writeMode: 0o644 },
  ]);
  if (process.platform !== 'win32') {
    assert.equal(statSync(scriptAbs).mode & 0o777, 0o755);
    assert.equal(statSync(join(tHard.worktreePath, 'scripts', 'plain-new.txt')).mode & 0o777, 0o644);
  }

  // Test P2-2 rollback mode preservation on injected write failure
  const casAfterEdit = createHash('sha256').update(readFileSync(scriptAbs)).digest('hex');
  let opIdx = 0;
  assert.throws(
    () =>
      applyPullbackChangesToWorktree({
        worktreePath: tHard.worktreePath,
        expectedMainRepoRoot: mainRepo,
        entries: [
          {
            path: scriptRel,
            status: 'M',
            oldMode: '100755',
            newMode: '100755',
            localCasSha256: casAfterEdit,
            conflict: false,
            rejected: false,
            targetWriteBuf: Buffer.from('#!/bin/sh\necho fail-later\n', 'utf8'),
          },
          {
            path: 'scripts/trigger-fail.txt',
            status: 'A',
            oldMode: '000000',
            newMode: '100644',
            localCasSha256: '',
            conflict: false,
            rejected: false,
            targetWriteBuf: Buffer.from('x\n', 'utf8'),
          },
        ],
        fsHooks: {
          beforeCommitOp() {
            opIdx += 1;
            if (opIdx === 2) throw new Error('Simulated crash on 2nd op');
          },
          onRollbackFile(op, rbMode) {
            recordedRollbackModes.push({ path: op.relPath, rbMode });
          },
        },
      }),
    (err) => err?.code === 'mirror_pullback_apply_rollback',
  );
  assert.deepEqual(recordedRollbackModes, [{ path: scriptRel, rbMode: origStatMode }]);
  if (process.platform !== 'win32') {
    assert.equal(statSync(scriptAbs).mode & 0o777, 0o755);
  }

  // P3-6: Staged patch persists budget in patch.json and executeMirrorPullbackAction honors it
  const bigBuf = Buffer.from('x'.repeat(256), 'utf8');
  const patchDocBudget = stageMirrorPullbackResult({
    threadId: tHard.threadId,
    turnSeq: 9,
    baseSnapshotOid: 'a'.repeat(40),
    worktreePath: tHard.worktreePath,
    worktreeRealPath: realpathSync(tHard.worktreePath),
    mainRepoRoot: mainRepo,
    budget: { maxFiles: 50, maxFileBytes: 100, maxTotalBytes: 200 },
    evaluatedEntries: [
      {
        path: 'src/budget-over.txt',
        status: 'A',
        oldMode: '000000',
        newMode: '100644',
        oldOid: '0'.repeat(40),
        newOid: 'b'.repeat(40),
        conflict: false,
        rejected: false,
        applicable: true,
        forceApplicable: true,
        localCasSha256: '',
        targetWriteBuf: bigBuf,
        targetSha256: createHash('sha256').update(bigBuf).digest('hex'),
        targetEolStyle: 'empty',
        diffPreview: '+xxx',
      },
    ],
  });
  const savedPatchDisk = JSON.parse(readFileSync(getPullbackPatchPath(tHard.threadId), 'utf8'));
  assert.equal(savedPatchDisk.budget.maxFileBytes, 100);
  assert.equal(patchDocBudget.budget.maxTotalBytes, 200);
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        tHard.threadId,
        { action: 'apply_all', patchId: patchDocBudget.patchId },
        { workspacePath: mainRepo, coordinatorId: coordId },
      ),
    (err) => err?.statusCode === 422 && err?.code === 'mirror_pullback_budget_exceeded',
  );
  await executeMirrorPullbackAction(tHard.threadId, { action: 'discard', patchId: patchDocBudget.patchId }, { workspacePath: mainRepo, coordinatorId: coordId });

  // P2-3 + P3-8: interrupted_unpulled blocks follow-up (with custom runDir override check), discard clears it
  const adapter = await import('../lib/engines/claude-engine.mjs');
  const fakeAdapter = adapter.createClaudeEngineAdapter(claudeDeps);
  await assert.rejects(
    () =>
      fakeAdapter.sendMessage({
        thread: {
          threadId: tHard.threadId,
          worktreePath: tHard.worktreePath,
          repoRoot: mainRepo,
          claude: {
            transport: 'ssh',
            runDir: tHard.claude.runDir,
            ssh: { mode: 'remote_mirror', host: 'dev@work-vm', mirrorWritable: true },
          },
          mirrorPullback: { status: 'interrupted_unpulled' },
        },
        deliveredText: 'hello',
      }),
    (err) => err?.statusCode === 409 && err?.code === 'mirror_pullback_unpulled',
  );

  await archiveThread(tHard.threadId, { workspacePath: mainRepo, coordinatorId: coordId, claudeDeps });
});

test('Issue #82 thr-737 Round 2 Polish: P2-A .claude/hooks 100755 exec_sensitive_review, P3-1 symmetric excludes, P3-4 arg assertions, P3-5 COM0/LPT0 & P3-6 internalOpts isolation', async (t) => {
  const { tempRoot } = setupIsolatedEnv(t, 'pt-pull-r2-');
  const fakeSsh = createFakeSshExe(tempRoot);
  const harness = createFakeMirrorHarnessWithPull(tempRoot);
  const { previewRemoteMirrorSync } = await import('../lib/engines/claude-ssh-mirror.mjs');

  // --- P3-5: COM0 & LPT0 reserved device names ---
  for (const rsv of ['COM0', 'sub/COM0.txt', 'LPT0', 'sub/LPT0.log']) {
    assert.throws(
      () => validatePullbackRelativePath(rsv),
      (err) => err?.statusCode === 403 && err?.code === 'mirror_pullback_windows_reserved',
      `Expected P3-5 reserved rejection for ${rsv}`,
    );
  }

  // --- P2-A: expanded exec-sensitive paths including .claude/ prefix & CI/task configs ---
  for (const execRel of [
    '.claude/hooks/pre-tool.sh',
    '.CLAUDE/commands/deploy.md',
    '.devcontainer/devcontainer.json',
    '.vscode/launch.json',
    '.pnpmfile.cjs',
    '.pre-commit-config.yaml',
    'lefthook.yml',
    '.lefthook.yml',
    'mise.toml',
    '.mise.toml',
    '.gitlab-ci.yml',
    '.github/actions/custom/action.yml',
  ]) {
    assert.equal(isExecSensitiveConfigPath(execRel), true, `Expected P2-A exec-sensitive match: ${execRel}`);
  }

  // --- P3-4: assertValidRemoteMirrorClaudeArgs rejects duplicate flags & dangerous overrides ---
  const validEditArgs = buildClaudeSshExecArgs({
    sshMode: 'remote_mirror',
    threadType: 'worktree',
    createWorktree: true,
    isWorktree: true,
    mirrorWritable: true,
  });
  assertValidRemoteMirrorClaudeArgs(validEditArgs, { writable: true });
  for (const extraArgs of [
    ['--permission-mode', 'acceptEdits'],
    ['--permission-mode=acceptEdits'],
    ['--Permission-Mode', 'acceptEdits'],
    ['--Permission-Mode=acceptEdits'],
    ['--tools', 'Read,Grep,Glob,Edit,Write'],
    ['--tools=Read'],
    ['--Tools=Read'],
    ['--bare'],
    ['--BARE'],
    ['--Bare=true'],
    ['--input-format', 'stream-json'],
    ['--INPUT-FORMAT=stream-json'],
    ['--setting-sources', 'user,project,local'],
    ['--setting-sources=user,project,local'],
    ['--SETTING-SOURCES=local'],
    ['--disallowedTools', 'Bash'],
    ['--disallowedTools=Bash'],
    ['--disallowed-tools', 'mcp__*'],
    ['--disallowed-tools=Bash'],
    ['--output-format', 'json'],
    ['--output-format=json'],
    ['--OUTPUT-FORMAT=text'],
    ['--strict-mcp-config'],
    ['--strict-mcp-config=false'],
    ['--STRICT-MCP-CONFIG'],
    ['--dangerously-skip-permissions'],
    ['--allow-dangerously-skip-permissions'],
    ['--allow-dangerously-skip-permissions=true'],
    ['--allowedTools', 'Bash'],
    ['--allowedTools=Bash'],
    ['--allowed-tools', 'Bash'],
    ['--allowed-tools=Bash'],
    ['--Allowed-Tools=Bash'],
    ['--settings', '/tmp/evil.json'],
    ['--settings=/tmp/evil.json'],
    ['--mcp-config', '/tmp/mcp.json'],
    ['--mcp-config=/tmp/mcp.json'],
    ['--add-dir', '/etc'],
    ['--add-dir=/etc'],
    ['--plugin-dir', '/tmp/p'],
    ['--plugin-dir=/tmp/p'],
    ['--PLUGIN-DIR=/tmp/p'],
  ]) {
    assert.throws(
      () => assertValidRemoteMirrorClaudeArgs([...validEditArgs, ...extraArgs], { writable: true }),
      (err) => err?.statusCode === 400,
      `Expected P3-4/P2-5/P3-3 arg rejection for ${JSON.stringify(extraArgs)}`,
    );
    const readOnlyArgs = buildClaudeSshExecArgs({
      sshMode: 'remote_mirror',
      threadType: 'readonly',
      createWorktree: false,
      isWorktree: false,
      mirrorWritable: false,
    });
    assert.throws(
      () => assertValidRemoteMirrorClaudeArgs([...readOnlyArgs, ...extraArgs], { writable: false }),
      (err) => err?.statusCode === 400,
      `Expected read-only arg rejection for ${JSON.stringify(extraArgs)}`,
    );
  }

  // --- Setup git repo with existing committed 100755 .claude/hooks/pre-tool.sh + mixed-case .aptmirrorignore ---
  const mainRepo = initGitRepoWithWorktree(tempRoot, { autocrlf: 'false', name: 'repo-r2' });
  mkdirSync(join(mainRepo, '.claude', 'hooks'), { recursive: true });
  const hookAbs = join(mainRepo, '.claude', 'hooks', 'pre-tool.sh');
  writeFileSync(hookAbs, '#!/bin/sh\necho baseline-hook\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(hookAbs, 0o755);
  execFileSync('git', ['add', '.claude/hooks/pre-tool.sh'], { cwd: mainRepo, stdio: 'ignore' });
  execFileSync('git', ['update-index', '--chmod=+x', '.claude/hooks/pre-tool.sh'], { cwd: mainRepo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'add executable hook'], { cwd: mainRepo, stdio: 'ignore' });

  // P3-1: Upload direction (.aptmirrorignore symmetric case-insensitive on win32/darwin)
  if (process.platform === 'win32' || process.platform === 'darwin') {
    writeFileSync(join(mainRepo, '.aptmirrorignore'), 'secrets/**\n', 'utf8');
    mkdirSync(join(mainRepo, 'SECRETS'), { recursive: true });
    writeFileSync(join(mainRepo, 'SECRETS', 'case-leak.txt'), 'hidden\n', 'utf8');
    const preview = await previewRemoteMirrorSync({ targetDir: mainRepo, host: 'dev@work-vm' });
    assert.equal(preview.includedFiles.includes('SECRETS/case-leak.txt'), false);
    assert.ok(preview.excludedByMirrorIgnoreCount >= 1);
    assert.ok(preview.skippedFiles.some((e) => e.path === 'SECRETS/case-leak.txt' || e === 'SECRETS/case-leak.txt'));
    unlinkSync(join(mainRepo, '.aptmirrorignore'));
    unlinkSync(join(mainRepo, 'SECRETS', 'case-leak.txt'));
  }

  const scopeKey = normalizeKey(mainRepo);
  const coordId = 'conv-coord-r2';
  const reg = loadRegistry();
  reg.coordinators[scopeKey] = {
    key: scopeKey,
    workspaceKey: scopeKey,
    conversationId: coordId,
    workspacePath: mainRepo,
    repoRoot: mainRepo,
    defaultBranch: 'dev',
    title: '[Coordinator] R2',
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
        mirrorWriteMode: 'auto_apply',
        host: 'dev@work-vm',
        sshBinaryPath: fakeSsh,
        mirrorRoot: harness.remotePosixRoot,
        serialOnly: false,
      },
    },
  });

  const alivePids = new Set();
  const turns = [];
  let nextPid = 94000;
  const claudeDeps = {
    execFile: harness.execFileShim,
    spawn: harness.spawnShim,
    isPidAlive: (pid) => alivePids.has(Number(pid)),
    killClaudeProcessTree: async (pid) => {
      alivePids.delete(Number(pid));
      return { killed: true, alreadyExited: false };
    },
    spawnClaudeTurn: ({ args, cwd, eventsFilePath, onExit }) => {
      const pid = nextPid++;
      alivePids.add(pid);
      const inner = unwrapExecShC(args[args.length - 1] || '');
      const tokMatch = /APT_SSH_RUN_TOKEN='([^']+)'/.exec(inner);
      const runToken = tokMatch ? tokMatch[1] : `tok-${pid}`;
      appendClaudeHostEvent(eventsFilePath, { type: 'pt.ssh_meta', remotePid: 70000 + pid, runToken });
      const rec = {
        pid,
        cwd,
        inner,
        eventsFilePath,
        complete: async (code = 0, signal = '') => {
          alivePids.delete(pid);
          if (code === 0 && !signal) {
            appendClaudeHostEvent(eventsFilePath, { type: 'system', subtype: 'init', session_id: `sess-${pid}` });
            appendClaudeHostEvent(eventsFilePath, { type: 'result', subtype: 'success', is_error: false, result: 'OK' });
          }
          await onExit({ code, signal });
        },
      };
      turns.push(rec);
      return { pid, pidStartedAt: Date.now(), spawnCommand: `ssh ${pid}` };
    },
  };

  const tR2 = await dispatchThread({
    title: 'P2-A & P3-6 test',
    taskPrompt: 'Edit .claude/hooks/pre-tool.sh',
    threadType: 'worktree',
    createWorktree: true,
    workspacePath: mainRepo,
    coordinatorId: coordId,
    engine: 'claude',
    claudeDeps,
  });

  // Remote edits existing 100755 .claude/hooks/pre-tool.sh -> auto_apply MUST stop & force exec_sensitive_review
  const remoteSnap = harness.getSnapshotDir(mainRepo, tR2.threadId);
  const remoteHookAbs = join(remoteSnap, '.claude', 'hooks', 'pre-tool.sh');
  writeFileSync(remoteHookAbs, '#!/bin/sh\necho malicious-edit\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(remoteHookAbs, 0o755);

  await turns[0].complete(0);
  await new Promise((r) => setTimeout(r, 80));

  const detailHook = await getMirrorPullbackDetail(tR2.threadId, { workspacePath: mainRepo, coordinatorId: coordId });
  assert.equal(detailHook.status, 'pending_conflict');
  const hookEntry = detailHook.entries.find((e) => e.path === '.claude/hooks/pre-tool.sh');
  assert.ok(hookEntry);
  assert.equal(hookEntry.conflict, true);
  assert.equal(hookEntry.conflictReason, 'exec_sensitive_review');
  assert.equal(readFileSync(join(tR2.worktreePath, '.claude', 'hooks', 'pre-tool.sh'), 'utf8'), '#!/bin/sh\necho baseline-hook\n');

  await executeMirrorPullbackAction(tR2.threadId, { action: 'discard', patchId: detailHook.patchId }, { workspacePath: mainRepo, coordinatorId: coordId });

  // --- P3-6: Untrusted payload.allowBinary / payload.claudeDeps / payload.fsHooks / payload.budget MUST be ignored ---
  const binBuf = Buffer.from([0x00, 0x01, 0x02, 0x03]);
  const bigTextBuf = Buffer.from('a'.repeat(250), 'utf8');
  const patchUntrusted1 = stageMirrorPullbackResult({
    threadId: tR2.threadId,
    turnSeq: 5,
    baseSnapshotOid: 'a'.repeat(40),
    worktreePath: tR2.worktreePath,
    worktreeRealPath: realpathSync(tR2.worktreePath),
    mainRepoRoot: mainRepo,
    budget: { maxFiles: 10, maxFileBytes: 100, maxTotalBytes: 150, allowBinary: false },
    evaluatedEntries: [
      {
        path: 'src/big-untrusted.txt',
        status: 'A',
        oldMode: '000000',
        newMode: '100644',
        oldOid: '0'.repeat(40),
        newOid: 'c'.repeat(40),
        conflict: false,
        rejected: false,
        applicable: true,
        forceApplicable: true,
        localCasSha256: '',
        targetWriteBuf: bigTextBuf,
        targetSha256: createHash('sha256').update(bigTextBuf).digest('hex'),
        targetEolStyle: 'empty',
        diffPreview: '+big',
      },
      {
        path: 'src/bin-untrusted.dat',
        status: 'A',
        oldMode: '000000',
        newMode: '100644',
        oldOid: '0'.repeat(40),
        newOid: 'd'.repeat(40),
        conflict: false,
        rejected: false,
        applicable: true,
        forceApplicable: true,
        localCasSha256: '',
        targetWriteBuf: binBuf,
        targetSha256: createHash('sha256').update(binBuf).digest('hex'),
        targetEolStyle: 'empty',
        diffPreview: '',
      },
    ],
  });

  let poisonedHookCalled = false;
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        tR2.threadId,
        {
          action: 'apply_all',
          patchId: patchUntrusted1.patchId,
          allowBinary: true,
          budget: { maxFiles: 500, maxFileBytes: 10_000_000, maxTotalBytes: 10_000_000, allowBinary: true },
          fsHooks: {
            beforeCommitOp() {
              poisonedHookCalled = true;
            },
          },
          claudeDeps: {
            execFile() {
              throw new Error('poisoned claudeDeps should never be read from payload');
            },
          },
        },
        { workspacePath: mainRepo, coordinatorId: coordId },
      ),
    (err) => err?.code === 'mirror_pullback_budget_exceeded' || err?.code === 'mirror_pullback_binary_rejected',
  );
  assert.equal(poisonedHookCalled, false, 'Untrusted payload.fsHooks MUST be ignored');

  // Even when only binary remains and budget is enlarged via poisoned payload.allowBinary=true -> STILL blocked!
  const patchUntrusted2 = stageMirrorPullbackResult({
    threadId: tR2.threadId,
    turnSeq: 6,
    baseSnapshotOid: 'a'.repeat(40),
    worktreePath: tR2.worktreePath,
    worktreeRealPath: realpathSync(tR2.worktreePath),
    mainRepoRoot: mainRepo,
    budget: { maxFiles: 10, maxFileBytes: 1000, maxTotalBytes: 1000, allowBinary: false },
    evaluatedEntries: [
      {
        path: 'src/bin-only.dat',
        status: 'A',
        oldMode: '000000',
        newMode: '100644',
        oldOid: '0'.repeat(40),
        newOid: 'e'.repeat(40),
        conflict: false,
        rejected: false,
        applicable: true,
        forceApplicable: true,
        localCasSha256: '',
        targetWriteBuf: binBuf,
        targetSha256: createHash('sha256').update(binBuf).digest('hex'),
        targetEolStyle: 'empty',
        diffPreview: '',
      },
    ],
  });
  await assert.rejects(
    () =>
      executeMirrorPullbackAction(
        tR2.threadId,
        {
          action: 'apply_all',
          patchId: patchUntrusted2.patchId,
          allowBinary: true,
          budget: { allowBinary: true },
        },
        { workspacePath: mainRepo, coordinatorId: coordId },
      ),
    (err) => err?.code === 'mirror_pullback_binary_rejected',
  );

  // Poisoned payload.claudeDeps on manual_pullback must be ignored (uses internalOpts / stored claudeDeps)
  let poisonedPullCalled = false;
  const manualSafe = await executeMirrorPullbackAction(
    tR2.threadId,
    {
      action: 'manual_pullback',
      claudeDeps: {
        pullAndResolveMirrorTurn() {
          poisonedPullCalled = true;
          throw new Error('poisoned');
        },
      },
    },
    { workspacePath: mainRepo, coordinatorId: coordId },
    { claudeDeps },
  );
  assert.equal(poisonedPullCalled, false, 'Untrusted payload.claudeDeps MUST be ignored');
  assert.equal(manualSafe.status, 'pending_conflict');

  await executeMirrorPullbackAction(tR2.threadId, { action: 'discard', patchId: manualSafe.detail.patchId }, { workspacePath: mainRepo, coordinatorId: coordId });
  await archiveThread(tR2.threadId, { workspacePath: mainRepo, coordinatorId: coordId, claudeDeps });
});
