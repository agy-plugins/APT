import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix as posixPath, resolve } from 'node:path';
import {
  buildSshTransportArgs,
  CLAUDE_SSH_DEFAULTS,
  CLAUDE_SSH_MIRROR_LIMITS,
  formatPosixPathExpr,
  normalizeClaudeSshHostKey,
  resolveSshExecutable,
  shellQuotePosix,
  validateClaudeSshHost,
  validateClaudeSshMirrorRoot,
  validateClaudeSshPort,
  validateClaudeSshRemotePath,
  wrapPosixShCommand,
} from './claude-ssh.mjs';
import {
  isBinaryBuffer,
  isExcludedSensitiveOrLockPath,
  isFileBinaryHead,
  makePackerError,
  resolveSafeFileWithinRoot,
  resolveValidatedReviewTargetDir,
  scanTextForHardcodedSecrets,
  throwIfSecretFindings,
} from './claude-ssh-packer.mjs';
import { buildSanitizedSubprocessEnv, redactPotentialSecrets, runExecFile } from './codex-client.mjs';
import { resolveGitRepoRootPureFs } from './codex-external-sessions.mjs';

export const CLAUDE_SSH_MIRROR_MAX_REFS = 32;
export const CLAUDE_SSH_MIRROR_OID_RE = /^[0-9a-f]{40,64}$/i;
export const CLAUDE_SSH_MIRROR_REPO_HASH_RE = /^[0-9a-f]{16}$/;
export const CLAUDE_SSH_MIRROR_SNAP_NAME_RE = /^th-[A-Za-z0-9._-]{1,96}$/;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const inProcessMirrorSyncQueues = new Map(); // lockKey -> Promise chain

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return '';
  }
}

export function buildRemoteMirrorRepoHash(mainRepoRoot) {
  const clean = String(mainRepoRoot || '').trim();
  if (!clean) {
    throw makePackerError('Repository root is required to compute mirror repo hash.');
  }
  const resolved = safeRealpath(clean) || resolve(clean);
  const norm =
    process.platform === 'win32'
      ? resolved.toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')
      : resolved.replace(/\/+$/, '');
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

export function sanitizeRemoteMirrorSnapshotName(threadId) {
  const raw = String(threadId || '').trim();
  const sanitized = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[.-]+/, '');
  const trimmed = sanitized.slice(0, 96);
  const token =
    trimmed && trimmed !== '.' && trimmed !== '..'
      ? trimmed
      : createHash('sha256').update(raw || 'thread').digest('hex').slice(0, 16);
  const name = `th-${token}`;
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(name)) {
    throw makePackerError(`Invalid threadId "${raw}" for remote mirror snapshot.`);
  }
  return name;
}

function buildIsolatedGitEnv(baseEnv = process.env, { gitDir = '', objectDir = '', indexFile = '' } = {}) {
  const cleanEnv = buildSanitizedSubprocessEnv(baseEnv);
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_OBJECT_DIRECTORY;
  delete cleanEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;
  if (gitDir) cleanEnv.GIT_DIR = gitDir;
  if (objectDir) cleanEnv.GIT_OBJECT_DIRECTORY = objectDir;
  if (indexFile) cleanEnv.GIT_INDEX_FILE = indexFile;
  return cleanEnv;
}

function runGitAsync(
  args,
  cwd,
  {
    env = process.env,
    input = undefined,
    execFileFn = execFile,
    timeoutMs = 20_000,
    maxBuffer = 16 * 1024 * 1024,
  } = {},
) {
  return new Promise((resolveGit, rejectGit) => {
    try {
      const gitArgs = [
        '--no-optional-locks',
        '-c',
        'core.quotepath=false',
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.safecrlf=false',
        '--literal-pathspecs',
        ...args,
      ];
      const child = execFileFn(
        'git',
        gitArgs,
        {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          encoding: 'utf8',
          maxBuffer,
          timeout: timeoutMs,
          ...(input !== undefined ? { input } : {}),
        },
        (err, stdout, stderr) => {
          if (err) {
            const msg = String(stderr || err.message || 'git command failed').trim();
            rejectGit(makePackerError(`Git command failed: ${msg.slice(0, 360)}`));
            return;
          }
          resolveGit(String(stdout ?? ''));
        },
      );
      if (input !== undefined && child?.stdin && typeof child.stdin.end === 'function') {
        try {
          child.stdin.on('error', () => {});
          child.stdin.end(input);
        } catch {
          // Ignore synchronous stream closure
        }
      }
    } catch (err) {
      rejectGit(makePackerError(err?.message || 'Failed to invoke git.'));
    }
  });
}

async function runWithInProcessMirrorQueue(lockKey, fn) {
  const prev = inProcessMirrorSyncQueues.get(lockKey) || Promise.resolve();
  let releaseNext;
  const current = new Promise((resolveNext) => {
    releaseNext = resolveNext;
  });
  const chained = prev.catch(() => {}).then(() => current);
  inProcessMirrorSyncQueues.set(lockKey, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    releaseNext();
    if (inProcessMirrorSyncQueues.get(lockKey) === chained) {
      inProcessMirrorSyncQueues.delete(lockKey);
    }
  }
}

function runSshBinaryWithStdin({
  binaryPath,
  args,
  env,
  stdinBuffer = null,
  timeoutMs = 60_000,
  execFileFn = execFile,
  spawnFn = null,
}) {
  const hasCustomExecFile = typeof execFileFn === 'function' && execFileFn !== execFile;
  const hasPayload = Boolean(stdinBuffer && stdinBuffer.length > 0);
  if (typeof spawnFn === 'function' || (!hasCustomExecFile && hasPayload)) {
    const spawner = typeof spawnFn === 'function' ? spawnFn : spawn;
    return new Promise((resolveRun) => {
      let settled = false;
      let timer = null;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolveRun(res);
      };
      try {
        const child = spawner(binaryPath, args, {
          env,
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        const maxCapture = 2 * 1024 * 1024;
        if (child.stdout) {
          child.stdout.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stdoutBytes < maxCapture) {
              stdoutChunks.push(buf);
              stdoutBytes += buf.length;
            }
          });
        }
        if (child.stderr) {
          child.stderr.on('data', (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            if (stderrBytes < maxCapture) {
              stderrChunks.push(buf);
              stderrBytes += buf.length;
            }
          });
        }
        child.on('error', (err) => {
          finish({
            ok: false,
            exitCode: 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            error: String(err?.message || 'SSH spawn failed'),
            errCode: String(err?.code || ''),
          });
        });
        child.on('close', (code) => {
          finish({
            ok: code === 0,
            exitCode: typeof code === 'number' ? code : 1,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            error: code === 0 ? '' : `SSH exited with code ${code}`,
            errCode: '',
          });
        });
        timer = setTimeout(() => {
          try {
            child.kill('SIGTERM');
          } catch {
            // Ignore kill error
          }
          finish({
            ok: false,
            exitCode: 124,
            stdout: Buffer.concat(stdoutChunks).toString('utf8'),
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            error: `SSH mirror command timed out after ${timeoutMs}ms.`,
            errCode: 'ETIMEDOUT',
          });
        }, timeoutMs);
        if (child.stdin) {
          child.stdin.on('error', () => {});
          if (hasPayload) {
            child.stdin.end(stdinBuffer);
          } else {
            child.stdin.end();
          }
        }
      } catch (err) {
        finish({
          ok: false,
          exitCode: 1,
          stdout: '',
          stderr: '',
          error: String(err?.message || 'Failed to spawn SSH.'),
          errCode: String(err?.code || ''),
        });
      }
    });
  }

  return new Promise((resolveRun) => {
    try {
      const child = execFileFn(
        binaryPath,
        args,
        {
          env,
          shell: false,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          encoding: 'utf8',
          windowsHide: true,
          ...(hasPayload ? { input: stdinBuffer } : {}),
        },
        (err, stdout, stderr) => {
          resolveRun({
            ok: !err,
            exitCode: err && typeof err.code === 'number' ? err.code : err ? 1 : 0,
            stdout: String(stdout || ''),
            stderr: String(stderr || ''),
            error: err ? String(err.message || '') : '',
            errCode: err?.code ? String(err.code) : '',
          });
        },
      );
      if (child?.stdin && typeof child.stdin.end === 'function') {
        try {
          child.stdin.on('error', () => {});
          if (hasPayload) {
            child.stdin.end(stdinBuffer);
          } else {
            child.stdin.end();
          }
        } catch {
          // Ignore synchronous stream closure
        }
      }
    } catch (syncErr) {
      resolveRun({
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: '',
        error: String(syncErr?.message || syncErr),
        errCode: String(syncErr?.code || ''),
      });
    }
  });
}

async function inspectGitCheckoutContext(effectiveDir, { execFileFn = execFile } = {}) {
  const pureGit = resolveGitRepoRootPureFs(effectiveDir);
  if (!pureGit?.repoRoot) {
    throw makePackerError(
      'Claude Code SSH mode "remote_mirror" requires a valid Git repository or Git worktree.',
      400,
      'claude_ssh_remote_mirror_not_git_repo',
    );
  }
  const cleanEnv = buildIsolatedGitEnv(process.env);
  const revRaw = await runGitAsync(
    ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'],
    effectiveDir,
    { env: cleanEnv, execFileFn },
  );
  const revLines = revRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (revLines.length < 3) {
    throw makePackerError(
      'Unable to resolve Git directory layout for remote_mirror.',
      400,
      'claude_ssh_remote_mirror_not_git_repo',
    );
  }
  const absGitDir = resolve(effectiveDir, revLines[0]);
  const absCommonDir = resolve(effectiveDir, revLines[1]);
  const absTopLevel = resolve(effectiveDir, revLines[2]);
  const sourceObjectsDir = join(absCommonDir, 'objects');
  if (!existsSync(sourceObjectsDir)) {
    throw makePackerError(
      `Git objects directory not found at "${sourceObjectsDir}".`,
      400,
      'claude_ssh_remote_mirror_not_git_repo',
    );
  }
  const mainRepoRoot =
    pureGit.mainRepoRoot ||
    (basename(absCommonDir).toLowerCase() === '.git' ? dirname(absCommonDir) : absTopLevel);
  const repoHash = buildRemoteMirrorRepoHash(mainRepoRoot);

  let headOid = '';
  let headTreeOid = '';
  let headCommitDate = '1970-01-01T00:00:00Z';
  let headBranch = '';
  try {
    const rawHead = await runGitAsync(['rev-parse', '--verify', 'HEAD'], effectiveDir, {
      env: cleanEnv,
      execFileFn,
    });
    const cand = rawHead.trim();
    if (CLAUDE_SSH_MIRROR_OID_RE.test(cand)) {
      headOid = cand;
    }
  } catch {
    headOid = '';
  }

  if (headOid) {
    try {
      const metaRaw = await runGitAsync(
        ['show', '-s', '--format=%T%n%cI', headOid],
        effectiveDir,
        { env: cleanEnv, execFileFn },
      );
      const [treeLine, dateLine] = metaRaw.split(/\r?\n/);
      if (treeLine && CLAUDE_SSH_MIRROR_OID_RE.test(treeLine.trim())) {
        headTreeOid = treeLine.trim();
      }
      if (dateLine && dateLine.trim()) {
        headCommitDate = dateLine.trim();
      }
    } catch {
      // Fallback to default deterministic timestamp
    }
    try {
      headBranch = (
        await runGitAsync(['rev-parse', '--abbrev-ref', 'HEAD'], effectiveDir, {
          env: cleanEnv,
          execFileFn,
        })
      ).trim();
    } catch {
      headBranch = '';
    }
  }

  return {
    effectiveDir,
    mainRepoRoot,
    absGitDir,
    absCommonDir,
    absTopLevel,
    sourceObjectsDir,
    repoHash,
    headOid,
    headTreeOid,
    headCommitDate,
    headBranch,
  };
}

function parseGitStatusPorcelainZ(rawStatus) {
  const tokens = String(rawStatus || '').split('\0');
  const candidates = new Map(); // relPath -> { x, y, renamedFrom }
  const deletedOrigins = new Set();
  let i = 0;
  while (i < tokens.length) {
    const entry = tokens[i++];
    if (!entry) continue;
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const rawRel = entry.slice(3).replace(/\\/g, '/');
    let origRel = '';
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origRel = String(tokens[i++] || '').replace(/\\/g, '/');
      if ((x === 'R' || y === 'R') && origRel) {
        deletedOrigins.add(origRel);
      }
    }
    if (rawRel) {
      candidates.set(rawRel, { x, y, origRel });
    }
  }
  return { candidates, deletedOrigins };
}

async function queryHeadExecutableModes(effectiveDir, relPaths, headOid, { execFileFn = execFile } = {}) {
  const execSet = new Set();
  if (!headOid || !Array.isArray(relPaths) || relPaths.length === 0) return execSet;
  const cleanEnv = buildIsolatedGitEnv(process.env);
  const BATCH = 80;
  for (let i = 0; i < relPaths.length; i += BATCH) {
    const batch = relPaths.slice(i, i + BATCH);
    try {
      const out = await runGitAsync(['ls-tree', '-z', headOid, '--', ...batch], effectiveDir, {
        env: cleanEnv,
        execFileFn,
      });
      for (const rec of out.split('\0')) {
        if (!rec) continue;
        const tabIdx = rec.indexOf('\t');
        if (tabIdx <= 0) continue;
        const mode = rec.slice(0, 6);
        const pathPart = rec.slice(tabIdx + 1).replace(/\\/g, '/');
        if (mode === '100755' && pathPart) {
          execSet.add(pathPart);
        }
      }
    } catch {
      // Ignore individual mode lookup errors and fall back to 100644
    }
  }
  return execSet;
}

async function collectAndScanMirrorDirtyFiles({
  effectiveDir,
  headOid = '',
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  readBuffers = true,
  execFileFn = execFile,
} = {}) {
  const cleanEnv = buildIsolatedGitEnv(process.env);
  const rawStatus = await runGitAsync(
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    effectiveDir,
    { env: cleanEnv, execFileFn },
  );

  const { candidates, deletedOrigins } = parseGitStatusPorcelainZ(rawStatus);
  const includedDirtyEntries = [];
  const includedFiles = [];
  const deletedFiles = [];
  const excludedFiles = [];
  const seenDeleted = new Set();
  const seenExcluded = new Set();

  const recordExcluded = (path, reason) => {
    if (!path || seenExcluded.has(path)) return;
    seenExcluded.add(path);
    excludedFiles.push({ path, reason });
  };
  const recordDeleted = (path) => {
    if (!path || seenDeleted.has(path)) return;
    seenDeleted.add(path);
    deletedFiles.push(path);
  };

  for (const origRel of deletedOrigins) {
    if (candidates.has(origRel)) continue;
    if (CONTROL_CHAR_RE.test(origRel) || origRel.split('/').some((s) => s === '..')) continue;
    const excl = isExcludedSensitiveOrLockPath(origRel);
    if (excl.excluded) {
      recordExcluded(origRel, excl.reason);
      continue;
    }
    const absOrig = join(effectiveDir, ...origRel.split('/'));
    if (!safeLstat(absOrig)) {
      recordDeleted(origRel);
    }
  }

  let estimatedDirtyBytes = 0;
  const regularCandidates = [];
  for (const [cleanRel, info] of candidates.entries()) {
    if (!cleanRel || CONTROL_CHAR_RE.test(cleanRel) || cleanRel.split('/').some((s) => s === '..')) {
      recordExcluded(cleanRel || '<invalid>', 'invalid_path');
      continue;
    }
    const excl = isExcludedSensitiveOrLockPath(cleanRel);
    if (excl.excluded) {
      recordExcluded(cleanRel, excl.reason);
      continue;
    }
    const absCand = join(effectiveDir, ...cleanRel.split('/'));
    const lst = safeLstat(absCand);
    if (!lst) {
      if (info.x !== '?') {
        recordDeleted(cleanRel);
      }
      continue;
    }
    if (lst.isSymbolicLink()) {
      recordExcluded(cleanRel, 'symlink');
      continue;
    }
    if (lst.isDirectory()) {
      recordExcluded(cleanRel, 'directory_or_submodule');
      continue;
    }
    if (!lst.isFile()) {
      recordExcluded(cleanRel, 'non_regular');
      continue;
    }
    const checked = resolveSafeFileWithinRoot(effectiveDir, cleanRel);
    if (isFileBinaryHead(checked.absPath)) {
      recordExcluded(checked.relPath, 'binary');
      continue;
    }
    if (checked.size > maxBundleBytes * 4) {
      throw makePackerError(
        `Dirty file "${checked.relPath}" (${checked.size} bytes) exceeds remote_mirror maxBundleBytes budget (${maxBundleBytes} bytes).`,
        400,
        'claude_ssh_bundle_too_large',
        {
          actualBytes: checked.size,
          maxBundleBytes,
        },
      );
    }
    const buf = readFileSync(checked.absPath);
    if (isBinaryBuffer(buf)) {
      recordExcluded(checked.relPath, 'binary');
      continue;
    }
    const scan = scanTextForHardcodedSecrets(buf.toString('utf8'), { filePath: checked.relPath });
    throwIfSecretFindings(scan.findings);
    estimatedDirtyBytes += buf.length;
    regularCandidates.push({
      relPath: checked.relPath,
      absPath: checked.absPath,
      byteSize: buf.length,
      isPosixExec: process.platform !== 'win32' && (lst.mode & 0o111) !== 0,
      ...(readBuffers ? { buf } : {}),
    });
  }

  const headExecSet =
    process.platform === 'win32' && regularCandidates.length > 0
      ? await queryHeadExecutableModes(
          effectiveDir,
          regularCandidates.map((c) => c.relPath),
          headOid,
          { execFileFn },
        )
      : new Set();

  for (const item of regularCandidates) {
    const mode = item.isPosixExec || headExecSet.has(item.relPath) ? '100755' : '100644';
    includedFiles.push(item.relPath);
    includedDirtyEntries.push({
      relPath: item.relPath,
      absPath: item.absPath,
      byteSize: item.byteSize,
      mode,
      ...(item.buf ? { buf: item.buf } : {}),
    });
  }

  return {
    includedDirtyEntries,
    includedFiles,
    deletedFiles,
    excludedFiles,
    estimatedDirtyBytes,
  };
}

async function synthesizeTempMirrorSnapshot({
  ctx,
  dirty,
  execFileFn = execFile,
} = {}) {
  const tempWorkDir = mkdtempSync(join(tmpdir(), 'apt-claude-mirror-'));
  const tempGitDir = join(tempWorkDir, 'git');
  const tempObjectsDir = join(tempGitDir, 'objects');
  const tempIndexFile = join(tempWorkDir, 'index');
  const cleanup = () => {
    try {
      rmSync(tempWorkDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of temp snapshot workspace
    }
  };

  try {
    mkdirSync(join(tempObjectsDir, 'info'), { recursive: true });
    mkdirSync(join(tempObjectsDir, 'pack'), { recursive: true });
    mkdirSync(join(tempGitDir, 'refs', 'apt'), { recursive: true });
    writeFileSync(join(tempGitDir, 'HEAD'), 'ref: refs/apt/snapshot\n', 'utf8');
    writeFileSync(
      join(tempObjectsDir, 'info', 'alternates'),
      `${ctx.sourceObjectsDir.replace(/\\/g, '/')}\n`,
      'utf8',
    );

    const isoEnv = buildIsolatedGitEnv(process.env, {
      gitDir: tempGitDir,
      objectDir: tempObjectsDir,
      indexFile: tempIndexFile,
    });

    const hasDirtyOps = dirty.includedDirtyEntries.length > 0 || dirty.deletedFiles.length > 0;
    let snapshotOid = ctx.headOid;

    if (!ctx.headOid || hasDirtyOps) {
      if (ctx.headOid) {
        await runGitAsync(['read-tree', ctx.headOid], ctx.effectiveDir, {
          env: isoEnv,
          execFileFn,
        });
      }

      // Hash dirty text buffers from memory (zero TOCTOU between secret scan & blob write)
      const BATCH_CONCURRENCY = 4;
      for (let i = 0; i < dirty.includedDirtyEntries.length; i += BATCH_CONCURRENCY) {
        const chunk = dirty.includedDirtyEntries.slice(i, i + BATCH_CONCURRENCY);
        await Promise.all(
          chunk.map(async (entry) => {
            const oid = await runGitAsync(['hash-object', '-w', '--stdin'], ctx.effectiveDir, {
              env: isoEnv,
              input: entry.buf,
              execFileFn,
            });
            entry.blobOid = oid.trim();
          }),
        );
      }

      if (hasDirtyOps) {
        const indexLines = [];
        for (const entry of dirty.includedDirtyEntries) {
          indexLines.push(`${entry.mode} ${entry.blobOid}\t${entry.relPath}`);
        }
        for (const delPath of dirty.deletedFiles) {
          indexLines.push(`0 0000000000000000000000000000000000000000\t${delPath}`);
        }
        const batchInput = `${indexLines.join('\0')}\0`;
        await runGitAsync(['update-index', '-z', '--index-info'], ctx.effectiveDir, {
          env: isoEnv,
          input: batchInput,
          execFileFn,
        });
      }

      const treeOid = (
        await runGitAsync(['write-tree'], ctx.effectiveDir, {
          env: isoEnv,
          execFileFn,
        })
      ).trim();

      if (ctx.headOid && ctx.headTreeOid && treeOid === ctx.headTreeOid) {
        snapshotOid = ctx.headOid;
      } else {
        const commitEnv = {
          ...isoEnv,
          GIT_AUTHOR_NAME: 'APT Mirror',
          GIT_AUTHOR_EMAIL: 'apt-mirror@local',
          GIT_COMMITTER_NAME: 'APT Mirror',
          GIT_COMMITTER_EMAIL: 'apt-mirror@local',
          GIT_AUTHOR_DATE: ctx.headCommitDate || '1970-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: ctx.headCommitDate || '1970-01-01T00:00:00Z',
        };
        const commitArgs = ['commit-tree', treeOid];
        if (ctx.headOid) {
          commitArgs.push('-p', ctx.headOid);
        }
        commitArgs.push('-m', 'APT remote_mirror snapshot');
        snapshotOid = (
          await runGitAsync(commitArgs, ctx.effectiveDir, {
            env: commitEnv,
            execFileFn,
          })
        ).trim();
      }
    }

    if (!CLAUDE_SSH_MIRROR_OID_RE.test(snapshotOid)) {
      throw makePackerError('Failed to synthesize valid Git snapshot commit OID.');
    }
    writeFileSync(join(tempGitDir, 'refs', 'apt', 'snapshot'), `${snapshotOid}\n`, 'utf8');

    return {
      tempWorkDir,
      tempGitDir,
      isoEnv,
      snapshotOid,
      cleanup,
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

async function createMirrorBundleBuffer({
  ctx,
  tempSnap,
  remoteKnownRefs = [],
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  forceFull = false,
  execFileFn = execFile,
} = {}) {
  const validCandidates = [];
  const seenRefs = new Set();
  if (!forceFull && Array.isArray(remoteKnownRefs)) {
    for (const r of remoteKnownRefs) {
      const clean = String(r || '').trim().toLowerCase();
      if (!CLAUDE_SSH_MIRROR_OID_RE.test(clean) || seenRefs.has(clean)) continue;
      seenRefs.add(clean);
      validCandidates.push(clean);
      if (validCandidates.length >= CLAUDE_SSH_MIRROR_MAX_REFS) break;
    }
  }

  let localBasisOids = [];
  if (validCandidates.length > 0) {
    try {
      const batchOut = await runGitAsync(
        ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
        ctx.effectiveDir,
        {
          env: tempSnap.isoEnv,
          input: `${validCandidates.join('\n')}\n`,
          execFileFn,
        },
      );
      for (const line of batchOut.split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 2 && parts[1] === 'commit' && CLAUDE_SSH_MIRROR_OID_RE.test(parts[0])) {
          localBasisOids.push(parts[0]);
        }
      }
    } catch {
      localBasisOids = [];
    }
  }

  let useIncremental = false;
  if (localBasisOids.length > 0) {
    try {
      const revArgs = [
        'rev-list',
        '--count',
        'refs/apt/snapshot',
        ...localBasisOids.map((oid) => `^${oid}`),
      ];
      const countRaw = await runGitAsync(revArgs, ctx.effectiveDir, {
        env: tempSnap.isoEnv,
        execFileFn,
      });
      useIncremental = Number(countRaw.trim()) > 0;
    } catch {
      useIncremental = false;
    }
  }

  const bundlePath = join(tempSnap.tempWorkDir, forceFull ? 'full.bundle' : 'sync.bundle');
  const bundleArgs = ['bundle', 'create', bundlePath, 'refs/apt/snapshot'];
  if (useIncremental) {
    for (const oid of localBasisOids) {
      bundleArgs.push(`^${oid}`);
    }
  }

  await runGitAsync(bundleArgs, ctx.effectiveDir, {
    env: tempSnap.isoEnv,
    timeoutMs: 60_000,
    execFileFn,
  });

  const st = statSync(bundlePath);
  const actualBytes = Number(st.size) || 0;
  if (actualBytes > maxBundleBytes) {
    throw makePackerError(
      `Git mirror bundle (${actualBytes} bytes) exceeds maxBundleBytes limit (${maxBundleBytes} bytes). Increase maxBundleBytes or reduce repository/dirty size.`,
      400,
      'claude_ssh_bundle_too_large',
      {
        actualBytes,
        maxBundleBytes,
        incremental: useIncremental,
      },
    );
  }
  const bundleBuffer = readFileSync(bundlePath);
  return {
    bundleBuffer,
    bundleBytes: bundleBuffer.length,
    incremental: useIncremental,
    basisCount: useIncremental ? localBasisOids.length : 0,
  };
}

export function buildMirrorQueryRemoteCommand({
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  repoHash,
  safeName,
  snapshotOid,
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(String(repoHash || ''))) {
    throw makePackerError(`Invalid mirror repoHash "${String(repoHash || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror snapshot name "${String(safeName || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_OID_RE.test(String(snapshotOid || ''))) {
    throw makePackerError(`Invalid mirror snapshotOid "${String(snapshotOid || '')}".`);
  }
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);
  const bareRefExpr = shellQuotePosix(`refs/apt/threads/${safeName}`);
  const oidQuoted = shellQuotePosix(snapshotOid);

  const script = [
    `MIRROR_RAW=${mirrorExpr}`,
    'mkdir -p "$MIRROR_RAW" || exit 1',
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" && pwd -P) || exit 1',
    `BARE_DIR="$MIRROR_ROOT/${repoHash}.git"`,
    'SNAP_BASE="$MIRROR_ROOT/snapshots"',
    `SNAP_DIR="$SNAP_BASE/${safeName}"`,
    `META_FILE="$SNAP_BASE/.meta/${safeName}.oid"`,
    'printf "PT_MIRROR_ROOT=%s\\n" "$MIRROR_ROOT"',
    'printf "PT_MIRROR_WORK_DIR=%s\\n" "$SNAP_DIR"',
    'if command -v git >/dev/null 2>&1; then printf "PT_MIRROR_GIT=1\\n"; else printf "PT_MIRROR_GIT=0\\n"; exit 127; fi',
    `if [ -d "$BARE_DIR/objects" ]; then printf "PT_MIRROR_BARE=1\\n"; git --git-dir="$BARE_DIR" for-each-ref --sort=-committerdate --count=16 --format=PT_MIRROR_REF=%(objectname) refs/ 2>/dev/null || true; git --git-dir="$BARE_DIR" log --all --max-count=${CLAUDE_SSH_MIRROR_MAX_REFS} --format=PT_MIRROR_REF=%H 2>/dev/null || true; if git --git-dir="$BARE_DIR" cat-file -e "${snapshotOid}^{commit}" 2>/dev/null; then printf "PT_MIRROR_HAS_SNAP=1\\n"; else printf "PT_MIRROR_HAS_SNAP=0\\n"; fi; else printf "PT_MIRROR_BARE=0\\n"; printf "PT_MIRROR_HAS_SNAP=0\\n"; fi`,
    'CUR_OID=""',
    'if [ -d "$SNAP_DIR" ] && [ -f "$META_FILE" ]; then CUR_OID=$(cat "$META_FILE" 2>/dev/null | tr -d " \\r\\n"); fi',
    `if [ "$CUR_OID" = ${oidQuoted} ] && [ -d "$SNAP_DIR" ]; then printf "PT_MIRROR_SNAP_MATCH=1\\n"; else printf "PT_MIRROR_SNAP_MATCH=0\\n"; fi`,
    `printf "PT_MIRROR_REF_SPEC=%s\\n" ${bareRefExpr}`,
  ].join('; ');
  return wrapPosixShCommand(script);
}

export function buildMirrorApplyRemoteCommand({
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  repoHash,
  safeName,
  snapshotOid,
  hasBundle = true,
  skipCheckout = false,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
  skipSafeNames = [],
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(String(repoHash || ''))) {
    throw makePackerError(`Invalid mirror repoHash "${String(repoHash || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror snapshot name "${String(safeName || '')}".`);
  }
  if (!CLAUDE_SSH_MIRROR_OID_RE.test(String(snapshotOid || ''))) {
    throw makePackerError(`Invalid mirror snapshotOid "${String(snapshotOid || '')}".`);
  }
  const ttlHours =
    Number.isInteger(Number(snapshotTtlHours)) &&
    Number(snapshotTtlHours) >= CLAUDE_SSH_MIRROR_LIMITS.minSnapshotTtlHours &&
    Number(snapshotTtlHours) <= CLAUDE_SSH_MIRROR_LIMITS.maxSnapshotTtlHours
      ? Number(snapshotTtlHours)
      : CLAUDE_SSH_DEFAULTS.snapshotTtlHours;
  const maxSnaps =
    Number.isInteger(Number(maxSnapshots)) &&
    Number(maxSnapshots) >= CLAUDE_SSH_MIRROR_LIMITS.minMaxSnapshots &&
    Number(maxSnapshots) <= CLAUDE_SSH_MIRROR_LIMITS.maxMaxSnapshots
      ? Number(maxSnapshots)
      : CLAUDE_SSH_DEFAULTS.maxSnapshots;

  const validSkips = new Set([safeName]);
  if (Array.isArray(skipSafeNames)) {
    for (const item of skipSafeNames) {
      const s = String(item || '').trim();
      if (CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(s)) {
        validSkips.add(s);
      }
    }
  }
  const skipListQuoted = shellQuotePosix(` ${[...validSkips].join(' ')} `);
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);
  const ttlMinutes = ttlHours * 60;

  const parts = [
    `MIRROR_RAW=${mirrorExpr}`,
    'mkdir -p "$MIRROR_RAW" || exit 1',
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" && pwd -P) || exit 1',
    `BARE_DIR="$MIRROR_ROOT/${repoHash}.git"`,
    'SNAP_BASE="$MIRROR_ROOT/snapshots"',
    `SNAP_DIR="$SNAP_BASE/${safeName}"`,
    'META_DIR="$SNAP_BASE/.meta"',
    `META_FILE="$META_DIR/${safeName}.oid"`,
    'mkdir -p "$SNAP_BASE" "$META_DIR" || exit 1',
    'if [ ! -d "$BARE_DIR/objects" ]; then git init --bare "$BARE_DIR" >/dev/null || exit 1; fi',
    'TMP_BUNDLE=""',
    `TMP_IDX="$BARE_DIR/apt-idx-${safeName}.$$"`,
    `STAGE_DIR="$SNAP_BASE/.stage-${safeName}.$$"`,
    `OLD_DIR="$SNAP_BASE/.old-${safeName}.$$"`,
    'trap \'if [ -n "$TMP_BUNDLE" ]; then rm -f "$TMP_BUNDLE" 2>/dev/null || true; fi; rm -f "$TMP_IDX" 2>/dev/null || true; rm -rf "$STAGE_DIR" "$OLD_DIR" 2>/dev/null || true\' EXIT HUP INT TERM',
  ];

  if (hasBundle) {
    parts.push(
      `TMP_BUNDLE="$BARE_DIR/apt-bundle-${safeName}.$$.bundle"`,
      'cat > "$TMP_BUNDLE" || exit 1',
      `git --git-dir="$BARE_DIR" fetch --no-tags "$TMP_BUNDLE" "+refs/apt/snapshot:refs/apt/threads/${safeName}" 1>&2 || exit 1`,
      'rm -f "$TMP_BUNDLE"',
      'TMP_BUNDLE=""',
    );
  }

  if (!skipCheckout) {
    parts.push(
      `git --git-dir="$BARE_DIR" update-ref "refs/apt/threads/${safeName}" ${shellQuotePosix(snapshotOid)} 2>/dev/null || true`,
      'rm -rf "$STAGE_DIR" "$OLD_DIR"',
      'mkdir -p "$STAGE_DIR" || exit 1',
      `GIT_INDEX_FILE="$TMP_IDX" git -c core.symlinks=false --git-dir="$BARE_DIR" read-tree ${shellQuotePosix(snapshotOid)} || exit 1`,
      'GIT_INDEX_FILE="$TMP_IDX" git -c core.symlinks=false --git-dir="$BARE_DIR" --work-tree="$STAGE_DIR" checkout-index -a -f || exit 1',
      'rm -f "$TMP_IDX"',
      'if [ -d "$SNAP_DIR" ]; then mv "$SNAP_DIR" "$OLD_DIR" || exit 1; fi',
      'if mv "$STAGE_DIR" "$SNAP_DIR"; then rm -rf "$OLD_DIR" 2>/dev/null || true; else if [ -d "$OLD_DIR" ] && [ ! -d "$SNAP_DIR" ]; then mv "$OLD_DIR" "$SNAP_DIR" 2>/dev/null || true; fi; exit 1; fi',
      `printf "%s\\n" ${shellQuotePosix(snapshotOid)} > "$META_FILE" || exit 1`,
      'touch "$SNAP_DIR" 2>/dev/null || true',
    );
  } else {
    parts.push('touch "$SNAP_DIR" 2>/dev/null || true');
  }

  parts.push(
    `for d in "$SNAP_BASE"/th-*; do [ -d "$d" ] || continue; bname=$(basename "$d"); case ${skipListQuoted} in *" $bname "*) continue ;; esac; if [ -n "$(find "$d" -maxdepth 0 -mmin +${ttlMinutes} 2>/dev/null)" ]; then rm -rf "$d" "$META_DIR/\${bname}.oid" 2>/dev/null || true; git --git-dir="$BARE_DIR" update-ref -d "refs/apt/threads/\${bname}" 2>/dev/null || true; fi; done`,
    `KEPT=0; for bname in $(cd "$SNAP_BASE" && ls -1dt th-* 2>/dev/null); do d="$SNAP_BASE/$bname"; [ -d "$d" ] || continue; case ${skipListQuoted} in *" $bname "*) KEPT=$((KEPT + 1)); continue ;; esac; KEPT=$((KEPT + 1)); if [ "$KEPT" -gt ${maxSnaps} ]; then rm -rf "$d" "$META_DIR/\${bname}.oid" 2>/dev/null || true; git --git-dir="$BARE_DIR" update-ref -d "refs/apt/threads/\${bname}" 2>/dev/null || true; fi; done`,
    'printf "PT_MIRROR_WORK_DIR=%s\\n" "$SNAP_DIR"',
    'printf "PT_MIRROR_APPLIED=1\\n"',
  );

  return wrapPosixShCommand(parts.join('; '));
}

export function buildMirrorCleanupRemoteCommand({
  mirrorRoot = '',
  safeName,
  repoHash = '',
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(mirrorRoot, { required: true });
  if (!CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(String(safeName || ''))) {
    throw makePackerError(`Invalid mirror snapshot name "${String(safeName || '')}".`);
  }
  const cleanRepoHash = String(repoHash || '').trim();
  const validRepoHash = CLAUDE_SSH_MIRROR_REPO_HASH_RE.test(cleanRepoHash) ? cleanRepoHash : '';
  const mirrorExpr = formatPosixPathExpr(cleanMirrorRoot);

  const parts = [
    `MIRROR_RAW=${mirrorExpr}`,
    'if [ ! -d "$MIRROR_RAW" ]; then printf "PT_MIRROR_CLEAN=missing_root\\n"; exit 0; fi',
    'MIRROR_ROOT=$(cd "$MIRROR_RAW" && pwd -P) || exit 1',
    'SNAP_BASE="$MIRROR_ROOT/snapshots"',
    `SNAP_DIR="$SNAP_BASE/${safeName}"`,
    `META_FILE="$SNAP_BASE/.meta/${safeName}.oid"`,
    'if [ -d "$SNAP_DIR" ] || [ -e "$META_FILE" ]; then rm -rf "$SNAP_DIR" "$META_FILE" 2>/dev/null || true; printf "PT_MIRROR_CLEAN=removed\\n"; else printf "PT_MIRROR_CLEAN=already_absent\\n"; fi',
  ];
  if (validRepoHash) {
    parts.push(
      `BARE_DIR="$MIRROR_ROOT/${validRepoHash}.git"`,
      `if [ -d "$BARE_DIR/objects" ]; then git --git-dir="$BARE_DIR" update-ref -d "refs/apt/threads/${safeName}" 2>/dev/null || true; fi`,
    );
  }
  return wrapPosixShCommand(parts.join('; '));
}

function parseMirrorQueryStdout(stdout = '', expectedSafeName = '') {
  const lines = String(stdout || '').split(/\r?\n/);
  let resolvedMirrorRoot = '';
  let resolvedWorkDir = '';
  let gitOk = null;
  let bareExists = false;
  let hasSnap = false;
  let snapMatch = false;
  const knownRefs = [];
  const seen = new Set();

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('PT_MIRROR_ROOT=')) {
      resolvedMirrorRoot = line.slice('PT_MIRROR_ROOT='.length).trim();
    } else if (line.startsWith('PT_MIRROR_WORK_DIR=')) {
      resolvedWorkDir = line.slice('PT_MIRROR_WORK_DIR='.length).trim();
    } else if (line === 'PT_MIRROR_GIT=1') {
      gitOk = true;
    } else if (line === 'PT_MIRROR_GIT=0') {
      gitOk = false;
    } else if (line === 'PT_MIRROR_BARE=1') {
      bareExists = true;
    } else if (line === 'PT_MIRROR_BARE=0') {
      bareExists = false;
    } else if (line === 'PT_MIRROR_HAS_SNAP=1') {
      hasSnap = true;
    } else if (line === 'PT_MIRROR_HAS_SNAP=0') {
      hasSnap = false;
    } else if (line === 'PT_MIRROR_SNAP_MATCH=1') {
      snapMatch = true;
    } else if (line === 'PT_MIRROR_SNAP_MATCH=0') {
      snapMatch = false;
    } else if (line.startsWith('PT_MIRROR_REF=')) {
      const oid = line.slice('PT_MIRROR_REF='.length).trim().toLowerCase();
      if (CLAUDE_SSH_MIRROR_OID_RE.test(oid) && !seen.has(oid)) {
        seen.add(oid);
        if (knownRefs.length < CLAUDE_SSH_MIRROR_MAX_REFS) {
          knownRefs.push(oid);
        }
      }
    }
  }

  if (expectedSafeName && resolvedWorkDir) {
    const expectedSuffix = `/snapshots/${expectedSafeName}`;
    if (!resolvedWorkDir.startsWith('/') || !resolvedWorkDir.endsWith(expectedSuffix)) {
      throw makePackerError(
        `Unexpected remote mirror snapshot path "${resolvedWorkDir}" returned by remote host.`,
        400,
        'claude_ssh_mirror_invalid_remote_path',
      );
    }
    validateClaudeSshRemotePath(resolvedWorkDir, {
      required: true,
      allowTrailingSlash: false,
      label: 'remoteWorkDir',
    });
  }

  return {
    resolvedMirrorRoot,
    resolvedWorkDir,
    gitOk,
    bareExists,
    hasSnap,
    snapMatch,
    knownRefs,
  };
}

function parseMirrorApplyStdout(stdout = '', expectedSafeName = '') {
  const lines = String(stdout || '').split(/\r?\n/);
  let resolvedWorkDir = '';
  let applied = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('PT_MIRROR_WORK_DIR=')) {
      resolvedWorkDir = line.slice('PT_MIRROR_WORK_DIR='.length).trim();
    } else if (line === 'PT_MIRROR_APPLIED=1') {
      applied = true;
    }
  }
  if (expectedSafeName && resolvedWorkDir) {
    const expectedSuffix = `/snapshots/${expectedSafeName}`;
    if (!resolvedWorkDir.startsWith('/') || !resolvedWorkDir.endsWith(expectedSuffix)) {
      throw makePackerError(
        `Unexpected remote mirror snapshot path "${resolvedWorkDir}" returned by remote host.`,
        400,
        'claude_ssh_mirror_invalid_remote_path',
      );
    }
    validateClaudeSshRemotePath(resolvedWorkDir, {
      required: true,
      allowTrailingSlash: false,
      label: 'remoteWorkDir',
    });
  }
  return { resolvedWorkDir, applied };
}

/**
 * Performs a zero-SSH-dial, zero-.git-write dry-run preview for `remote_mirror` mode,
 * inspecting HEAD, dirty files (staged + unstaged + untracked + deletions), packer exclusions,
 * hardcoded secret checks (fail-closed 400), and estimated dirty volume against `maxBundleBytes`.
 */
export async function previewRemoteMirrorSync({
  repoRoot = '',
  targetDir = '',
  targetWorktreePath = '',
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
  taskPrompt = '',
  execFileFn = execFile,
} = {}) {
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(
    mirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
    { required: true },
  );
  const cleanPrompt = String(taskPrompt ?? '').trim();
  if (cleanPrompt) {
    const promptScan = scanTextForHardcodedSecrets(cleanPrompt, { filePath: '<prompt>' });
    throwIfSecretFindings(promptScan.findings);
  }

  const effectiveDir = resolveValidatedReviewTargetDir({
    repoRoot: repoRoot || targetDir,
    targetDir: targetDir || repoRoot,
    targetWorktreePath,
  });
  const ctx = await inspectGitCheckoutContext(effectiveDir, { execFileFn });
  const dirty = await collectAndScanMirrorDirtyFiles({
    effectiveDir: ctx.effectiveDir,
    headOid: ctx.headOid,
    maxBundleBytes,
    readBuffers: false,
    execFileFn,
  });

  const remoteMirrorBaseDir = `${cleanMirrorRoot}/${ctx.repoHash}.git`;
  const remoteSnapshotsDir = `${cleanMirrorRoot}/snapshots`;

  return {
    ok: true,
    sshMode: 'remote_mirror',
    mode: 'remote_mirror',
    headCommit: ctx.headOid,
    headCommitShort: ctx.headOid ? ctx.headOid.slice(0, 12) : '',
    headBranch: ctx.headBranch,
    repoHash: ctx.repoHash,
    mainRepoRoot: ctx.mainRepoRoot,
    targetDir: ctx.effectiveDir,
    mirrorRoot: cleanMirrorRoot,
    remoteMirrorBaseDir,
    remoteSnapshotsDir,
    includedFiles: dirty.includedFiles,
    deletedFiles: dirty.deletedFiles,
    skippedFiles: dirty.excludedFiles,
    dirtyFileCount: dirty.includedFiles.length + dirty.deletedFiles.length,
    estimatedDirtyBytes: dirty.estimatedDirtyBytes,
    maxBundleBytes,
    snapshotTtlHours,
    maxSnapshots,
    overLimit: dirty.estimatedDirtyBytes > maxBundleBytes,
  };
}

/**
 * Synchronizes the local repository/worktree state (committed HEAD + sanitized uncommitted changes)
 * to a remote bare mirror repo and atomically checks out a `.git`-less snapshot directory with
 * `-c core.symlinks=false` over a strict one-way OpenSSH stdin channel.
 */
export async function syncRemoteMirror({
  threadId,
  host,
  port = null,
  sshBinaryPath = '',
  mirrorRoot = CLAUDE_SSH_DEFAULTS.mirrorRoot,
  connectTimeoutSec = CLAUDE_SSH_DEFAULTS.connectTimeoutSec,
  maxBundleBytes = CLAUDE_SSH_DEFAULTS.maxBundleBytes,
  snapshotTtlHours = CLAUDE_SSH_DEFAULTS.snapshotTtlHours,
  maxSnapshots = CLAUDE_SSH_DEFAULTS.maxSnapshots,
  repoRoot = '',
  targetDir = '',
  targetWorktreePath = '',
  taskPrompt = '',
  skipSafeThreadIds = [],
  withBareSyncLock = null,
  env = process.env,
  platform = process.platform,
  execFileFn = execFile,
  execFileSyncFn = undefined,
  spawnFn = null,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
} = {}) {
  const validHost = validateClaudeSshHost(host, { required: true });
  const validPort = validateClaudeSshPort(port);
  const hostKey = normalizeClaudeSshHostKey(validHost, validPort);
  const cleanMirrorRoot = validateClaudeSshMirrorRoot(
    mirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
    { required: true },
  );
  const safeName = sanitizeRemoteMirrorSnapshotName(threadId);
  const skipSafeNames = Array.isArray(skipSafeThreadIds)
    ? skipSafeThreadIds
        .map((id) => {
          const s = String(id || '').trim();
          if (CLAUDE_SSH_MIRROR_SNAP_NAME_RE.test(s)) return s;
          return s ? sanitizeRemoteMirrorSnapshotName(s) : '';
        })
        .filter(Boolean)
    : [];

  const cleanPrompt = String(taskPrompt ?? '').trim();
  if (cleanPrompt) {
    const promptScan = scanTextForHardcodedSecrets(cleanPrompt, { filePath: '<prompt>' });
    throwIfSecretFindings(promptScan.findings);
  }

  const effectiveDir = resolveValidatedReviewTargetDir({
    repoRoot: repoRoot || targetDir,
    targetDir: targetDir || repoRoot,
    targetWorktreePath,
  });
  const ctx = await inspectGitCheckoutContext(effectiveDir, { execFileFn });

  const sshExe = resolveSshExecutableFn({
    configuredPath: sshBinaryPath,
    platform,
    env,
    ...(execFileSyncFn ? { execFileSyncFn } : {}),
    skipSystemPathLookup,
  });
  if (!sshExe?.found || !sshExe?.binaryPath) {
    throw makePackerError(
      sshBinaryPath
        ? `Configured SSH executable not found or invalid (${sshBinaryPath}).`
        : 'OpenSSH client (ssh) was not found on PATH or standard install locations.',
      400,
      'claude_ssh_binary_missing',
    );
  }

  const dirty = await collectAndScanMirrorDirtyFiles({
    effectiveDir: ctx.effectiveDir,
    headOid: ctx.headOid,
    maxBundleBytes,
    readBuffers: true,
    execFileFn,
  });

  const tempSnap = await synthesizeTempMirrorSnapshot({
    ctx,
    dirty,
    execFileFn,
  });

  const childEnv = buildSanitizedSubprocessEnv(env);
  const queryTimeoutMs = Math.max((Number(connectTimeoutSec) || 10) * 1000 + 10_000, 20_000);
  const applyTimeoutMs = Math.max((Number(connectTimeoutSec) || 10) * 1000 + 60_000, 90_000);
  const bareLockKey = `${hostKey}:${ctx.repoHash}`;

  const runBareSyncCriticalSection = async () => {
    const queryCmd = buildMirrorQueryRemoteCommand({
      mirrorRoot: cleanMirrorRoot,
      repoHash: ctx.repoHash,
      safeName,
      snapshotOid: tempSnap.snapshotOid,
    });
    const queryArgs = buildSshTransportArgs({
      host: validHost,
      port: validPort,
      connectTimeoutSec,
      remoteCommand: queryCmd,
    });
    const queryRes = await runExecFile(sshExe.binaryPath, queryArgs, {
      env: childEnv,
      timeoutMs: queryTimeoutMs,
      execFileFn,
    });
    if (queryRes.stdout.includes('PT_MIRROR_GIT=0')) {
      throw makePackerError(
        'Remote host does not have `git` available in PATH (required for remote_mirror mode).',
        400,
        'claude_ssh_mirror_remote_git_missing',
      );
    }
    if (!queryRes.ok && !queryRes.stdout.includes('PT_MIRROR_WORK_DIR=')) {
      const safeErr = redactPotentialSecrets(
        queryRes.stderr || queryRes.error || 'SSH mirror query failed.',
      ).slice(0, 320);
      throw makePackerError(
        `SSH remote_mirror preflight query failed: ${safeErr}`,
        502,
        'claude_ssh_mirror_sync_failed',
      );
    }
    const queryParsed = parseMirrorQueryStdout(queryRes.stdout, safeName);

    let bundleInfo = null;
    let syncMode = 'noop';
    if (queryParsed.hasSnap && queryParsed.snapMatch) {
      syncMode = 'noop';
    } else if (queryParsed.hasSnap) {
      syncMode = 'bare_cached';
    } else {
      bundleInfo = await createMirrorBundleBuffer({
        ctx,
        tempSnap,
        remoteKnownRefs: queryParsed.knownRefs,
        maxBundleBytes,
        forceFull: false,
        execFileFn,
      });
      syncMode = bundleInfo.incremental ? 'incremental' : 'full';
    }

    const executeApply = async (curBundleInfo) => {
      const applyCmd = buildMirrorApplyRemoteCommand({
        mirrorRoot: cleanMirrorRoot,
        repoHash: ctx.repoHash,
        safeName,
        snapshotOid: tempSnap.snapshotOid,
        hasBundle: Boolean(curBundleInfo),
        skipCheckout: syncMode === 'noop',
        snapshotTtlHours,
        maxSnapshots,
        skipSafeNames,
      });
      const applyArgs = buildSshTransportArgs({
        host: validHost,
        port: validPort,
        connectTimeoutSec,
        remoteCommand: applyCmd,
      });
      return runSshBinaryWithStdin({
        binaryPath: sshExe.binaryPath,
        args: applyArgs,
        env: childEnv,
        stdinBuffer: curBundleInfo ? curBundleInfo.bundleBuffer : null,
        timeoutMs: applyTimeoutMs,
        execFileFn,
        spawnFn,
      });
    };

    let applyRes = await executeApply(bundleInfo);
    if (
      !applyRes.ok &&
      bundleInfo?.incremental &&
      /prerequisite|lacks|not our ref/i.test(`${applyRes.stderr || ''}\n${applyRes.error || ''}`)
    ) {
      // Fallback once to full bundle if remote bare repo pruned a prerequisite commit concurrently
      bundleInfo = await createMirrorBundleBuffer({
        ctx,
        tempSnap,
        remoteKnownRefs: [],
        maxBundleBytes,
        forceFull: true,
        execFileFn,
      });
      syncMode = 'full';
      applyRes = await executeApply(bundleInfo);
    }

    if (!applyRes.ok || !applyRes.stdout.includes('PT_MIRROR_APPLIED=1')) {
      const safeErr = redactPotentialSecrets(
        applyRes.stderr || applyRes.error || 'SSH mirror apply failed.',
      ).slice(0, 320);
      throw makePackerError(
        `SSH remote_mirror sync failed: ${safeErr}`,
        502,
        'claude_ssh_mirror_sync_failed',
      );
    }

    const applyParsed = parseMirrorApplyStdout(applyRes.stdout, safeName);
    const finalRemoteWorkDir = applyParsed.resolvedWorkDir || queryParsed.resolvedWorkDir;
    if (!finalRemoteWorkDir || !finalRemoteWorkDir.startsWith('/')) {
      throw makePackerError(
        'Remote host did not return a valid absolute POSIX remoteWorkDir for remote_mirror.',
        502,
        'claude_ssh_mirror_sync_failed',
      );
    }
    const resolvedMirrorRoot =
      queryParsed.resolvedMirrorRoot || posixPath.dirname(posixPath.dirname(finalRemoteWorkDir));

    return {
      ok: true,
      remoteWorkDir: finalRemoteWorkDir,
      mirrorRoot: resolvedMirrorRoot,
      mirrorBaseDir: `${resolvedMirrorRoot}/${ctx.repoHash}.git`,
      mirrorSnapshotDir: finalRemoteWorkDir,
      repoHash: ctx.repoHash,
      mainRepoRoot: ctx.mainRepoRoot,
      targetDir: ctx.effectiveDir,
      headCommit: ctx.headOid,
      snapshotOid: tempSnap.snapshotOid,
      syncMode,
      bundleBytes: bundleInfo ? bundleInfo.bundleBytes : 0,
      basisCount: bundleInfo ? bundleInfo.basisCount : 0,
      includedFiles: dirty.includedFiles,
      deletedFiles: dirty.deletedFiles,
      excludedFiles: dirty.excludedFiles,
    };
  };

  try {
    if (typeof withBareSyncLock === 'function') {
      return await withBareSyncLock(
        {
          hostKey,
          repoHash: ctx.repoHash,
          lockKey: bareLockKey,
          threadId,
        },
        () => runWithInProcessMirrorQueue(bareLockKey, runBareSyncCriticalSection),
      );
    }
    return await runWithInProcessMirrorQueue(bareLockKey, runBareSyncCriticalSection);
  } finally {
    tempSnap.cleanup();
  }
}

/**
 * Best-effort cleanup of a single thread's remote snapshot directory on thread archive.
 * Strictly validates snapshot path boundaries so bare mirror caches or sibling snapshots can never be harmed.
 */
export async function cleanupRemoteMirrorSnapshot({
  host,
  port = null,
  sshBinaryPath = '',
  mirrorRoot = '',
  repoHash = '',
  threadId = '',
  snapshotDir = '',
  connectTimeoutSec = 5,
  timeoutMs = 4000,
  platform = process.platform,
  env = process.env,
  execFileFn = execFile,
  execFileSyncFn = undefined,
  skipSystemPathLookup = false,
  resolveSshExecutableFn = resolveSshExecutable,
} = {}) {
  let validHost;
  let validPort;
  let safeName;
  let effectiveMirrorRoot = '';
  try {
    validHost = validateClaudeSshHost(host, { required: true });
    validPort = validateClaudeSshPort(port);
    safeName = sanitizeRemoteMirrorSnapshotName(threadId);
    const cleanSnap = String(snapshotDir || '').trim();
    if (cleanSnap) {
      validateClaudeSshRemotePath(cleanSnap, {
        required: true,
        allowTrailingSlash: true,
        label: 'snapshotDir',
      });
      const parts = cleanSnap.replace(/\/+$/, '').split('/');
      const snapBaseName = parts[parts.length - 1] || '';
      const parentName = parts[parts.length - 2] || '';
      if (snapBaseName !== safeName || parentName !== 'snapshots') {
        return { ok: false, cleaned: false, status: 'unsafe_snapshot_path' };
      }
      if (!mirrorRoot && parts.length >= 4) {
        effectiveMirrorRoot = parts.slice(0, -2).join('/') || '';
      }
    }
    effectiveMirrorRoot = validateClaudeSshMirrorRoot(
      mirrorRoot || effectiveMirrorRoot || CLAUDE_SSH_DEFAULTS.mirrorRoot,
      { required: true },
    );
  } catch (err) {
    return {
      ok: false,
      cleaned: false,
      status: 'invalid_target',
      error: err?.message || 'Invalid mirror cleanup arguments.',
    };
  }

  const sshExe = resolveSshExecutableFn({
    configuredPath: sshBinaryPath,
    platform,
    env,
    ...(execFileSyncFn ? { execFileSyncFn } : {}),
    skipSystemPathLookup,
  });
  if (!sshExe?.found || !sshExe?.binaryPath) {
    return { ok: false, cleaned: false, status: 'ssh_binary_missing' };
  }

  const remoteCommand = buildMirrorCleanupRemoteCommand({
    mirrorRoot: effectiveMirrorRoot,
    safeName,
    repoHash,
  });
  const boundedConnect = Math.min(Math.max(1, Number(connectTimeoutSec) || 5), 5);
  const boundedTimeout = Math.min(Math.max(1000, Number(timeoutMs) || 4000), 10_000);
  const sshArgs = buildSshTransportArgs({
    host: validHost,
    port: validPort,
    connectTimeoutSec: boundedConnect,
    remoteCommand,
  });
  const childEnv = buildSanitizedSubprocessEnv(env);
  const res = await runExecFile(sshExe.binaryPath, sshArgs, {
    env: childEnv,
    timeoutMs: boundedTimeout,
    execFileFn,
  });

  const m = /PT_MIRROR_CLEAN=(removed|already_absent|missing_root)\b/.exec(res.stdout || '');
  if (m) {
    return {
      ok: true,
      cleaned: m[1] === 'removed',
      status: m[1],
    };
  }
  return {
    ok: false,
    cleaned: false,
    status: 'ssh_error',
    error: redactPotentialSecrets(res.stderr || res.error || 'Remote mirror cleanup failed.').slice(
      0,
      300,
    ),
  };
}
