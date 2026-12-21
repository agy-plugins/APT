import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const RETRYABLE_FS_CODES = Object.freeze(new Set(['EPERM', 'EBUSY', 'EACCES']));
export const LOCK_LINK_FALLBACK_CODES = Object.freeze(
  new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EINVAL', 'EMLINK'])
);

const DEFAULT_REAP_STALE_MS = 10_000;
const DEFAULT_CORRUPT_LOCK_GRACE_MS = 2_000;

function sleepSync(ms) {
  const delay = Math.max(1, Number(ms) || 1);
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, delay);
  } catch {
    const end = Date.now() + delay;
    while (Date.now() < end) {
      // fallback only if SharedArrayBuffer is disabled
    }
  }
}

function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(1, Number(ms) || 1));
  });
}

function makeCodedError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function defaultIsProcessAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isInteger(numeric) || numeric <= 0) return false;
  try {
    process.kill(numeric, 0);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM') return true;
    return false;
  }
}

export function statFingerprint(st) {
  if (!st) return '';
  return `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.mtimeNs}:${st.size}`;
}

function computeRetryDelayMs(baseDelayMs, attempt, maxDelayMs) {
  const linear = baseDelayMs * (attempt + 1);
  if (Number.isFinite(maxDelayMs) && maxDelayMs > 0) {
    return Math.min(maxDelayMs, linear);
  }
  return linear;
}

function resolveAtomicWriteRetryOptions(options = {}, { isAsync = false } = {}) {
  const platform = options.platform || process.platform;
  const isWin = platform === 'win32';
  const defaultMaxRetries = isWin ? (isAsync ? 14 : 10) : 6;
  const defaultRetryDelayMs = isWin ? 25 : 20;
  const defaultMaxDelayMs = isWin ? (isAsync ? 250 : 200) : undefined;

  const maxRetries =
    options.maxRetries !== undefined
      ? Math.max(0, Number(options.maxRetries))
      : defaultMaxRetries;
  const retryDelayMs =
    options.retryDelayMs !== undefined
      ? Math.max(5, Number(options.retryDelayMs))
      : defaultRetryDelayMs;
  const rawMaxDelay =
    options.maxDelayMs !== undefined ? Number(options.maxDelayMs) : defaultMaxDelayMs;
  const maxDelayMs =
    Number.isFinite(rawMaxDelay) && rawMaxDelay > 0
      ? Math.max(retryDelayMs, rawMaxDelay)
      : undefined;
  return { maxRetries, retryDelayMs, maxDelayMs };
}

export function withFsRetrySync(fn, options = {}) {
  const maxRetries = Math.max(0, Number(options.maxRetries ?? 6));
  const baseDelayMs = Math.max(5, Number(options.retryDelayMs ?? 20));
  const maxDelayMs = options.maxDelayMs !== undefined ? Number(options.maxDelayMs) : undefined;
  const retryCodes = options.retryCodes || RETRYABLE_FS_CODES;
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !retryCodes.has(err?.code)) {
        throw err;
      }
      options.onRetry?.(err, attempt);
      sleepSync(computeRetryDelayMs(baseDelayMs, attempt, maxDelayMs));
    }
  }
  throw lastErr;
}

export async function withFsRetry(fn, options = {}) {
  const maxRetries = Math.max(0, Number(options.maxRetries ?? 6));
  const baseDelayMs = Math.max(5, Number(options.retryDelayMs ?? 20));
  const maxDelayMs = options.maxDelayMs !== undefined ? Number(options.maxDelayMs) : undefined;
  const retryCodes = options.retryCodes || RETRYABLE_FS_CODES;
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= maxRetries || !retryCodes.has(err?.code)) {
        throw err;
      }
      options.onRetry?.(err, attempt);
      await sleepAsync(computeRetryDelayMs(baseDelayMs, attempt, maxDelayMs));
    }
  }
  throw lastErr;
}

/**
 * Verify targetPath stays inside baseDir, matches pinned dev:ino if supplied,
 * and contains no symlink or NTFS junction along the base or traversed segments.
 */
export function assertPinnedPath(targetPath, baseDir, options = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw makeCodedError('Invalid pinned targetPath', 'ERR_INVALID_PATH');
  }
  if (typeof baseDir !== 'string' || !baseDir.trim() || baseDir.includes('\0')) {
    throw makeCodedError('Invalid pinned baseDir', 'ERR_INVALID_PATH');
  }

  const fsOps = options.fsOps || fs;
  const allowMissing = Boolean(options.allowMissing);
  const absBase = path.resolve(baseDir);
  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(absBase, targetPath);

  const rel = path.relative(absBase, absTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw makeCodedError(
      `Path escapes pinned base directory: ${absTarget} outside ${absBase}`,
      'ERR_PATH_ESCAPE',
      { basePath: absBase, targetPath: absTarget }
    );
  }

  const checkNotSymlinkOrAlias = (p) => {
    const st = fsOps.lstatSync(p, { bigint: true });
    if (st.isSymbolicLink()) {
      throw makeCodedError(`Symlink/junction rejected at pinned path: ${p}`, 'ERR_SYMLINK_REJECTED', {
        path: p,
      });
    }
    const real = fsOps.realpathSync(p);
    const realSt = fsOps.lstatSync(real, { bigint: true });
    if (realSt.isSymbolicLink() || realSt.dev !== st.dev || realSt.ino !== st.ino) {
      throw makeCodedError(
        `Reparse/alias mismatch rejected at pinned path: ${p}`,
        'ERR_PINNED_ALIAS_MISMATCH',
        { path: p, realPath: real }
      );
    }
    return st;
  };

  const baseStat = checkNotSymlinkOrAlias(absBase);
  if (!baseStat.isDirectory()) {
    throw makeCodedError(`Pinned baseDir is not a directory: ${absBase}`, 'ENOTDIR', {
      path: absBase,
    });
  }
  if (options.expectedBaseStats) {
    const expDev = BigInt(options.expectedBaseStats.dev);
    const expIno = BigInt(options.expectedBaseStats.ino);
    if (baseStat.dev !== expDev || baseStat.ino !== expIno) {
      throw makeCodedError(
        `Pinned baseDir dev:ino changed: ${absBase}`,
        'ERR_PINNED_IDENTITY_MISMATCH',
        { path: absBase }
      );
    }
  }

  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cursor = absBase;
  let lastStat = baseStat;
  let targetExists = true;

  for (let i = 0; i < segments.length; i += 1) {
    cursor = path.join(cursor, segments[i]);
    let st;
    try {
      st = checkNotSymlinkOrAlias(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT' && allowMissing) {
        targetExists = false;
        lastStat = null;
        break;
      }
      throw err;
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw makeCodedError(`Intermediate pinned segment is not a directory: ${cursor}`, 'ENOTDIR', {
        path: cursor,
      });
    }
    lastStat = st;
  }

  if (targetExists && lastStat && options.expectedTargetStats) {
    const expDev = BigInt(options.expectedTargetStats.dev);
    const expIno = BigInt(options.expectedTargetStats.ino);
    if (lastStat.dev !== expDev || lastStat.ino !== expIno) {
      throw makeCodedError(
        `Pinned target dev:ino changed: ${absTarget}`,
        'ERR_PINNED_IDENTITY_MISMATCH',
        { path: absTarget }
      );
    }
  }
  if (targetExists && lastStat) {
    if (options.requireDirectory && !lastStat.isDirectory()) {
      throw makeCodedError(`Expected directory at ${absTarget}`, 'ENOTDIR', { path: absTarget });
    }
    if (options.requireFile && !lastStat.isFile()) {
      throw makeCodedError(`Expected regular file at ${absTarget}`, 'ERR_NOT_REGULAR_FILE', {
        path: absTarget,
      });
    }
  }

  return {
    basePath: absBase,
    targetPath: absTarget,
    relativePath: rel,
    exists: targetExists,
    baseStats: baseStat,
    targetStats: lastStat,
    baseDevIno: `${baseStat.dev}:${baseStat.ino}`,
    targetDevIno: lastStat ? `${lastStat.dev}:${lastStat.ino}` : null,
  };
}

function rejectSymlinkIfPresent(fsOps, filePath) {
  try {
    const st = fsOps.lstatSync(filePath, { bigint: true });
    if (st.isSymbolicLink()) {
      throw makeCodedError(`Refusing symlink at ${filePath}`, 'ERR_SYMLINK_REJECTED', {
        path: filePath,
      });
    }
    return st;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function atomicWriteFileSync(targetPath, data, options = {}) {
  const fsOps = options.fsOps || fs;
  const encoding = options.encoding ?? 'utf8';
  const mode = options.mode ?? 0o600;
  const { maxRetries, retryDelayMs, maxDelayMs } = resolveAtomicWriteRetryOptions(options, {
    isAsync: false,
  });
  const ensureDir = options.ensureDir !== false;
  const absTarget = path.resolve(targetPath);
  const parentDir = path.dirname(absTarget);

  if (options.baseDir) {
    assertPinnedPath(absTarget, options.baseDir, { allowMissing: true, fsOps });
  } else {
    rejectSymlinkIfPresent(fsOps, absTarget);
  }

  if (ensureDir) {
    fsOps.mkdirSync(parentDir, { recursive: true });
  }

  const baseName = path.basename(absTarget);
  const tempPath = path.join(parentDir, `.${baseName}.tmp-${process.pid}-${crypto.randomUUID()}`);
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), encoding);

  let fd = null;
  try {
    fd = fsOps.openSync(tempPath, 'wx', mode);
    let offset = 0;
    while (offset < buffer.length) {
      offset += fsOps.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    if (options.fsync !== false) {
      try {
        fsOps.fsyncSync(fd);
      } catch {
        // some virtual filesystems do not support fsync
      }
    }
    fsOps.closeSync(fd);
    fd = null;
    if (process.platform !== 'win32') {
      try {
        fsOps.chmodSync(tempPath, mode);
      } catch {
        // ignore unsupported chmod
      }
    }
    rejectSymlinkIfPresent(fsOps, absTarget);
    withFsRetrySync(
      () => fsOps.renameSync(tempPath, absTarget),
      {
        maxRetries,
        retryDelayMs,
        maxDelayMs,
        onRetry: () => {
          if (process.platform === 'win32') {
            try {
              const st = fsOps.lstatSync(absTarget);
              if (!st.isSymbolicLink() && (st.mode & 0o200) === 0) {
                fsOps.chmodSync(absTarget, 0o666);
              }
            } catch {
              // ignore target chmod failures before retry
            }
          }
        },
      }
    );
  } finally {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fsOps.unlinkSync(tempPath);
    } catch {
      // already renamed or absent
    }
  }
}

export async function atomicWriteFile(targetPath, data, options = {}) {
  const fsOps = options.fsOps || fs;
  const encoding = options.encoding ?? 'utf8';
  const mode = options.mode ?? 0o600;
  const { maxRetries, retryDelayMs, maxDelayMs } = resolveAtomicWriteRetryOptions(options, {
    isAsync: true,
  });
  const ensureDir = options.ensureDir !== false;
  const absTarget = path.resolve(targetPath);
  const parentDir = path.dirname(absTarget);

  if (options.baseDir) {
    assertPinnedPath(absTarget, options.baseDir, { allowMissing: true, fsOps });
  } else {
    rejectSymlinkIfPresent(fsOps, absTarget);
  }

  if (ensureDir) {
    fsOps.mkdirSync(parentDir, { recursive: true });
  }

  const baseName = path.basename(absTarget);
  const tempPath = path.join(parentDir, `.${baseName}.tmp-${process.pid}-${crypto.randomUUID()}`);
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), encoding);

  let fd = null;
  try {
    fd = fsOps.openSync(tempPath, 'wx', mode);
    let offset = 0;
    while (offset < buffer.length) {
      offset += fsOps.writeSync(fd, buffer, offset, buffer.length - offset);
    }
    if (options.fsync !== false) {
      try {
        fsOps.fsyncSync(fd);
      } catch {
        // ignore virtual fsync errors
      }
    }
    fsOps.closeSync(fd);
    fd = null;
    if (process.platform !== 'win32') {
      try {
        fsOps.chmodSync(tempPath, mode);
      } catch {
        // ignore unsupported chmod
      }
    }
    rejectSymlinkIfPresent(fsOps, absTarget);
    await withFsRetry(
      () => fsOps.renameSync(tempPath, absTarget),
      {
        maxRetries,
        retryDelayMs,
        maxDelayMs,
        onRetry: () => {
          if (process.platform === 'win32') {
            try {
              const st = fsOps.lstatSync(absTarget);
              if (!st.isSymbolicLink() && (st.mode & 0o200) === 0) {
                fsOps.chmodSync(absTarget, 0o666);
              }
            } catch {
              // ignore target chmod failures before retry
            }
          }
        },
      }
    );
  } finally {
    if (fd !== null) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
    try {
      fsOps.unlinkSync(tempPath);
    } catch {
      // ignore missing temp
    }
  }
}

export function atomicWriteJsonSync(targetPath, value, options = {}) {
  const indent = options.indent ?? 2;
  const trailingNewline = options.trailingNewline !== false ? '\n' : '';
  const text = JSON.stringify(value, null, indent) + trailingNewline;
  return atomicWriteFileSync(targetPath, text, options);
}

export async function atomicWriteJson(targetPath, value, options = {}) {
  const indent = options.indent ?? 2;
  const trailingNewline = options.trailingNewline !== false ? '\n' : '';
  const text = JSON.stringify(value, null, indent) + trailingNewline;
  return atomicWriteFile(targetPath, text, options);
}

export function readRegularJsonSync(targetPath, options = {}) {
  const fsOps = options.fsOps || fs;
  const st = fsOps.lstatSync(targetPath, { bigint: true });
  if (st.isSymbolicLink()) {
    throw makeCodedError(`Symlink rejected when reading JSON: ${targetPath}`, 'ERR_SYMLINK_REJECTED', {
      path: targetPath,
    });
  }
  if (!st.isFile()) {
    throw makeCodedError(`Expected regular file: ${targetPath}`, 'ERR_NOT_REGULAR_FILE', {
      path: targetPath,
    });
  }
  if (Number.isFinite(options.maxBytes) && Number(st.size) > options.maxBytes) {
    throw makeCodedError(`JSON file exceeds maxBytes: ${targetPath}`, 'ERR_FILE_TOO_LARGE', {
      path: targetPath,
    });
  }
  const raw = fsOps.readFileSync(targetPath, 'utf8');
  return {
    data: JSON.parse(raw),
    stats: st,
    fingerprint: statFingerprint(st),
  };
}

function tryInspectLockSnapshot(fsOps, lockPath) {
  let st;
  try {
    st = fsOps.lstatSync(lockPath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlink lock file: ${lockPath}`, 'ERR_SYMLINK_REJECTED', {
      path: lockPath,
    });
  }
  if (!st.isFile()) {
    throw makeCodedError(`Lock path is not a regular file: ${lockPath}`, 'ERR_NOT_REGULAR_FILE', {
      path: lockPath,
    });
  }
  let parsed = null;
  let parseError = null;
  try {
    const raw = fsOps.readFileSync(lockPath, 'utf8');
    parsed = raw.trim() ? JSON.parse(raw) : null;
  } catch (err) {
    parseError = err;
  }
  return {
    stats: st,
    fingerprint: statFingerprint(st),
    payload: parsed,
    parseError,
  };
}

function isLockSnapshotReclaimable(snapshot, { isProcessAlive, now, staleMs, corruptGraceMs }) {
  if (!snapshot) return false;
  const nowMs = now();
  const payload = snapshot.payload;
  const mtimeMs = Number(snapshot.stats.mtimeMs || 0);

  if (!payload || typeof payload !== 'object') {
    const ageMs = nowMs - mtimeMs;
    return ageMs >= corruptGraceMs;
  }

  const holderPid = Number(payload.pid);
  if (Number.isInteger(holderPid) && holderPid > 0) {
    if (!isProcessAlive(holderPid)) {
      return true;
    }
  } else {
    const ageMs = nowMs - mtimeMs;
    if (ageMs >= corruptGraceMs) return true;
  }

  const updatedAtMs = Number(payload.updatedAtMs ?? payload.createdAtMs ?? mtimeMs);
  if (staleMs > 0 && Number.isFinite(updatedAtMs) && nowMs - updatedAtMs >= staleMs) {
    return true;
  }
  return false;
}

function tryAcquireReapGuard(fsOps, reapPath, { isProcessAlive, now, reapStaleMs }) {
  const payloadText =
    JSON.stringify({
      pid: process.pid,
      nonce: crypto.randomUUID(),
      createdAtMs: now(),
    }) + '\n';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fsOps.openSync(reapPath, 'wx', 0o600);
      try {
        fsOps.writeSync(fd, payloadText, 0, 'utf8');
      } finally {
        fsOps.closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      const reapSnap = tryInspectLockSnapshot(fsOps, reapPath);
      if (!reapSnap) continue;
      const reapReclaimable = isLockSnapshotReclaimable(reapSnap, {
        isProcessAlive,
        now,
        staleMs: reapStaleMs,
        corruptGraceMs: DEFAULT_CORRUPT_LOCK_GRACE_MS,
      });
      if (!reapReclaimable || attempt > 0) return false;
      try {
        const current = fsOps.lstatSync(reapPath, { bigint: true });
        if (statFingerprint(current) === reapSnap.fingerprint) {
          fsOps.unlinkSync(reapPath);
        }
      } catch {
        return false;
      }
    }
  }
  return false;
}

function writePayloadViaWx(fsOps, targetPath, payloadText, mode = 0o600) {
  const fd = fsOps.openSync(targetPath, 'wx', mode);
  try {
    fsOps.writeSync(fd, payloadText, 0, 'utf8');
  } finally {
    fsOps.closeSync(fd);
  }
}

/**
 * Acquire an exclusive operation lock via linkSync atomic publish, falling back
 * to wx exclusive creation when hard links are unsupported, and safely
 * reclaiming dead/stale locks behind a .reap guard with stat fingerprint check.
 */
export async function acquireOperationLock(lockPath, metadata = {}, options = {}) {
  const fsOps = options.fsOps || fs;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const isProcessAlive =
    typeof options.isProcessAlive === 'function' ? options.isProcessAlive : defaultIsProcessAlive;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 10 * 60 * 1000;
  const reapStaleMs = Number.isFinite(options.reapStaleMs) ? options.reapStaleMs : DEFAULT_REAP_STALE_MS;
  const corruptGraceMs = Number.isFinite(options.corruptGraceMs)
    ? options.corruptGraceMs
    : DEFAULT_CORRUPT_LOCK_GRACE_MS;
  const maxWaitMs = Math.max(0, Number(options.maxWaitMs ?? 0));
  const pollIntervalMs = Math.max(10, Number(options.pollIntervalMs ?? 50));
  const forceWxFallback = Boolean(options.forceWxFallback);

  const absLockPath = path.resolve(lockPath);
  const parentDir = path.dirname(absLockPath);
  fsOps.mkdirSync(parentDir, { recursive: true });
  rejectSymlinkIfPresent(fsOps, absLockPath);

  const token = String(metadata.token || crypto.randomUUID());
  const lockNonce = String(metadata.lockNonce || crypto.randomUUID());
  const createdAtMs = Number.isFinite(metadata.createdAtMs) ? metadata.createdAtMs : now();
  const payload = {
    ...metadata,
    token,
    lockNonce,
    pid: Number.isInteger(metadata.pid) ? metadata.pid : process.pid,
    createdAtMs,
    updatedAtMs: createdAtMs,
  };
  const payloadText = JSON.stringify(payload, null, 2) + '\n';
  const reapPath = `${absLockPath}.reap`;

  const tryPublishOnce = () => {
    if (!forceWxFallback) {
      const stagePath = `${absLockPath}.stage-${process.pid}-${crypto.randomUUID()}`;
      // Hold stage fd open through linkSync + stage unlink so Windows Defender does
      // not queue IRP_MJ_CLEANUP on the ephemeral stage name and pin the shared MFT
      // record against subsequent atomic renameSync(temp, lockPath) (~18s EPERM).
      const fd = fsOps.openSync(stagePath, 'wx', 0o600);
      let fdClosed = false;
      const closeStageFd = () => {
        if (fdClosed) return;
        fdClosed = true;
        fsOps.closeSync(fd);
      };
      try {
        fsOps.writeSync(fd, payloadText, 0, 'utf8');
        fsOps.linkSync(stagePath, absLockPath);
        let stageUnlinked = false;
        try {
          fsOps.unlinkSync(stagePath);
          stageUnlinked = true;
        } catch {
          // Retry cleanup after closing fd if filesystem disallows unlinking open files.
        }
        closeStageFd();
        if (!stageUnlinked) {
          try {
            fsOps.unlinkSync(stagePath);
          } catch {
            // ignore cleanup failure on stage path
          }
        }
        return { published: true, method: 'link' };
      } catch (err) {
        try {
          closeStageFd();
        } catch {
          // ignore close failure during unwind
        }
        try {
          fsOps.unlinkSync(stagePath);
        } catch {
          // ignore cleanup failure on stage path
        }
        if (err?.code === 'EEXIST') {
          return { published: false, method: 'link' };
        }
        if (!LOCK_LINK_FALLBACK_CODES.has(err?.code)) {
          throw err;
        }
      }
    }

    try {
      writePayloadViaWx(fsOps, absLockPath, payloadText, 0o600);
      return { published: true, method: 'wx' };
    } catch (err) {
      if (err?.code === 'EEXIST') {
        return { published: false, method: 'wx' };
      }
      throw err;
    }
  };

  const deadline = now() + maxWaitMs;
  let lastSnapshot = null;

  for (let attempt = 0; attempt < 200; attempt += 1) {
    const publishResult = tryPublishOnce();
    if (publishResult.published) {
      const st = fsOps.lstatSync(absLockPath, { bigint: true });
      let currentPayload = { ...payload };
      let released = false;

      const verify = () => {
        const snap = tryInspectLockSnapshot(fsOps, absLockPath);
        if (!snap?.payload || snap.payload.token !== token) {
          return false;
        }
        return snap;
      };

      const targetPlatform = options.platform || process.platform;
      const defaultLockUpdateRetry =
        targetPlatform === 'win32'
          ? { maxRetries: 20, retryDelayMs: 25, maxDelayMs: 250 }
          : { maxRetries: 8, retryDelayMs: 20, maxDelayMs: 120 };

      const update = async (patch = {}, updateOptions = {}) => {
        if (released) {
          throw makeCodedError('Cannot update released lock', 'ERR_LOCK_RELEASED');
        }
        const snap = verify();
        if (!snap) {
          throw makeCodedError('Lock ownership lost before update', 'ERR_LOCK_LOST');
        }
        currentPayload = {
          ...snap.payload,
          ...patch,
          token,
          updatedAtMs: now(),
        };
        await atomicWriteJson(absLockPath, currentPayload, {
          ...defaultLockUpdateRetry,
          ...(options.lockUpdateRetry && typeof options.lockUpdateRetry === 'object'
            ? options.lockUpdateRetry
            : {}),
          ...(options.platform ? { platform: options.platform } : {}),
          fsOps,
          ...(updateOptions && typeof updateOptions === 'object' ? updateOptions : {}),
          ensureDir: false,
        });
        return { ...currentPayload };
      };

      const release = () => {
        if (released) return false;
        released = true;
        try {
          const snap = tryInspectLockSnapshot(fsOps, absLockPath);
          if (!snap) return false;
          if (snap.payload?.token && snap.payload.token !== token) {
            return false;
          }
          withFsRetrySync(() => fsOps.unlinkSync(absLockPath), {
            maxRetries: targetPlatform === 'win32' ? 8 : 4,
            retryDelayMs: 15,
          });
          return true;
        } catch (err) {
          if (err?.code === 'ENOENT') return false;
          return false;
        }
      };

      return {
        acquired: true,
        method: publishResult.method,
        lockPath: absLockPath,
        token,
        lockNonce,
        fingerprint: statFingerprint(st),
        payload: { ...currentPayload },
        verify,
        update,
        release,
      };
    }

    lastSnapshot = tryInspectLockSnapshot(fsOps, absLockPath);
    if (!lastSnapshot) {
      // Holder released cleanly between our link/wx EEXIST and lstat
      continue;
    }

    const canReclaim = isLockSnapshotReclaimable(lastSnapshot, {
      isProcessAlive,
      now,
      staleMs,
      corruptGraceMs,
    });

    if (canReclaim && tryAcquireReapGuard(fsOps, reapPath, { isProcessAlive, now, reapStaleMs })) {
      let reclaimed = false;
      try {
        const recheck = tryInspectLockSnapshot(fsOps, absLockPath);
        if (
          recheck &&
          recheck.fingerprint === lastSnapshot.fingerprint &&
          isLockSnapshotReclaimable(recheck, { isProcessAlive, now, staleMs, corruptGraceMs })
        ) {
          try {
            withFsRetrySync(() => fsOps.unlinkSync(absLockPath), { maxRetries: 3, retryDelayMs: 15 });
            reclaimed = true;
          } catch (err) {
            if (err?.code === 'ENOENT') reclaimed = true;
          }
        }
      } finally {
        try {
          fsOps.unlinkSync(reapPath);
        } catch {
          // ignore cleanup failure
        }
      }
      if (reclaimed) {
        continue;
      }
    }

    if (now() >= deadline) {
      break;
    }
    await sleepAsync(Math.min(pollIntervalMs, Math.max(5, deadline - now())));
  }

  return {
    acquired: false,
    reason: 'lock_held',
    lockPath: absLockPath,
    holder: lastSnapshot?.payload || null,
    fingerprint: lastSnapshot?.fingerprint || null,
  };
}

export function inspectOperationLockSync(lockPath, options = {}) {
  const fsOps = options.fsOps || fs;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const isProcessAlive =
    typeof options.isProcessAlive === 'function' ? options.isProcessAlive : defaultIsProcessAlive;
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 10 * 60 * 1000;
  const corruptGraceMs = Number.isFinite(options.corruptGraceMs)
    ? options.corruptGraceMs
    : DEFAULT_CORRUPT_LOCK_GRACE_MS;

  const absLockPath = path.resolve(lockPath);
  const snap = tryInspectLockSnapshot(fsOps, absLockPath);
  if (!snap) {
    return { exists: false, busy: false, stale: false, payload: null, lockPath: absLockPath };
  }
  const reclaimable = isLockSnapshotReclaimable(snap, {
    isProcessAlive,
    now,
    staleMs,
    corruptGraceMs,
  });
  return {
    exists: true,
    busy: !reclaimable,
    stale: reclaimable,
    payload: snap.payload,
    fingerprint: snap.fingerprint,
    lockPath: absLockPath,
  };
}

/**
 * Recursively remove a directory tree or single file using explicit lstatSync /
 * readdirSync / unlinkSync / rmdirSync calls (avoiding fs.rmSync/fs.cpSync)
 * and strictly refusing symlinks or junctions.
 */
export function removeTreeEntries(targetPath, options = {}) {
  const fsOps = options.fsOps || fs;
  const preserveRoot = Boolean(options.preserveRoot);
  const ignoreMissing = options.ignoreMissing !== false;
  const keepNames = options.keepNames instanceof Set ? options.keepNames : null;
  const absTarget = path.resolve(targetPath);

  if (options.baseDir) {
    const pinned = assertPinnedPath(absTarget, options.baseDir, { allowMissing: true, fsOps });
    if (!pinned.exists) return { removedFiles: 0, removedDirs: 0 };
  }

  let rootStat;
  try {
    rootStat = fsOps.lstatSync(absTarget, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT' && ignoreMissing) {
      return { removedFiles: 0, removedDirs: 0 };
    }
    throw err;
  }

  if (rootStat.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlink in removeTreeEntries: ${absTarget}`, 'ERR_SYMLINK_REJECTED', {
      path: absTarget,
    });
  }

  const counts = { removedFiles: 0, removedDirs: 0 };

  const removeRec = (curPath, curStat, isRoot) => {
    if (curStat.isSymbolicLink()) {
      throw makeCodedError(`Refusing symlink in tree removal: ${curPath}`, 'ERR_SYMLINK_REJECTED', {
        path: curPath,
      });
    }
    if (curStat.isDirectory()) {
      const entries = withFsRetrySync(() => fsOps.readdirSync(curPath, { withFileTypes: true }), {
        maxRetries: options.maxRetries ?? 5,
        retryDelayMs: options.retryDelayMs ?? 20,
      });
      for (const entry of entries) {
        if (isRoot && keepNames && keepNames.has(entry.name)) {
          continue;
        }
        const childPath = path.join(curPath, entry.name);
        if (entry.isSymbolicLink?.()) {
          throw makeCodedError(`Refusing symlink entry: ${childPath}`, 'ERR_SYMLINK_REJECTED', {
            path: childPath,
          });
        }
        let childStat;
        try {
          childStat = fsOps.lstatSync(childPath, { bigint: true });
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          throw err;
        }
        removeRec(childPath, childStat, false);
      }
      if (!(isRoot && preserveRoot)) {
        withFsRetrySync(() => fsOps.rmdirSync(curPath), {
          maxRetries: options.maxRetries ?? 6,
          retryDelayMs: options.retryDelayMs ?? 25,
        });
        counts.removedDirs += 1;
      }
      return;
    }

    withFsRetrySync(
      () => {
        try {
          fsOps.unlinkSync(curPath);
        } catch (err) {
          if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
            try {
              fsOps.chmodSync(curPath, 0o666);
            } catch {
              // ignore chmod error before retry
            }
          }
          throw err;
        }
      },
      {
        maxRetries: options.maxRetries ?? 6,
        retryDelayMs: options.retryDelayMs ?? 20,
      }
    );
    counts.removedFiles += 1;
  };

  removeRec(absTarget, rootStat, true);
  return counts;
}

function copySingleFileSafe(fsOps, srcFile, dstFile, srcMode, options = {}) {
  rejectSymlinkIfPresent(fsOps, dstFile);
  withFsRetrySync(
    () => {
      try {
        fsOps.copyFileSync(srcFile, dstFile);
      } catch (err) {
        if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
          try {
            fsOps.chmodSync(dstFile, 0o666);
          } catch {
            // ignore chmod failure
          }
        }
        throw err;
      }
    },
    {
      maxRetries: options.maxRetries ?? 6,
      retryDelayMs: options.retryDelayMs ?? 25,
    }
  );
  if (process.platform !== 'win32') {
    const modeBits = Number(srcMode) & 0o777;
    if (modeBits) {
      try {
        fsOps.chmodSync(dstFile, modeBits);
      } catch {
        // ignore unsupported chmod
      }
    }
  }
}

/**
 * Recursively copy a directory tree using explicit lstatSync / readdirSync /
 * mkdirSync / copyFileSync (handling non-ASCII paths safely on Windows and
 * strictly rejecting symlinks on both source and destination).
 */
export function copyTree(srcDir, dstDir, options = {}) {
  const fsOps = options.fsOps || fs;
  const absSrc = path.resolve(srcDir);
  const absDst = path.resolve(dstDir);
  const filter = typeof options.filter === 'function' ? options.filter : null;

  if (options.srcBaseDir) {
    assertPinnedPath(absSrc, options.srcBaseDir, { requireDirectory: true, fsOps });
  }
  const srcStat = fsOps.lstatSync(absSrc, { bigint: true });
  if (srcStat.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlink source directory: ${absSrc}`, 'ERR_SYMLINK_REJECTED', {
      path: absSrc,
    });
  }
  if (!srcStat.isDirectory()) {
    throw makeCodedError(`Source is not a directory: ${absSrc}`, 'ENOTDIR', { path: absSrc });
  }

  if (options.cleanTarget) {
    removeTreeEntries(absDst, { fsOps, preserveRoot: false });
  } else {
    const existingDst = rejectSymlinkIfPresent(fsOps, absDst);
    if (existingDst && !existingDst.isDirectory()) {
      throw makeCodedError(`Destination exists and is not a directory: ${absDst}`, 'ENOTDIR', {
        path: absDst,
      });
    }
  }

  fsOps.mkdirSync(absDst, { recursive: true });
  const counts = { copiedFiles: 0, createdDirs: 1 };

  const copyRec = (curSrc, curDst, relPrefix) => {
    const entries = withFsRetrySync(() => fsOps.readdirSync(curSrc, { withFileTypes: true }), {
      maxRetries: options.maxRetries ?? 5,
      retryDelayMs: options.retryDelayMs ?? 20,
    });
    for (const entry of entries) {
      const childSrc = path.join(curSrc, entry.name);
      const childDst = path.join(curDst, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

      if (entry.isSymbolicLink?.()) {
        throw makeCodedError(`Refusing symlink entry in copyTree: ${childSrc}`, 'ERR_SYMLINK_REJECTED', {
          path: childSrc,
        });
      }
      const st = fsOps.lstatSync(childSrc, { bigint: true });
      if (st.isSymbolicLink()) {
        throw makeCodedError(`Refusing symlink in copyTree: ${childSrc}`, 'ERR_SYMLINK_REJECTED', {
          path: childSrc,
        });
      }
      if (filter && !filter(relPath, entry, st)) {
        continue;
      }

      if (st.isDirectory()) {
        const dstSt = rejectSymlinkIfPresent(fsOps, childDst);
        if (dstSt && !dstSt.isDirectory()) {
          throw makeCodedError(`Destination collision (expected dir): ${childDst}`, 'EEXIST', {
            path: childDst,
          });
        }
        if (!dstSt) {
          fsOps.mkdirSync(childDst, { recursive: true });
          counts.createdDirs += 1;
        }
        copyRec(childSrc, childDst, relPath);
      } else if (st.isFile()) {
        copySingleFileSafe(fsOps, childSrc, childDst, st.mode, options);
        counts.copiedFiles += 1;
      } else {
        throw makeCodedError(`Unsupported file type in copyTree: ${childSrc}`, 'ERR_UNSUPPORTED_FILE', {
          path: childSrc,
        });
      }
    }
  };

  copyRec(absSrc, absDst, '');
  return counts;
}

/**
 * In-place synchronize dstDir to match srcDir (copying/replacing files & dirs
 * and pruning orphans) without renaming or recreating dstDir itself.
 */
export function synchronizeTree(srcDir, dstDir, options = {}) {
  const fsOps = options.fsOps || fs;
  const absSrc = path.resolve(srcDir);
  const absDst = path.resolve(dstDir);
  const ignoreTopLevel = options.ignoreTopLevel instanceof Set ? options.ignoreTopLevel : null;

  if (options.srcBaseDir) {
    assertPinnedPath(absSrc, options.srcBaseDir, { requireDirectory: true, fsOps });
  }
  const srcRootStat = fsOps.lstatSync(absSrc, { bigint: true });
  if (srcRootStat.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlink source directory: ${absSrc}`, 'ERR_SYMLINK_REJECTED', {
      path: absSrc,
    });
  }
  if (!srcRootStat.isDirectory()) {
    throw makeCodedError(`Source is not a directory: ${absSrc}`, 'ENOTDIR', { path: absSrc });
  }

  const dstRootExisting = rejectSymlinkIfPresent(fsOps, absDst);
  if (dstRootExisting && !dstRootExisting.isDirectory()) {
    withFsRetrySync(() => fsOps.unlinkSync(absDst), {
      maxRetries: options.maxRetries ?? 6,
      retryDelayMs: options.retryDelayMs ?? 20,
    });
  }
  fsOps.mkdirSync(absDst, { recursive: true });
  if (options.dstBaseDir) {
    assertPinnedPath(absDst, options.dstBaseDir, { requireDirectory: true, fsOps });
  }

  const stats = { copiedFiles: 0, createdDirs: 0, removedFiles: 0, removedDirs: 0 };

  const syncRec = (curSrc, curDst, isRoot) => {
    const srcEntries = withFsRetrySync(() => fsOps.readdirSync(curSrc, { withFileTypes: true }), {
      maxRetries: options.maxRetries ?? 5,
      retryDelayMs: options.retryDelayMs ?? 20,
    });
    const srcNameSet = new Set();

    for (const entry of srcEntries) {
      if (isRoot && ignoreTopLevel && ignoreTopLevel.has(entry.name)) {
        continue;
      }
      srcNameSet.add(entry.name);
      const childSrc = path.join(curSrc, entry.name);
      const childDst = path.join(curDst, entry.name);

      if (entry.isSymbolicLink?.()) {
        throw makeCodedError(`Refusing symlink source entry: ${childSrc}`, 'ERR_SYMLINK_REJECTED', {
          path: childSrc,
        });
      }
      const sStat = fsOps.lstatSync(childSrc, { bigint: true });
      if (sStat.isSymbolicLink()) {
        throw makeCodedError(`Refusing symlink source entry: ${childSrc}`, 'ERR_SYMLINK_REJECTED', {
          path: childSrc,
        });
      }

      const dStat = rejectSymlinkIfPresent(fsOps, childDst);

      if (sStat.isDirectory()) {
        if (dStat && !dStat.isDirectory()) {
          withFsRetrySync(() => fsOps.unlinkSync(childDst), {
            maxRetries: options.maxRetries ?? 6,
            retryDelayMs: options.retryDelayMs ?? 20,
          });
          stats.removedFiles += 1;
          fsOps.mkdirSync(childDst, { recursive: true });
          stats.createdDirs += 1;
        } else if (!dStat) {
          fsOps.mkdirSync(childDst, { recursive: true });
          stats.createdDirs += 1;
        }
        syncRec(childSrc, childDst, false);
      } else if (sStat.isFile()) {
        if (dStat && dStat.isDirectory()) {
          const rmCounts = removeTreeEntries(childDst, { fsOps, preserveRoot: false });
          stats.removedFiles += rmCounts.removedFiles;
          stats.removedDirs += rmCounts.removedDirs;
        }
        copySingleFileSafe(fsOps, childSrc, childDst, sStat.mode, options);
        stats.copiedFiles += 1;
      } else {
        throw makeCodedError(`Unsupported entry in synchronizeTree: ${childSrc}`, 'ERR_UNSUPPORTED_FILE', {
          path: childSrc,
        });
      }
    }

    const dstEntries = withFsRetrySync(() => fsOps.readdirSync(curDst, { withFileTypes: true }), {
      maxRetries: options.maxRetries ?? 5,
      retryDelayMs: options.retryDelayMs ?? 20,
    });
    for (const entry of dstEntries) {
      if (isRoot && ignoreTopLevel && ignoreTopLevel.has(entry.name)) {
        continue;
      }
      if (srcNameSet.has(entry.name)) continue;
      const orphanPath = path.join(curDst, entry.name);
      if (entry.isSymbolicLink?.()) {
        throw makeCodedError(`Refusing symlink orphan entry: ${orphanPath}`, 'ERR_SYMLINK_REJECTED', {
          path: orphanPath,
        });
      }
      const rmCounts = removeTreeEntries(orphanPath, { fsOps, preserveRoot: false });
      stats.removedFiles += rmCounts.removedFiles;
      stats.removedDirs += rmCounts.removedDirs;
    }
  };

  syncRec(absSrc, absDst, true);
  return stats;
}

export async function renameWithRetry(oldPath, newPath, options = {}) {
  const fsOps = options.fsOps || fs;
  return withFsRetry(() => fsOps.renameSync(oldPath, newPath), {
    maxRetries: options.maxRetries ?? 20,
    retryDelayMs: options.retryDelayMs ?? 100,
    onRetry: options.onRetry,
  });
}

export function renameWithRetrySync(oldPath, newPath, options = {}) {
  const fsOps = options.fsOps || fs;
  return withFsRetrySync(() => fsOps.renameSync(oldPath, newPath), {
    maxRetries: options.maxRetries ?? 20,
    retryDelayMs: options.retryDelayMs ?? 100,
    onRetry: options.onRetry,
  });
}
