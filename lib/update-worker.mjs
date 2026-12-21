import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  acquireOperationLock,
  assertPinnedPath,
  atomicWriteFileSync,
  atomicWriteJsonSync,
  copyTree,
  defaultIsProcessAlive,
  readRegularJsonSync,
  removeTreeEntries,
  renameWithRetry,
  statFingerprint,
  synchronizeTree,
} from './atomic-fs.mjs';
import {
  createUpdaterFetcher,
  isAllowedGithubAssetUrl,
  readResponseHeader,
} from './net-proxy.mjs';
import {
  decodeReleaseBundle,
  verifyWrittenBundle,
  writeReleaseBundle,
} from './release-bundle.mjs';
import {
  normalizePluginRootPath,
  stopSidecarRuntimes,
  waitForSidecarHealth,
} from './runtime-control.mjs';

export const WORKER_BOOTSTRAP_FILES = Object.freeze([
  'package.json',
  'plugin.json',
  'lib/atomic-fs.mjs',
  'lib/net-proxy.mjs',
  'lib/release-bundle.mjs',
  'lib/runtime-control.mjs',
  'lib/install-guard.mjs',
  'lib/update-worker.mjs',
  'scripts/update-worker.mjs',
  'scripts/run-update-worker.cmd',
]);

export const MAX_CHECKSUM_DOWNLOAD_BYTES = 4 * 1024;
export const MAX_BUNDLE_DOWNLOAD_BYTES = 16 * 1024 * 1024;
export const BUNDLE_DOWNLOAD_TIMEOUT_MS = 90_000;
export const DEFAULT_WORKER_HANDSHAKE_TIMEOUT_MS = 12_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 25_000;
export const DEFAULT_RESTART_DELAY_MS = 300;
export const MAX_BACKUP_RETENTION = 2;

const MAX_REDIRECT_HOPS = 5;
const UNSAFE_CMD_PATH_RE = /[%\"\r\n\0<>|&^]/;
const MCP_SNAPSHOT_FILE_RE = /^mcp-(\d+)\.json$/;

function sleepAsync(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(1, Number(ms) || 1));
  });
}

function makeWorkerError(message, code = 'UPDATE_WORKER_ERROR', extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

export function isSupportedNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr || '')
    .trim()
    .split('.')
    .map((n) => Number.parseInt(n, 10));
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  return major > 22 || (major === 22 && minor >= 13);
}

export function validateWindowsCmdPathSafe(cmdPath) {
  const raw = String(cmdPath || '').trim();
  if (!raw || UNSAFE_CMD_PATH_RE.test(raw)) return false;
  return path.isAbsolute(raw);
}

export function resolveUpdatePaths(stateDir, jobId = '') {
  const absStateDir = path.resolve(String(stateDir || ''));
  const jobsRoot = path.join(absStateDir, 'update-jobs');
  const stagingRoot = path.join(absStateDir, 'update-staging');
  const backupsRoot = path.join(absStateDir, 'update-backups');
  const runtimeDir = path.join(absStateDir, 'runtime');
  const safeJobId = String(jobId || '').replace(/[^A-Za-z0-9_.-]/g, '');
  const jobDir = safeJobId ? path.join(jobsRoot, safeJobId) : '';
  return {
    stateDir: absStateDir,
    lockPath: path.join(absStateDir, 'update.lock'),
    updateStatePath: path.join(absStateDir, 'update-state.json'),
    recoveryPath: path.join(absStateDir, 'install-recovery.json'),
    runtimeDir,
    pendingReloadPath: path.join(runtimeDir, 'pending-reload.json'),
    jobsRoot,
    stagingRoot,
    backupsRoot,
    jobDir,
    bootstrapDir: jobDir ? path.join(jobDir, 'bootstrap') : '',
    planPath: jobDir ? path.join(jobDir, 'plan.json') : '',
    readyPath: jobDir ? path.join(jobDir, 'worker-ready.json') : '',
    grantPath: jobDir ? path.join(jobDir, 'worker-grant.json') : '',
    logPath: jobDir ? path.join(jobDir, 'update-worker.log') : '',
    stagingDir: safeJobId ? path.join(stagingRoot, safeJobId) : '',
  };
}

function appendLog(logPath, message) {
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const line = `[${new Date().toISOString()}] ${String(message || '').replace(/\r?\n/g, ' ')}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // logging failures must never derail worker flow
  }
}

export function readLastWorkerLogLine(logPath) {
  try {
    if (!logPath || !fs.existsSync(logPath)) return '';
    const st = fs.lstatSync(logPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0) return '';
    const text = fs.readFileSync(logPath, 'utf8');
    const lines = text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    return lines.length > 0 ? lines[lines.length - 1] : '';
  } catch {
    return '';
  }
}

export function materializeWorkerBootstrap(pluginRoot, bootstrapDir) {
  const absPlugin = path.resolve(pluginRoot);
  const absBootstrap = path.resolve(bootstrapDir);
  const pluginRootStat = fs.lstatSync(absPlugin, { bigint: true });
  if (pluginRootStat.isSymbolicLink() || !pluginRootStat.isDirectory()) {
    throw makeWorkerError(`Plugin root must be a regular directory: ${absPlugin}`, 'ERR_PINNED_DIR_INVALID');
  }

  fs.mkdirSync(absBootstrap, { recursive: true });

  for (const relPath of WORKER_BOOTSTRAP_FILES) {
    const dstPath = path.join(absBootstrap, ...relPath.split('/'));
    if (relPath === 'package.json') {
      atomicWriteJsonSync(
        dstPath,
        { name: 'apt-update-worker-bootstrap', private: true, type: 'module' },
        { baseDir: absBootstrap, mode: 0o600 }
      );
      continue;
    }

    const srcPinned = assertPinnedPath(relPath, absPlugin, { requireFile: true });
    const data = fs.readFileSync(srcPinned.targetPath);
    const mode = relPath.endsWith('.sh') ? 0o755 : 0o644;
    atomicWriteFileSync(dstPath, data, { baseDir: absBootstrap, mode });
  }

  return {
    ok: true,
    bootstrapDir: absBootstrap,
    fileCount: WORKER_BOOTSTRAP_FILES.length,
  };
}

function readUpdateStateSafe(updateStatePath) {
  try {
    if (!fs.existsSync(updateStatePath)) return null;
    return readRegularJsonSync(updateStatePath, { maxBytes: 128 * 1024 }).data;
  } catch {
    return null;
  }
}

function writeUpdateState(updateStatePath, baseInfo, patch = {}) {
  const prev = readUpdateStateSafe(updateStatePath) || {};
  const next = {
    ...prev,
    ...baseInfo,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteJsonSync(updateStatePath, next, { mode: 0o600 });
  return next;
}

function readInstallRecoverySafe(recoveryPath) {
  try {
    if (!fs.existsSync(recoveryPath)) return null;
    return readRegularJsonSync(recoveryPath, { maxBytes: 256 * 1024 }).data;
  } catch {
    return null;
  }
}

async function readResponseBytesLimited(res, maxBytes) {
  const limit = Math.max(1, Number(maxBytes) || MAX_BUNDLE_DOWNLOAD_BYTES);
  const clRaw = readResponseHeader(res, 'content-length');
  if (clRaw && /^\d+$/.test(clRaw) && Number(clRaw) > limit) {
    try {
      await res?.body?.cancel?.();
      res?.body?.destroy?.();
    } catch {
      // ignore stream cleanup failure
    }
    throw makeWorkerError(
      `Asset Content-Length (${clRaw}) exceeds ${limit} byte limit`,
      'RESPONSE_TOO_LARGE',
      { noRetry: true }
    );
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        total += buf.length;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw makeWorkerError(`Asset stream exceeded ${limit} byte limit`, 'RESPONSE_TOO_LARGE', {
            noRetry: true,
          });
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks, total);
    } finally {
      reader.releaseLock?.();
    }
  }

  if (res?.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let total = 0;
    for await (const value of res.body) {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      total += buf.length;
      if (total > limit) {
        res.body.destroy?.();
        throw makeWorkerError(`Asset stream exceeded ${limit} byte limit`, 'RESPONSE_TOO_LARGE', {
          noRetry: true,
        });
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  }

  if (typeof res?.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    const buf = Buffer.from(ab);
    if (buf.length > limit) {
      throw makeWorkerError(`Asset buffer exceeded ${limit} byte limit`, 'RESPONSE_TOO_LARGE', {
        noRetry: true,
      });
    }
    return buf;
  }

  if (typeof res?.text === 'function') {
    const buf = Buffer.from(String(await res.text()), 'utf8');
    if (buf.length > limit) {
      throw makeWorkerError(`Asset text exceeded ${limit} byte limit`, 'RESPONSE_TOO_LARGE', {
        noRetry: true,
      });
    }
    return buf;
  }

  return Buffer.alloc(0);
}

/**
 * Download a GitHub release asset via net-proxy (passing per-hop timeoutMs),
 * enforcing HTTPS asset/CDN allowlist on every redirect hop and retrying
 * at most once on non-4xx, non-security errors.
 */
export async function downloadAssetBufferWithRetry(
  initialUrl,
  {
    repoSlug,
    maxBytes = MAX_BUNDLE_DOWNLOAD_BYTES,
    timeoutMs = BUNDLE_DOWNLOAD_TIMEOUT_MS,
    fetchImpl = null,
    logPath = '',
  } = {}
) {
  const fetcher =
    typeof fetchImpl === 'function' ? fetchImpl : createUpdaterFetcher({ totalTimeoutMs: timeoutMs });
  const deadlineMs = Date.now() + Math.max(500, Number(timeoutMs) || BUNDLE_DOWNLOAD_TIMEOUT_MS);

  const attemptDownloadOnce = async () => {
    let curUrl = String(initialUrl || '').trim();
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedGithubAssetUrl(curUrl, repoSlug)) {
        throw makeWorkerError(`Disallowed asset URL: ${curUrl}`, 'disallowed_asset_url', {
          noRetry: true,
        });
      }
      const remainingMs = Math.max(100, deadlineMs - Date.now());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remainingMs);
      timer.unref?.();

      let res;
      try {
        res = await fetcher(curUrl, {
          method: 'GET',
          redirect: 'manual',
          headers: { 'User-Agent': 'APT-Update-Worker' },
          signal: controller.signal,
          timeoutMs: remainingMs,
        });
      } catch (err) {
        clearTimeout(timer);
        if (err?.code === 'disallowed_asset_url' || err?.code === 'disallowed_redirect_url') {
          throw err;
        }
        const wrapped = makeWorkerError(
          err?.name === 'AbortError' ? 'Asset download timed out' : err?.message || String(err),
          err?.name === 'AbortError' ? 'asset_timeout' : err?.code || 'asset_fetch_failed'
        );
        throw wrapped;
      }
      clearTimeout(timer);

      const status = Number(res?.status) || 0;
      if (status >= 300 && status < 400) {
        const loc = readResponseHeader(res, 'location');
        try {
          await res?.body?.cancel?.();
          res?.body?.destroy?.();
        } catch {
          // ignore cleanup failure
        }
        if (!loc) {
          throw makeWorkerError('Missing redirect location header', 'invalid_redirect', {
            noRetry: true,
            status,
          });
        }
        if (hop >= MAX_REDIRECT_HOPS) {
          throw makeWorkerError('Too many asset redirects', 'too_many_redirects', {
            noRetry: true,
            status,
          });
        }
        let nextUrl = '';
        try {
          nextUrl = new URL(loc, curUrl).toString();
        } catch {
          throw makeWorkerError('Invalid asset redirect URL', 'invalid_redirect', {
            noRetry: true,
            status,
          });
        }
        if (!isAllowedGithubAssetUrl(nextUrl, repoSlug)) {
          throw makeWorkerError(`Disallowed redirect target: ${nextUrl}`, 'disallowed_redirect_url', {
            noRetry: true,
            status,
          });
        }
        curUrl = nextUrl;
        continue;
      }

      if (status !== 200 && status !== 206) {
        try {
          await res?.body?.cancel?.();
          res?.body?.destroy?.();
        } catch {
          // ignore cleanup
        }
        const is4xx = status >= 400 && status < 500;
        throw makeWorkerError(`Asset HTTP status ${status}`, 'asset_http_error', {
          status,
          noRetry: is4xx,
        });
      }

      return readResponseBytesLimited(res, maxBytes);
    }

    throw makeWorkerError('Too many asset redirects', 'too_many_redirects', { noRetry: true });
  };

  let lastErr;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await attemptDownloadOnce();
    } catch (err) {
      lastErr = err;
      const isSecurityOr4xx =
        err?.noRetry === true ||
        (Number(err?.status) >= 400 && Number(err?.status) < 500) ||
        err?.code === 'disallowed_asset_url' ||
        err?.code === 'disallowed_redirect_url' ||
        err?.code === 'invalid_redirect' ||
        err?.code === 'too_many_redirects' ||
        err?.code === 'RESPONSE_TOO_LARGE';
      if (isSecurityOr4xx || attempt >= 1 || Date.now() >= deadlineMs - 200) {
        throw err;
      }
      appendLog(logPath, `Transient download failure (${err?.code || err?.message}), retrying once...`);
      await sleepAsync(300);
    }
  }
  throw lastErr;
}

export function parseChecksumFileText(text, expectedFileName = '') {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const match = line.match(/^([a-f0-9]{64})(?:\s+\*?(.+))?$/i);
    if (!match) continue;
    const sha256 = match[1].toLowerCase();
    const fileName = match[2] ? path.posix.basename(match[2].trim().replace(/\\/g, '/')) : '';
    if (expectedFileName && fileName && fileName !== path.posix.basename(expectedFileName)) {
      continue;
    }
    return { sha256, fileName };
  }
  return null;
}

function mutateConfigPluginEntryStrict(configPath, configKey, mutator) {
  if (!configPath || !configKey) {
    throw makeWorkerError('Missing configPath or configKey', 'INVALID_CONFIG_TARGET');
  }
  const absConfig = path.resolve(configPath);
  const configDir = path.dirname(absConfig);
  fs.mkdirSync(configDir, { recursive: true });
  assertPinnedPath(absConfig, configDir, { allowMissing: true });

  let rootObj = {};
  if (fs.existsSync(absConfig)) {
    let parsed;
    try {
      const readRes = readRegularJsonSync(absConfig, { maxBytes: 2 * 1024 * 1024 });
      parsed = readRes.data;
    } catch (err) {
      throw makeWorkerError(
        `Invalid config.json, aborting mutation: ${err?.message || err}`,
        'ERR_INVALID_CONFIG_JSON'
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw makeWorkerError('config.json root must be a JSON object', 'ERR_INVALID_CONFIG_JSON');
    }
    if (
      parsed.plugins !== undefined &&
      (!parsed.plugins || typeof parsed.plugins !== 'object' || Array.isArray(parsed.plugins))
    ) {
      throw makeWorkerError('config.json .plugins field must be an object', 'ERR_INVALID_CONFIG_JSON');
    }
    rootObj = { ...parsed };
  }

  const pluginsMap =
    rootObj.plugins && typeof rootObj.plugins === 'object' ? { ...rootObj.plugins } : {};
  const currentEntry =
    pluginsMap[configKey] !== undefined ? structuredClone(pluginsMap[configKey]) : undefined;
  const nextEntry = mutator(currentEntry);

  if (nextEntry === undefined) {
    delete pluginsMap[configKey];
  } else {
    pluginsMap[configKey] = nextEntry;
  }
  rootObj.plugins = pluginsMap;

  atomicWriteJsonSync(absConfig, rootObj, { baseDir: configDir, mode: 0o600 });
  return {
    previousEntry: currentEntry,
    nextEntry,
  };
}

function readPreviousConfigEntrySnapshot(configPath, configKey) {
  const absConfig = path.resolve(configPath);
  if (!fs.existsSync(absConfig)) {
    return { exists: false, previousEntry: undefined };
  }
  const configDir = path.dirname(absConfig);
  assertPinnedPath(absConfig, configDir, { requireFile: true });
  let parsed;
  try {
    parsed = readRegularJsonSync(absConfig, { maxBytes: 2 * 1024 * 1024 }).data;
  } catch (err) {
    throw makeWorkerError(
      `Invalid config.json, aborting update: ${err?.message || err}`,
      'ERR_INVALID_CONFIG_JSON'
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw makeWorkerError('config.json root must be a JSON object', 'ERR_INVALID_CONFIG_JSON');
  }
  if (
    parsed.plugins !== undefined &&
    (!parsed.plugins || typeof parsed.plugins !== 'object' || Array.isArray(parsed.plugins))
  ) {
    throw makeWorkerError('config.json .plugins field must be an object', 'ERR_INVALID_CONFIG_JSON');
  }
  const previousEntry =
    parsed.plugins && Object.prototype.hasOwnProperty.call(parsed.plugins, configKey)
      ? structuredClone(parsed.plugins[configKey])
      : undefined;
  return { exists: true, previousEntry };
}

function collectActiveMcpPids(runtimeDir, isProcessAlive) {
  try {
    if (!runtimeDir || !fs.existsSync(runtimeDir)) return [];
    const st = fs.lstatSync(runtimeDir, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    const entries = fs.readdirSync(runtimeDir, { withFileTypes: true });
    const pids = new Set();
    for (const entry of entries) {
      const m = entry.name.match(MCP_SNAPSHOT_FILE_RE);
      if (!m) continue;
      const pid = Number(m[1]);
      if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
        pids.add(pid);
      }
    }
    return [...pids].sort((a, b) => a - b);
  } catch {
    return [];
  }
}

function pruneOldBackups(backupsRoot, keepCount = MAX_BACKUP_RETENTION) {
  try {
    if (!backupsRoot || !fs.existsSync(backupsRoot)) return;
    const st = fs.lstatSync(backupsRoot, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    const entries = fs.readdirSync(backupsRoot, { withFileTypes: true });
    const dirs = [];
    for (const entry of entries) {
      if (!entry.name.startsWith('backup-')) continue;
      const fullPath = path.join(backupsRoot, entry.name);
      try {
        const est = fs.lstatSync(fullPath, { bigint: true });
        if (est.isSymbolicLink() || !est.isDirectory()) continue;
        dirs.push({ path: fullPath, mtimeMs: Number(est.mtimeMs || 0) });
      } catch {
        // ignore stat errors during cleanup
      }
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const oldDir of dirs.slice(Math.max(0, keepCount))) {
      try {
        removeTreeEntries(oldDir.path, { preserveRoot: false });
      } catch {
        // best-effort backup pruning
      }
    }
  } catch {
    // ignore pruning errors
  }
}

function verifyInstalledManifestIsApt(installedDir, pluginsDir, expectedTargetStats, expectedBaseStats) {
  const pinned = assertPinnedPath(installedDir, pluginsDir, {
    requireDirectory: true,
    expectedBaseStats,
    expectedTargetStats,
  });
  const manifestPinned = assertPinnedPath(path.join(pinned.targetPath, 'plugin.json'), pinned.targetPath, {
    requireFile: true,
  });
  const manifest = readRegularJsonSync(manifestPinned.targetPath, { maxBytes: 256 * 1024 }).data;
  if (String(manifest?.name || '').trim() !== 'apt') {
    throw makeWorkerError(
      `Installed plugin manifest name mismatch: ${JSON.stringify(manifest?.name)}`,
      'INVALID_INSTALLED_MANIFEST'
    );
  }
  return { pinned, manifest };
}

function restoreConfigPreviousEntry(configPath, configKey, previousConfigEntry, { ensureEnabled = false } = {}) {
  return mutateConfigPluginEntryStrict(configPath, configKey, () => {
    if (previousConfigEntry === undefined) {
      return ensureEnabled ? { enabled: true } : undefined;
    }
    if (previousConfigEntry && typeof previousConfigEntry === 'object') {
      return ensureEnabled ? { ...previousConfigEntry, enabled: true } : { ...previousConfigEntry };
    }
    return previousConfigEntry;
  });
}

async function restoreBackupTree(recovery, deps = {}) {
  const renameFn = deps.renameFn || renameWithRetry;
  const { installedDir, pluginsDir, backupDir, swapMode } = recovery;
  if (!backupDir || !fs.existsSync(backupDir)) {
    throw makeWorkerError(`Backup directory missing for rollback: ${backupDir}`, 'ROLLBACK_BACKUP_MISSING');
  }
  const backupSt = fs.lstatSync(backupDir, { bigint: true });
  if (backupSt.isSymbolicLink() || !backupSt.isDirectory()) {
    throw makeWorkerError('Backup directory cannot be a symlink', 'ERR_SYMLINK_REJECTED');
  }
  if (pluginsDir) {
    assertPinnedPath(pluginsDir, pluginsDir, { requireDirectory: true });
  }

  if (swapMode === 'directory') {
    if (fs.existsSync(installedDir)) {
      assertPinnedPath(installedDir, pluginsDir, { requireDirectory: true });
      removeTreeEntries(installedDir, { preserveRoot: false });
    }
    try {
      await renameFn(backupDir, installedDir, { maxRetries: 20, retryDelayMs: 100 });
    } catch {
      copyTree(backupDir, installedDir, { cleanTarget: true });
    }
  } else {
    synchronizeTree(backupDir, installedDir, { dstBaseDir: pluginsDir });
  }
}

async function executeBundleUpdatePlan(plan, paths, baseState, deps = {}) {
  const isProcessAlive =
    typeof deps.isProcessAlive === 'function' ? deps.isProcessAlive : defaultIsProcessAlive;
  const stopRuntimesFn = deps.stopSidecarRuntimesFn || stopSidecarRuntimes;
  const waitHealthFn = deps.waitForSidecarHealthFn || waitForSidecarHealth;
  const renameFn = deps.renameFn || renameWithRetry;
  const logPath = paths.logPath;

  const bundleAsset = plan.bundleAsset;
  if (!bundleAsset || !bundleAsset.url) {
    throw makeWorkerError('Missing bundleAsset.url in update plan', 'INVALID_PLAN_ASSET');
  }

  // ---------- Stage 1: Download & Decode to Staging ----------
  writeUpdateState(paths.updateStatePath, baseState, {
    status: 'downloading',
    stage: 'downloading',
    rolledBack: false,
  });
  appendLog(logPath, `Stage 1: downloading bundle asset for v${plan.targetVersion}`);

  const bundleFileName = String(bundleAsset.name || `apt-v${plan.targetVersion}.bundle.gz`);
  let expectedSha256 = String(bundleAsset.sha256 || '')
    .trim()
    .toLowerCase();

  if (bundleAsset.checksumUrl) {
    const checksumBuf = await downloadAssetBufferWithRetry(bundleAsset.checksumUrl, {
      repoSlug: plan.repoSlug,
      maxBytes: MAX_CHECKSUM_DOWNLOAD_BYTES,
      timeoutMs: plan.downloadTimeoutMs || BUNDLE_DOWNLOAD_TIMEOUT_MS,
      fetchImpl: deps.fetchImpl,
      logPath,
    });
    const parsed = parseChecksumFileText(checksumBuf.toString('utf8'), bundleFileName);
    if (!parsed?.sha256) {
      throw makeWorkerError('Invalid checksum file payload', 'INVALID_CHECKSUM_ASSET');
    }
    if (expectedSha256 && expectedSha256 !== parsed.sha256) {
      throw makeWorkerError('Checksum asset does not match release digest', 'CHECKSUM_MISMATCH');
    }
    expectedSha256 = parsed.sha256;
  }

  if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
    throw makeWorkerError('Missing 64-hex bundle SHA-256 checksum', 'MISSING_BUNDLE_SHA256');
  }

  const bundleBuf = await downloadAssetBufferWithRetry(bundleAsset.url, {
    repoSlug: plan.repoSlug,
    maxBytes: MAX_BUNDLE_DOWNLOAD_BYTES,
    timeoutMs: plan.downloadTimeoutMs || BUNDLE_DOWNLOAD_TIMEOUT_MS,
    fetchImpl: deps.fetchImpl,
    logPath,
  });

  writeUpdateState(paths.updateStatePath, baseState, {
    status: 'verifying',
    stage: 'verifying',
  });
  appendLog(logPath, `Stage 1: decoding & verifying ${bundleBuf.length} byte bundle`);

  const decoded = decodeReleaseBundle(bundleBuf, {
    expectedSha256,
    expectedVersion: plan.targetVersion,
    requireAllDriftFiles: false,
  });

  removeTreeEntries(paths.stagingDir, { preserveRoot: false });
  writeReleaseBundle(decoded, paths.stagingDir);
  verifyWrittenBundle(decoded, paths.stagingDir);

  atomicWriteJsonSync(
    path.join(paths.stagingDir, '.apt-install.json'),
    {
      id: 'apt',
      version: decoded.version,
      bundleSha256: decoded.bundleSha256,
      installedAt: new Date().toISOString(),
      installMode: 'release-bundle',
      jobId: plan.jobId,
    },
    { baseDir: paths.stagingDir, mode: 0o644 }
  );

  // ---------- Stage 2: Atomic Replace & Write Recovery Journal ----------
  writeUpdateState(paths.updateStatePath, baseState, {
    status: 'installing',
    stage: 'installing',
  });
  appendLog(logPath, 'Stage 2: verifying install target & config.json');

  verifyInstalledManifestIsApt(
    plan.installedDir,
    plan.pluginsDir,
    plan.installedDevIno,
    plan.pluginsDirDevIno
  );

  const { previousEntry: previousConfigEntry } = readPreviousConfigEntrySnapshot(
    plan.configPath,
    plan.configKey
  );

  const backupDir = path.join(
    paths.backupsRoot,
    `backup-${String(plan.fromVersion || 'prev').replace(/[^A-Za-z0-9_.-]/g, '_')}-${plan.jobId}`
  );
  const copyingBackupDir = `${backupDir}.copying-${process.pid}`;
  fs.mkdirSync(paths.backupsRoot, { recursive: true });

  const recovery = {
    kind: 'bundle-update',
    phase: 'swapping',
    jobId: plan.jobId,
    markerKey: `${plan.jobId}:${decoded.version}`,
    installedDir: path.resolve(plan.installedDir),
    pluginsDir: path.resolve(plan.pluginsDir),
    configPath: path.resolve(plan.configPath),
    configKey: plan.configKey,
    previousConfigEntry: previousConfigEntry === undefined ? null : previousConfigEntry,
    hadConfigEntry: previousConfigEntry !== undefined,
    backupDir,
    swapMode: 'directory',
    stagingDir: paths.stagingDir,
    fromVersion: plan.fromVersion || '',
    targetVersion: decoded.version,
    createdAt: new Date().toISOString(),
  };
  atomicWriteJsonSync(paths.recoveryPath, recovery, { mode: 0o600 });

  let configDisabled = false;
  let installedMutated = false;

  const performRollback = async (causeErr) => {
    appendLog(logPath, `Rollback triggered: ${causeErr?.code || ''} ${causeErr?.message || causeErr}`);
    writeUpdateState(paths.updateStatePath, baseState, {
      status: 'rolling_back',
      stage: 'rolling_back',
      errorCode: causeErr?.code || 'UPDATE_APPLY_FAILED',
      error: causeErr?.message || String(causeErr),
    });

    try {
      atomicWriteJsonSync(
        paths.recoveryPath,
        { ...recovery, phase: 'rolling_back', updatedAt: new Date().toISOString() },
        { mode: 0o600 }
      );
    } catch {
      // ignore journal update error during rollback
    }

    try {
      await stopRuntimesFn(paths.runtimeDir, {
        pluginRootNorm: normalizePluginRootPath(plan.installedDir),
        isProcessAlive,
        httpRequest: deps.runtimeHttpRequest,
      });
    } catch {
      // best effort stop before rollback
    }

    try {
      if (configDisabled) {
        mutateConfigPluginEntryStrict(plan.configPath, plan.configKey, (cur) => ({
          ...(cur && typeof cur === 'object' ? cur : {}),
          enabled: false,
        }));
      }
      if (installedMutated) {
        await restoreBackupTree(recovery, { renameFn });
      }
      restoreConfigPreviousEntry(
        plan.configPath,
        plan.configKey,
        recovery.hadConfigEntry ? recovery.previousConfigEntry : undefined
      );
      try {
        removeTreeEntries(paths.recoveryPath, { preserveRoot: false });
      } catch {
        // ignore missing recovery file
      }
    } catch (rbErr) {
      appendLog(logPath, `Rollback encountered error (keeping recovery file): ${rbErr?.message || rbErr}`);
      writeUpdateState(paths.updateStatePath, baseState, {
        status: 'failed',
        stage: 'failed',
        rolledBack: false,
        errorCode: rbErr?.code || 'ROLLBACK_FAILED',
        error: rbErr?.message || String(rbErr),
        finishedAt: new Date().toISOString(),
      });
      throw causeErr;
    }

    try {
      removeTreeEntries(copyingBackupDir, { preserveRoot: false });
    } catch {
      // ignore temp cleanup error
    }
    try {
      removeTreeEntries(paths.stagingDir, { preserveRoot: false });
    } catch {
      // ignore staging cleanup error
    }

    writeUpdateState(paths.updateStatePath, baseState, {
      status: 'rolled-back',
      stage: 'rolled-back',
      rolledBack: true,
      errorCode: causeErr?.code || 'UPDATE_ROLLED_BACK',
      error: causeErr?.message || String(causeErr),
      finishedAt: new Date().toISOString(),
    });
  };

  try {
    mutateConfigPluginEntryStrict(plan.configPath, plan.configKey, (cur) => ({
      ...(cur && typeof cur === 'object' ? cur : {}),
      enabled: false,
    }));
    configDisabled = true;

    const stopRes = await stopRuntimesFn(paths.runtimeDir, {
      pluginRootNorm: normalizePluginRootPath(plan.installedDir),
      isProcessAlive,
      httpRequest: deps.runtimeHttpRequest,
    });
    appendLog(
      logPath,
      `Stopped ${stopRes.attempted} sidecar instance(s), allExited=${stopRes.allExited}`
    );
    await sleepAsync(150);

    let movedToBackup = false;
    try {
      await renameFn(recovery.installedDir, backupDir, { maxRetries: 20, retryDelayMs: 100 });
      movedToBackup = true;
      installedMutated = true;
    } catch (renameErr) {
      const code = renameErr?.code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EXDEV') {
        throw renameErr;
      }
      recovery.swapMode = 'in-place';
      atomicWriteJsonSync(paths.recoveryPath, recovery, { mode: 0o600 });
      appendLog(logPath, `Directory rename fell back (${code}) -> copying backup + synchronizeTree`);
      removeTreeEntries(copyingBackupDir, { preserveRoot: false });
      copyTree(recovery.installedDir, copyingBackupDir, {
        cleanTarget: true,
        srcBaseDir: recovery.pluginsDir,
      });
      await renameFn(copyingBackupDir, backupDir, { maxRetries: 20, retryDelayMs: 100 });
      installedMutated = true;
      synchronizeTree(paths.stagingDir, recovery.installedDir, {
        srcBaseDir: paths.stagingRoot,
        dstBaseDir: recovery.pluginsDir,
      });
    }

    if (movedToBackup) {
      try {
        await renameFn(paths.stagingDir, recovery.installedDir, { maxRetries: 20, retryDelayMs: 100 });
      } catch (stageRenameErr) {
        const code = stageRenameErr?.code;
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY' && code !== 'EXDEV') {
          throw stageRenameErr;
        }
        appendLog(logPath, `Staging rename fell back (${code}) -> copyTree into installedDir`);
        copyTree(paths.stagingDir, recovery.installedDir, {
          cleanTarget: true,
          srcBaseDir: paths.stagingRoot,
        });
      }
    }

    verifyWrittenBundle(decoded, recovery.installedDir);
    atomicWriteJsonSync(
      path.join(recovery.installedDir, '.apt-install.json'),
      {
        id: 'apt',
        version: decoded.version,
        bundleSha256: decoded.bundleSha256,
        installedAt: new Date().toISOString(),
        installMode: 'release-bundle',
        jobId: plan.jobId,
      },
      { baseDir: recovery.installedDir, mode: 0o644 }
    );

    // ---------- Stage 3: Re-enable & Verify New Sidecar Health ----------
    recovery.phase = 'verifying';
    atomicWriteJsonSync(paths.recoveryPath, recovery, { mode: 0o600 });
    writeUpdateState(paths.updateStatePath, baseState, {
      status: 'restarting',
      stage: 'restarting',
    });
    appendLog(logPath, 'Stage 3: re-enabling plugin & probing new Sidecar /health');

    restoreConfigPreviousEntry(
      plan.configPath,
      plan.configKey,
      recovery.hadConfigEntry ? recovery.previousConfigEntry : undefined,
      { ensureEnabled: true }
    );

    const healthRes = await waitHealthFn(paths.runtimeDir, {
      expectedVersion: decoded.version,
      pluginRootNorm: normalizePluginRootPath(recovery.installedDir),
      excludeBootTokens: plan.bootTokenBefore ? [plan.bootTokenBefore] : [],
      timeoutMs: plan.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      isProcessAlive,
      httpRequest: deps.runtimeHttpRequest,
    });

    if (!healthRes?.ok) {
      throw makeWorkerError(
        `New Sidecar failed health probe: ${healthRes?.lastProbeError || healthRes?.reason || 'timeout'}`,
        'SIDECAR_HEALTH_TIMEOUT'
      );
    }

    const activeMcpPids = collectActiveMcpPids(paths.runtimeDir, isProcessAlive);
    fs.mkdirSync(paths.runtimeDir, { recursive: true });
    atomicWriteJsonSync(
      path.join(paths.runtimeDir, 'pending-reload.json'),
      {
        kind: 'pending_reload',
        pluginRoot: recovery.installedDir,
        pluginRootNorm: normalizePluginRootPath(recovery.installedDir),
        fromVersion: String(plan.fromVersion || ''),
        toVersion: decoded.version,
        fromCommit: '',
        toCommit: '',
        previousBranch: '',
        currentBranch: '',
        codeChanged: true,
        appliedAt: new Date().toISOString(),
        appliedByPid: process.pid,
        appliedByPpid: process.ppid,
        hotRestartedPid: 0,
        mcpHotReloaded: false,
        autoHotReloadMcp: true,
        triggerSource: 'detached_worker',
        activeMcpCountAtApply: activeMcpPids.length,
        staleMcpPids: activeMcpPids,
      },
      { baseDir: paths.runtimeDir, mode: 0o600 }
    );

    try {
      removeTreeEntries(paths.recoveryPath, { preserveRoot: false });
    } catch {
      // ignore
    }

    const completedState = writeUpdateState(paths.updateStatePath, baseState, {
      status: 'completed',
      stage: 'completed',
      rolledBack: false,
      fromVersion: plan.fromVersion || '',
      targetVersion: decoded.version,
      bootTokenAfter: healthRes.health?.bootToken || '',
      errorCode: '',
      error: '',
      finishedAt: new Date().toISOString(),
    });

    try {
      removeTreeEntries(paths.stagingDir, { preserveRoot: false });
    } catch {
      // best effort cleanup
    }
    try {
      removeTreeEntries(paths.jobDir, { preserveRoot: false });
    } catch {
      // best effort cleanup (update-state.json lives in stateDir root)
    }
    pruneOldBackups(paths.backupsRoot, MAX_BACKUP_RETENTION);

    return { ok: true, state: completedState, health: healthRes.health };
  } catch (err) {
    await performRollback(err);
    return {
      ok: false,
      rolledBack: true,
      errorCode: err?.code || 'UPDATE_ROLLED_BACK',
      error: err?.message || String(err),
      state: readUpdateStateSafe(paths.updateStatePath),
    };
  }
}

async function executeRecoverInstallPlan(plan, paths, baseState, deps = {}) {
  const isProcessAlive =
    typeof deps.isProcessAlive === 'function' ? deps.isProcessAlive : defaultIsProcessAlive;
  const stopRuntimesFn = deps.stopSidecarRuntimesFn || stopSidecarRuntimes;
  const renameFn = deps.renameFn || renameWithRetry;
  const recovery = readInstallRecoverySafe(paths.recoveryPath);

  if (!recovery) {
    const done = writeUpdateState(paths.updateStatePath, baseState, {
      status: 'completed',
      stage: 'completed',
      rolledBack: false,
      finishedAt: new Date().toISOString(),
    });
    return { ok: true, skipped: true, state: done };
  }

  writeUpdateState(paths.updateStatePath, baseState, {
    status: 'rolling_back',
    stage: 'rolling_back',
  });
  appendLog(paths.logPath, `Recovery: processing install-recovery (${recovery.kind}/${recovery.phase})`);

  if (recovery.kind === 'restart') {
    restoreConfigPreviousEntry(
      recovery.configPath,
      recovery.configKey,
      recovery.hadConfigEntry ? recovery.previousConfigEntry : undefined,
      { ensureEnabled: true }
    );
    try {
      removeTreeEntries(paths.recoveryPath, { preserveRoot: false });
    } catch {
      // ignore
    }
    const done = writeUpdateState(paths.updateStatePath, baseState, {
      status: 'completed',
      stage: 'completed',
      rolledBack: false,
      finishedAt: new Date().toISOString(),
    });
    return { ok: true, recoveredRestart: true, state: done };
  }

  await stopRuntimesFn(paths.runtimeDir, {
    pluginRootNorm: normalizePluginRootPath(recovery.installedDir || ''),
    isProcessAlive,
    httpRequest: deps.runtimeHttpRequest,
  });

  if (recovery.phase !== 'verifying' || (recovery.backupDir && fs.existsSync(recovery.backupDir))) {
    await restoreBackupTree(recovery, { renameFn });
  }
  restoreConfigPreviousEntry(
    recovery.configPath,
    recovery.configKey,
    recovery.hadConfigEntry ? recovery.previousConfigEntry : undefined
  );
  try {
    removeTreeEntries(paths.recoveryPath, { preserveRoot: false });
  } catch {
    // ignore
  }
  const rolledState = writeUpdateState(paths.updateStatePath, baseState, {
    status: 'rolled-back',
    stage: 'rolled-back',
    rolledBack: true,
    errorCode: 'COLD_START_RECOVERY',
    error: 'Recovered interrupted installation back to previous version.',
    finishedAt: new Date().toISOString(),
  });
  pruneOldBackups(paths.backupsRoot, MAX_BACKUP_RETENTION);
  return { ok: true, rolledBack: true, state: rolledState };
}

async function executeRestartSidecarPlan(plan, paths, baseState, deps = {}) {
  const isProcessAlive =
    typeof deps.isProcessAlive === 'function' ? deps.isProcessAlive : defaultIsProcessAlive;
  const stopRuntimesFn = deps.stopSidecarRuntimesFn || stopSidecarRuntimes;
  const waitHealthFn = deps.waitForSidecarHealthFn || waitForSidecarHealth;
  const logPath = paths.logPath;

  const { previousEntry: previousConfigEntry } = readPreviousConfigEntrySnapshot(
    plan.configPath,
    plan.configKey
  );
  const hadConfigEntry = previousConfigEntry !== undefined;

  const restartRecovery = {
    kind: 'restart',
    phase: 'restarting',
    jobId: plan.jobId,
    markerKey: `restart:${plan.jobId}`,
    configPath: path.resolve(plan.configPath),
    configKey: plan.configKey,
    previousConfigEntry: hadConfigEntry ? previousConfigEntry : null,
    hadConfigEntry,
    createdAt: new Date().toISOString(),
  };

  writeUpdateState(paths.updateStatePath, baseState, {
    status: 'restarting',
    stage: 'restarting',
    rolledBack: false,
  });
  atomicWriteJsonSync(paths.recoveryPath, restartRecovery, { mode: 0o600 });
  appendLog(logPath, `Restart-sidecar: stopping runtime for ${plan.installedDir}`);

  try {
    try {
      mutateConfigPluginEntryStrict(plan.configPath, plan.configKey, (cur) => ({
        ...(cur && typeof cur === 'object' ? cur : {}),
        enabled: false,
      }));
      await stopRuntimesFn(paths.runtimeDir, {
        pluginRootNorm: normalizePluginRootPath(plan.installedDir),
        isProcessAlive,
        httpRequest: deps.runtimeHttpRequest,
      });
      await sleepAsync(plan.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS);
    } finally {
      restoreConfigPreviousEntry(
        plan.configPath,
        plan.configKey,
        hadConfigEntry ? previousConfigEntry : undefined,
        { ensureEnabled: true }
      );
    }

    const healthRes = await waitHealthFn(paths.runtimeDir, {
      pluginRootNorm: normalizePluginRootPath(plan.installedDir),
      excludeBootTokens: plan.bootTokenBefore ? [plan.bootTokenBefore] : [],
      timeoutMs: plan.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      isProcessAlive,
      httpRequest: deps.runtimeHttpRequest,
    });

    try {
      removeTreeEntries(paths.recoveryPath, { preserveRoot: false });
    } catch {
      // config already restored cleanly
    }

    if (!healthRes?.ok || !healthRes.health?.bootToken || healthRes.health.bootToken === plan.bootTokenBefore) {
      const failState = writeUpdateState(paths.updateStatePath, baseState, {
        status: 'failed',
        stage: 'failed',
        rolledBack: false,
        errorCode: 'SIDECAR_RESTART_TIMEOUT',
        error: healthRes?.lastProbeError || 'Sidecar did not return healthy with a fresh bootToken',
        finishedAt: new Date().toISOString(),
      });
      return { ok: false, errorCode: 'SIDECAR_RESTART_TIMEOUT', state: failState };
    }

    const doneState = writeUpdateState(paths.updateStatePath, baseState, {
      status: 'completed',
      stage: 'completed',
      rolledBack: false,
      bootTokenAfter: healthRes.health.bootToken,
      errorCode: '',
      error: '',
      finishedAt: new Date().toISOString(),
    });
    try {
      removeTreeEntries(paths.jobDir, { preserveRoot: false });
    } catch {
      // ignore cleanup error
    }
    return { ok: true, state: doneState, health: healthRes.health };
  } catch (err) {
    try {
      removeTreeEntries(paths.recoveryPath, { preserveRoot: false });
    } catch {
      // ignore cleanup failure
    }
    const failState = writeUpdateState(paths.updateStatePath, baseState, {
      status: 'failed',
      stage: 'failed',
      rolledBack: false,
      errorCode: err?.code || 'SIDECAR_RESTART_FAILED',
      error: err?.message || String(err),
      finishedAt: new Date().toISOString(),
    });
    return { ok: false, errorCode: failState.errorCode, error: failState.error, state: failState };
  }
}

function releaseWorkerOwnedLock(lockPath, lockNonce, workerPid) {
  try {
    if (!fs.existsSync(lockPath)) return;
    const snap = readRegularJsonSync(lockPath, { maxBytes: 64 * 1024 });
    if (
      snap?.data?.lockNonce === lockNonce &&
      Number(snap?.data?.pid) === Number(workerPid)
    ) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // ignore lock release error
  }
}

/**
 * Execute an update plan from `<stateDir>/update-jobs/<jobId>/plan.json` after
 * completing the bidirectional lockNonce handshake with the dispatching Sidecar.
 */
export async function runUpdateWorkerPlan(planPath, deps = {}) {
  const absPlanPath = path.resolve(planPath);
  const plan = readRegularJsonSync(absPlanPath, { maxBytes: 512 * 1024 }).data;
  if (!plan || !plan.jobId || !plan.stateDir || !plan.lockNonce || !plan.kind) {
    throw makeWorkerError('Malformed worker plan.json', 'INVALID_WORKER_PLAN');
  }

  const workerPid = Number.isInteger(deps.workerPid) ? deps.workerPid : process.pid;
  const paths = resolveUpdatePaths(plan.stateDir, plan.jobId);
  const lockCheck = readRegularJsonSync(paths.lockPath, { maxBytes: 64 * 1024 });
  if (lockCheck?.data?.lockNonce !== plan.lockNonce) {
    throw makeWorkerError('update.lock nonce mismatch before worker-ready', 'LOCK_NONCE_MISMATCH');
  }

  appendLog(paths.logPath, `Worker starting plan=${plan.kind} jobId=${plan.jobId} pid=${workerPid}`);
  atomicWriteJsonSync(
    paths.readyPath,
    {
      nonce: plan.lockNonce,
      pid: workerPid,
      jobId: plan.jobId,
      readyAt: new Date().toISOString(),
    },
    { baseDir: paths.jobDir, mode: 0o600 }
  );

  const grantTimeoutMs = Math.max(500, Number(deps.grantTimeoutMs ?? plan.grantTimeoutMs ?? 15_000));
  const grantDeadline = Date.now() + grantTimeoutMs;
  let granted = false;

  while (Date.now() <= grantDeadline) {
    try {
      if (fs.existsSync(paths.grantPath)) {
        const grantSnap = readRegularJsonSync(paths.grantPath, { maxBytes: 64 * 1024 });
        if (
          grantSnap?.data?.nonce === plan.lockNonce &&
          Number(grantSnap?.data?.pid) === workerPid
        ) {
          const lockSnap = readRegularJsonSync(paths.lockPath, { maxBytes: 64 * 1024 });
          if (
            lockSnap?.data?.lockNonce === plan.lockNonce &&
            Number(lockSnap?.data?.pid) === workerPid
          ) {
            granted = true;
            break;
          }
        }
      }
    } catch {
      // retry until deadline
    }
    await sleepAsync(35);
  }

  if (!granted) {
    const err = makeWorkerError('Timed out waiting for Sidecar worker-grant handoff', 'WORKER_GRANT_TIMEOUT');
    appendLog(paths.logPath, err.message);
    throw err;
  }

  const baseState = {
    jobId: plan.jobId,
    kind: plan.kind,
    fromVersion: plan.fromVersion || '',
    targetVersion: plan.expectedVersion || '',
    bootTokenBefore: plan.bootTokenBefore || '',
    workerPid,
    startedAt: plan.createdAt || new Date().toISOString(),
  };

  const lockHeartbeat = setInterval(() => {
    try {
      if (!fs.existsSync(paths.lockPath)) return;
      const snap = readRegularJsonSync(paths.lockPath, { maxBytes: 64 * 1024 });
      if (snap?.data?.lockNonce === plan.lockNonce && Number(snap?.data?.pid) === workerPid) {
        atomicWriteJsonSync(
          paths.lockPath,
          { ...snap.data, updatedAtMs: Date.now() },
          { mode: 0o600 }
        );
      }
    } catch {
      // ignore heartbeat failures
    }
  }, 5_000);
  lockHeartbeat.unref?.();

  try {
    if (plan.kind === 'bundle-update') {
      return await executeBundleUpdatePlan(plan, paths, baseState, deps);
    }
    if (plan.kind === 'recover-install') {
      return await executeRecoverInstallPlan(plan, paths, baseState, deps);
    }
    if (plan.kind === 'restart-sidecar') {
      return await executeRestartSidecarPlan(plan, paths, baseState, deps);
    }
    throw makeWorkerError(`Unknown update plan kind: ${plan.kind}`, 'UNKNOWN_PLAN_KIND');
  } finally {
    clearInterval(lockHeartbeat);
    releaseWorkerOwnedLock(paths.lockPath, plan.lockNonce, workerPid);
  }
}

/**
 * Acquire update.lock, materialize minimal 10-file bootstrap, spawn detached
 * OS worker (explorer -> cmd on Windows with 55% timeout fallback to node-worker),
 * and finish bidirectional lockNonce ownership handoff.
 */
export async function dispatchDetachedUpdateJob(planInput = {}, deps = {}) {
  const {
    stateDir,
    pluginRoot,
    kind = 'bundle-update',
    geminiDir = '',
    pluginsDir = '',
    configPath = '',
    configKey = 'apt',
    fromVersion = '',
    expectedVersion = '',
    repoSlug = 'agy-plugins/APT',
    bundleAsset = null,
    bootTokenBefore = '',
    installedDevIno = null,
    pluginsDirDevIno = null,
    downloadTimeoutMs = BUNDLE_DOWNLOAD_TIMEOUT_MS,
    healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
    restartDelayMs = DEFAULT_RESTART_DELAY_MS,
  } = planInput;

  const isProcessAlive =
    typeof deps.isProcessAlive === 'function' ? deps.isProcessAlive : defaultIsProcessAlive;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const handshakeTimeoutMs = Math.max(
    400,
    Number(deps.workerHandshakeTimeoutMs ?? DEFAULT_WORKER_HANDSHAKE_TIMEOUT_MS)
  );
  const spawnImpl = deps.spawnImpl || spawn;

  const jobId = String(planInput.jobId || crypto.randomUUID());
  const lockNonce = crypto.randomUUID();
  const paths = resolveUpdatePaths(stateDir, jobId);

  const lockHandle = await acquireOperationLock(
    paths.lockPath,
    {
      kind,
      jobId,
      lockNonce,
      pid: process.pid,
    },
    {
      isProcessAlive,
      now,
      staleMs: deps.lockStaleMs ?? 10 * 60 * 1000,
    }
  );

  if (!lockHandle.acquired) {
    return {
      ok: false,
      status: 409,
      errorCode: 'update_in_progress',
      error: 'Another update or recovery operation is already in progress.',
      holder: lockHandle.holder || null,
    };
  }

  let handedOff = false;
  try {
    materializeWorkerBootstrap(pluginRoot, paths.bootstrapDir);

    const plan = {
      jobId,
      kind,
      lockNonce,
      stateDir: paths.stateDir,
      runtimeDir: paths.runtimeDir,
      geminiDir: geminiDir ? path.resolve(geminiDir) : '',
      pluginsDir: pluginsDir ? path.resolve(pluginsDir) : '',
      configPath: configPath ? path.resolve(configPath) : '',
      configKey,
      installedDir: path.resolve(pluginRoot),
      installedDevIno: installedDevIno
        ? { dev: String(installedDevIno.dev), ino: String(installedDevIno.ino) }
        : null,
      pluginsDirDevIno: pluginsDirDevIno
        ? { dev: String(pluginsDirDevIno.dev), ino: String(pluginsDirDevIno.ino) }
        : null,
      fromVersion: String(fromVersion || ''),
      targetVersion: String(expectedVersion || ''),
      expectedVersion: String(expectedVersion || ''),
      repoSlug: String(repoSlug || 'agy-plugins/APT'),
      bundleAsset,
      bootTokenBefore: String(bootTokenBefore || ''),
      downloadTimeoutMs,
      healthTimeoutMs,
      restartDelayMs,
      createdAt: new Date().toISOString(),
    };
    atomicWriteJsonSync(paths.planPath, plan, { baseDir: paths.jobDir, mode: 0o600 });

    const initialStatus = kind === 'restart-sidecar' ? 'restarting' : 'preparing';
    const initialState = writeUpdateState(
      paths.updateStatePath,
      {
        jobId,
        kind,
        fromVersion: plan.fromVersion,
        targetVersion: plan.expectedVersion,
        bootTokenBefore: plan.bootTokenBefore,
        startedAt: plan.createdAt,
        bootTokenAfter: '',
        rolledBack: false,
        errorCode: '',
        error: '',
        finishedAt: '',
      },
      {
        status: initialStatus,
        stage: initialStatus,
      }
    );

    const cmdScriptPath = path.join(paths.bootstrapDir, 'scripts', 'run-update-worker.cmd');
    const workerScriptPath = path.join(paths.bootstrapDir, 'scripts', 'update-worker.mjs');

    const spawnNodeWorker = () => {
      const childEnv = { ...env };
      if (process.versions.electron) {
        childEnv.ELECTRON_RUN_AS_NODE = '1';
      }
      const child = spawnImpl(
        process.execPath,
        [workerScriptPath, '--worker-run', '--plan', paths.planPath],
        {
          cwd: os.tmpdir(),
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: childEnv,
        }
      );
      child?.unref?.();
    };

    const waitForReadyUntil = async (deadlineMs) => {
      while (Date.now() <= deadlineMs) {
        try {
          if (fs.existsSync(paths.readyPath)) {
            const ready = readRegularJsonSync(paths.readyPath, { maxBytes: 64 * 1024 }).data;
            const wPid = Number(ready?.pid);
            if (
              ready?.nonce === lockNonce &&
              Number.isInteger(wPid) &&
              wPid > 0 &&
              isProcessAlive(wPid)
            ) {
              return ready;
            }
          }
        } catch {
          // retry until deadline
        }
        await sleepAsync(35);
      }
      return null;
    };

    const preferExplorer =
      platform === 'win32' &&
      deps.preferExplorerEscape !== false &&
      deps.preferDirectNodeWorker !== true;
    const explorerPath = path.join(env.SystemRoot || 'C:\\Windows', 'explorer.exe');
    const canTryExplorer =
      preferExplorer &&
      validateWindowsCmdPathSafe(cmdScriptPath) &&
      (typeof deps.spawnImpl === 'function' || fs.existsSync(explorerPath));

    let readyPayload = null;
    let strategyUsed = 'node-worker';
    let fallbackUsed = false;
    const startedAt = Date.now();
    const totalDeadline = startedAt + handshakeTimeoutMs;

    if (canTryExplorer) {
      strategyUsed = 'explorer-cmd';
      const explorerChild = spawnImpl(explorerPath, [cmdScriptPath], {
        cwd: os.tmpdir(),
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env,
      });
      explorerChild?.unref?.();
      const splitDeadline = startedAt + Math.floor(handshakeTimeoutMs * 0.55);
      readyPayload = await waitForReadyUntil(splitDeadline);
      if (!readyPayload) {
        appendLog(paths.logPath, 'Explorer escape did not hand off within 55% timeout; falling back to node-worker');
        strategyUsed = 'node-worker';
        fallbackUsed = true;
        spawnNodeWorker();
        readyPayload = await waitForReadyUntil(totalDeadline);
      }
    } else {
      spawnNodeWorker();
      readyPayload = await waitForReadyUntil(totalDeadline);
    }

    if (!readyPayload) {
      const failState = writeUpdateState(paths.updateStatePath, initialState, {
        status: 'failed',
        stage: 'failed',
        errorCode: 'worker_handshake_timeout',
        error: 'Detached update worker did not confirm lockNonce readiness in time.',
        finishedAt: new Date().toISOString(),
      });
      return {
        ok: false,
        status: 500,
        errorCode: 'worker_handshake_timeout',
        error: failState.error,
        state: failState,
      };
    }

    const workerPid = Number(readyPayload.pid);
    await lockHandle.update({
      pid: workerPid,
      lockNonce,
      stage: 'handed_off',
      handedOffFromPid: process.pid,
    });
    handedOff = true;

    atomicWriteJsonSync(
      paths.grantPath,
      {
        nonce: lockNonce,
        pid: workerPid,
        lockPath: paths.lockPath,
        grantedAt: new Date().toISOString(),
      },
      { baseDir: paths.jobDir, mode: 0o600 }
    );

    const handedState = writeUpdateState(paths.updateStatePath, initialState, {
      workerPid,
      strategyUsed,
      fallbackUsed,
    });

    return {
      ok: true,
      accepted: true,
      status: 200,
      jobId,
      lockNonce,
      workerPid,
      strategyUsed,
      fallbackUsed,
      state: handedState,
    };
  } finally {
    if (!handedOff) {
      lockHandle.release();
    }
  }
}

export async function runStandaloneRecoveryCli(stateDir, deps = {}) {
  const rawStateDir = String(stateDir || '').trim();
  if (!rawStateDir) {
    throw makeWorkerError('Standalone --recover requires a non-empty stateDir', 'ERR_INVALID_STATE_DIR');
  }
  const resolvedStateDir = path.resolve(rawStateDir);
  const jobId = `recover-cli-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
  const lockNonce = crypto.randomUUID();
  const workerPid = Number.isInteger(deps.workerPid) ? deps.workerPid : process.pid;
  const paths = resolveUpdatePaths(resolvedStateDir, jobId);
  if (!readInstallRecoverySafe(paths.recoveryPath)) {
    return { ok: true, skipped: true, reason: 'no_recovery' };
  }

  const isProcessAlive =
    typeof deps.isProcessAlive === 'function' ? deps.isProcessAlive : defaultIsProcessAlive;
  let lockHandle;
  try {
    lockHandle = await acquireOperationLock(
      paths.lockPath,
      {
        pid: workerPid,
        jobId,
        kind: 'recover-install',
        lockNonce,
        stage: 'recover_cli',
      },
      {
        staleMs: Number(deps.lockStaleMs ?? 120_000),
        maxWaitMs: Number(deps.lockWaitMs ?? 2500),
        isProcessAlive,
        now: typeof deps.now === 'function' ? deps.now : Date.now,
      }
    );
  } catch (err) {
    throw err;
  }

  if (!lockHandle?.acquired) {
    throw makeWorkerError(
      `Standalone --recover refused: update.lock is held (${lockHandle?.reason || 'lock_held'})`,
      'ERR_UPDATE_LOCK_HELD',
      { holder: lockHandle?.holder || null }
    );
  }

  const lockHeartbeat = setInterval(() => {
    try {
      if (!fs.existsSync(paths.lockPath)) return;
      const snap = readRegularJsonSync(paths.lockPath, { maxBytes: 64 * 1024 });
      if (snap?.data?.lockNonce === lockNonce && Number(snap?.data?.pid) === workerPid) {
        atomicWriteJsonSync(
          paths.lockPath,
          { ...snap.data, updatedAtMs: Date.now() },
          { mode: 0o600 }
        );
      }
    } catch {
      // ignore heartbeat failures
    }
  }, 5_000);
  lockHeartbeat.unref?.();

  try {
    // Re-read install-recovery.json after acquiring lock to prevent TOCTOU if original worker finished while waiting
    const latestRecovery = readInstallRecoverySafe(paths.recoveryPath);
    if (!latestRecovery) {
      return { ok: true, skipped: true, reason: 'no_recovery' };
    }
    const baseState = {
      jobId,
      kind: 'recover-install',
      fromVersion: latestRecovery.fromVersion || '',
      targetVersion: latestRecovery.targetVersion || '',
      workerPid,
      startedAt: new Date().toISOString(),
    };
    const res = await executeRecoverInstallPlan(
      { jobId, kind: 'recover-install', stateDir: resolvedStateDir, lockNonce },
      paths,
      baseState,
      deps
    );
    try {
      removeTreeEntries(paths.jobDir, { preserveRoot: false });
    } catch {
      // ignore cleanup error
    }
    return res;
  } finally {
    clearInterval(lockHeartbeat);
    try {
      lockHandle?.release?.();
    } catch {
      releaseWorkerOwnedLock(paths.lockPath, lockNonce, workerPid);
    }
  }
}

export {
  readInstallRecoverySafe,
  readUpdateStateSafe,
  statFingerprint,
};
