import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getStateDir } from './ls-client.mjs';

export const DEFAULT_PENDING_RELOAD_TTL_MS = 15 * 60 * 1000;
const MAX_RUNTIME_SNAPSHOT_BYTES = 512 * 1024;
const MCP_SNAPSHOT_FILE_RE = /^mcp-(\d+)\.json$/;

export const DEFAULT_DRIFT_WATCH_FILES = [
  'plugin.json',
  'sidecars/threads/main.mjs',
  'sidecars/threads/app.js',
  'sidecars/threads/index.html',
  'sidecars/threads/theme.css',
  'sidecars/threads/package.json',
  'sidecars/threads/sidecar.json',
  'mcp/server.mjs',
  'lib/store.mjs',
  'lib/tasks.mjs',
  'lib/transcript.mjs',
  'lib/ls-client.mjs',
  'lib/watchdog.mjs',
  'lib/updater.mjs',
  'lib/migration.mjs',
  'lib/install-guard.mjs',
  'lib/memory.mjs',
  'lib/model-format.mjs',
  'lib/slash-commands.mjs',
  'lib/version-drift.mjs',
  'lib/engines/index.mjs',
  'lib/engines/antigravity-engine.mjs',
  'lib/engines/codex-engine.mjs',
  'lib/engines/codex-client.mjs',
  'lib/engines/codex-events.mjs',
  'lib/engines/codex-external-sessions.mjs',
  'lib/engines/codex-external-archives.mjs',
  'scripts/hook-handler.mjs',
  'scripts/run-hook.cmd',
  'scripts/run-hook.sh',
];

export function readPluginManifestVersion(pluginRoot) {
  if (!pluginRoot) return '';
  try {
    const raw = readFileSync(join(pluginRoot, 'plugin.json'), 'utf8');
    return String(JSON.parse(raw)?.version || '').trim();
  } catch {
    return '';
  }
}

export function readFileStamp(absPath) {
  try {
    const st = statSync(absPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

export function computeSnapshotFingerprint(version, stampsByFile = {}) {
  const hash = createHash('sha256');
  hash.update(`v:${String(version || '')}\n`);
  const keys = Object.keys(stampsByFile).sort();
  for (const rel of keys) {
    hash.update(`${rel}=${String(stampsByFile[rel] || '')}\n`);
  }
  return hash.digest('hex').slice(0, 16);
}

export function formatChangedFilesPreview(changedFiles = [], maxDisplay = 2) {
  const list = Array.isArray(changedFiles) ? changedFiles.filter(Boolean) : [];
  if (list.length === 0) return '';
  const shown = list.slice(0, Math.max(1, maxDisplay));
  const rest = list.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} (+${rest})` : shown.join(', ');
}

export function createDriftMonitor({
  pluginRoot,
  files = DEFAULT_DRIFT_WATCH_FILES,
  throttleMs = 1500,
  nowFn = Date.now,
} = {}) {
  const watchSet = new Set(['plugin.json', ...(Array.isArray(files) ? files : DEFAULT_DRIFT_WATCH_FILES)]);
  const watchFiles = [...watchSet].filter(Boolean);

  const captureStamps = () => {
    const stamps = {};
    for (const rel of watchFiles) {
      stamps[rel] = pluginRoot ? readFileStamp(join(pluginRoot, rel)) : 'missing';
    }
    return stamps;
  };

  const startedVersion = readPluginManifestVersion(pluginRoot);
  const startedStamps = captureStamps();
  const startedFingerprint = computeSnapshotFingerprint(startedVersion, startedStamps);

  let lastCheckedAt = null;
  let cachedResult = null;
  let lastCurrentStamps = { ...startedStamps };

  /** Probe watched files on disk (throttled unless `force: true`) and report drift from startup snapshot. */
  function check({ force = false } = {}) {
    const rawNow = typeof nowFn === 'function' ? Number(nowFn()) : NaN;
    const now = Number.isFinite(rawNow) ? rawNow : Date.now();
    if (
      !force &&
      throttleMs > 0 &&
      cachedResult &&
      lastCheckedAt !== null &&
      now >= lastCheckedAt &&
      now - lastCheckedAt < throttleMs
    ) {
      return cachedResult;
    }

    const currentStamps = captureStamps();
    lastCurrentStamps = currentStamps;
    const changedFiles = [];
    for (const rel of watchFiles) {
      if (currentStamps[rel] !== startedStamps[rel]) {
        changedFiles.push(rel);
      }
    }

    const manifestTouched = changedFiles.includes('plugin.json');
    const diskVersion = manifestTouched || !startedVersion
      ? readPluginManifestVersion(pluginRoot) || startedVersion
      : startedVersion;

    const versionChanged = Boolean(startedVersion && diskVersion && diskVersion !== startedVersion);
    const filesChanged = changedFiles.length > 0;
    const drifted = versionChanged || filesChanged;

    const moduleFiles = changedFiles.filter((f) => f !== 'plugin.json');
    let driftReason = '';
    if (drifted) {
      if (versionChanged && moduleFiles.length > 0) {
        driftReason = 'version_and_modules_changed';
      } else if (versionChanged) {
        driftReason = 'version_changed';
      } else {
        driftReason = 'modules_changed';
      }
    }

    const diskFingerprint = computeSnapshotFingerprint(diskVersion || startedVersion, currentStamps);

    let driftSummary = '';
    if (drifted) {
      const parts = [];
      if (versionChanged) {
        parts.push(`v${startedVersion} -> v${diskVersion}`);
      }
      const previewList = moduleFiles.length > 0 ? moduleFiles : changedFiles;
      const filesPreview = formatChangedFilesPreview(previewList, 2);
      if (filesPreview) {
        parts.push(filesPreview);
      }
      driftSummary = parts.join('; ');
    }

    const result = {
      drifted,
      versionChanged,
      filesChanged,
      driftReason,
      driftSummary,
      startedVersion,
      diskVersion: diskVersion || startedVersion,
      changedFiles,
      startedFingerprint,
      diskFingerprint,
      checkedAt: now,
    };

    lastCheckedAt = now;
    cachedResult = result;
    return result;
  }

  return {
    pluginRoot,
    watchFiles,
    startedVersion,
    startedFingerprint,
    startedStamps: { ...startedStamps },
    getLastCurrentStamps: () => ({ ...lastCurrentStamps }),
    check,
  };
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

export function normalizePluginRootPath(pluginRoot) {
  const raw = String(pluginRoot || '').trim();
  if (!raw) return '';
  let resolved = resolve(raw);
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Keep resolved path when directory is not present on disk
  }
  let normalized = resolved.replace(/[\\/]+/g, '/');
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function defaultIsProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function resolveRuntimeDir({ stateDir = '', runtimeDir = '' } = {}) {
  const explicitRuntime = String(runtimeDir || '').trim();
  if (explicitRuntime) return resolve(explicitRuntime);
  const explicitState = String(stateDir || '').trim();
  const baseStateDir = explicitState ? resolve(explicitState) : getStateDir();
  return join(baseStateDir, 'runtime');
}

export function getMcpRuntimeSnapshotPath({
  stateDir = '',
  runtimeDir = '',
  pid = process.pid,
} = {}) {
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  const safePid = Number(pid);
  if (!Number.isInteger(safePid) || safePid <= 0) {
    throw new Error(`Invalid PID for MCP snapshot: ${pid}`);
  }
  return join(dir, `mcp-${safePid}.json`);
}

export function getPendingReloadPath({ stateDir = '', runtimeDir = '' } = {}) {
  return join(resolveRuntimeDir({ stateDir, runtimeDir }), 'pending-reload.json');
}

function ensureSafeRuntimeDir(dirPath, { create = false } = {}) {
  const resolved = resolve(String(dirPath || '').trim());
  const existing = safeLstat(resolved);
  if (existing) {
    return !existing.isSymbolicLink() && existing.isDirectory();
  }
  if (!create) return false;
  const parent = dirname(resolved);
  const parentLst = safeLstat(parent);
  if (parentLst && (parentLst.isSymbolicLink() || !parentLst.isDirectory())) {
    return false;
  }
  try {
    mkdirSync(resolved, { recursive: true });
  } catch {
    return false;
  }
  const createdLst = safeLstat(resolved);
  return Boolean(createdLst && !createdLst.isSymbolicLink() && createdLst.isDirectory());
}

function unlinkRegularFileSafe(filePath) {
  const lst = safeLstat(filePath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function writeJsonAtomicSafe(targetPath, data) {
  const parentDir = dirname(targetPath);
  if (!ensureSafeRuntimeDir(parentDir, { create: true })) {
    return false;
  }
  const existingLst = safeLstat(targetPath);
  if (existingLst && (existingLst.isSymbolicLink() || !existingLst.isFile())) {
    return false;
  }
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = `${targetPath}.${nonce}.tmp`;
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch {
    return false;
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const preRenameLst = safeLstat(targetPath);
    if (preRenameLst && (preRenameLst.isSymbolicLink() || !preRenameLst.isFile())) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      return false;
    }
    try {
      renameSync(tmpPath, targetPath);
      return true;
    } catch (err) {
      lastErr = err;
      const code = err?.code || '';
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
        break;
      }
    }
  }

  try {
    unlinkSync(tmpPath);
  } catch {
    // Ignore tmp cleanup errors
  }

  if (lastErr && (lastErr.code === 'EPERM' || lastErr.code === 'EBUSY' || lastErr.code === 'EACCES')) {
    const fallbackLst = safeLstat(targetPath);
    if (!fallbackLst || (!fallbackLst.isSymbolicLink() && fallbackLst.isFile())) {
      try {
        writeFileSync(targetPath, payload, { encoding: 'utf8', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    }
  }
  return false;
}

function readJsonRegularFileSafe(filePath, maxBytes = MAX_RUNTIME_SNAPSHOT_BYTES) {
  const lst = safeLstat(filePath);
  if (!lst) return { ok: false, reason: 'missing', data: null };
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', data: null };
  if (!lst.isFile()) return { ok: false, reason: 'not_file', data: null };
  if (lst.size > maxBytes) return { ok: false, reason: 'too_large', data: null };
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_shape', data: null };
    }
    return { ok: true, reason: '', data: parsed };
  } catch {
    return { ok: false, reason: 'corrupt_json', data: null };
  }
}

function capturePluginStamps(pluginRoot, watchFiles = DEFAULT_DRIFT_WATCH_FILES) {
  const list = Array.isArray(watchFiles) && watchFiles.length > 0 ? watchFiles : DEFAULT_DRIFT_WATCH_FILES;
  const stamps = {};
  for (const rel of list) {
    stamps[rel] = pluginRoot ? readFileStamp(join(pluginRoot, rel)) : 'missing';
  }
  return stamps;
}

function resolveSnapshotRootNorm(snap) {
  if (!snap || typeof snap !== 'object') return '';
  const rawRoot = String(snap.pluginRoot || '').trim();
  if (rawRoot) return normalizePluginRootPath(rawRoot);
  const rawNorm = String(snap.pluginRootNorm || '').trim();
  return rawNorm ? normalizePluginRootPath(rawNorm) : '';
}

export function writeMcpRuntimeSnapshot({
  pluginRoot,
  stateDir = '',
  runtimeDir = '',
  pid = process.pid,
  ppid = process.ppid,
  startedAt = '',
  driftMonitor = null,
  version = '',
  baseline = null,
  watchFiles = DEFAULT_DRIFT_WATCH_FILES,
} = {}) {
  const resolvedRoot = pluginRoot ? resolve(String(pluginRoot)) : '';
  if (!resolvedRoot) return { ok: false, path: '' };
  const snapshotPath = getMcpRuntimeSnapshotPath({ stateDir, runtimeDir, pid });

  let effectiveVersion = String(version || driftMonitor?.startedVersion || '').trim();
  let effectiveStamps =
    baseline?.stamps && typeof baseline.stamps === 'object'
      ? { ...baseline.stamps }
      : driftMonitor?.startedStamps && typeof driftMonitor.startedStamps === 'object'
        ? { ...driftMonitor.startedStamps }
        : null;
  let effectiveFingerprint = String(
    baseline?.fingerprint || driftMonitor?.startedFingerprint || '',
  ).trim();

  if (!effectiveVersion) {
    effectiveVersion = readPluginManifestVersion(resolvedRoot);
  }
  if (!effectiveStamps) {
    effectiveStamps = capturePluginStamps(resolvedRoot, watchFiles);
  }
  if (!effectiveFingerprint) {
    effectiveFingerprint = computeSnapshotFingerprint(effectiveVersion, effectiveStamps);
  }

  const record = {
    kind: 'mcp',
    pid: Number(pid),
    ppid: Number.isInteger(Number(ppid)) ? Number(ppid) : 0,
    startedAt: String(startedAt || new Date().toISOString()),
    pluginRoot: resolvedRoot,
    pluginRootNorm: normalizePluginRootPath(resolvedRoot),
    version: effectiveVersion,
    baseline: {
      version: effectiveVersion,
      fingerprint: effectiveFingerprint,
      stamps: effectiveStamps,
    },
  };

  const written = writeJsonAtomicSafe(snapshotPath, record);
  return { ok: written, path: snapshotPath, record: written ? record : null };
}

export function removeMcpRuntimeSnapshot({
  stateDir = '',
  runtimeDir = '',
  pid = process.pid,
} = {}) {
  try {
    const snapshotPath = getMcpRuntimeSnapshotPath({ stateDir, runtimeDir, pid });
    return unlinkRegularFileSafe(snapshotPath);
  } catch {
    return false;
  }
}

export function readMcpRuntimeSnapshots({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
  isProcessAlive = defaultIsProcessAlive,
  cleanupStale = true,
} = {}) {
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  if (!ensureSafeRuntimeDir(dir, { create: false })) {
    return { runtimeDir: dir, snapshots: [], cleanedFiles: [] };
  }

  const targetRootNorm = pluginRoot ? normalizePluginRootPath(pluginRoot) : '';
  const aliveFn = typeof isProcessAlive === 'function' ? isProcessAlive : defaultIsProcessAlive;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { runtimeDir: dir, snapshots: [], cleanedFiles: [] };
  }

  const snapshots = [];
  const cleanedFiles = [];

  for (const ent of entries) {
    const name = ent?.name || '';
    const match = MCP_SNAPSHOT_FILE_RE.exec(name);
    if (!match) continue;
    if (ent.isSymbolicLink && ent.isSymbolicLink()) continue;

    const fullPath = join(dir, name);
    const filePid = Number(match[1]);
    const readRes = readJsonRegularFileSafe(fullPath);

    if (!readRes.ok) {
      if (readRes.reason === 'symlink') continue;
      if (
        cleanupStale &&
        (readRes.reason === 'corrupt_json' || readRes.reason === 'invalid_shape') &&
        Number.isInteger(filePid) &&
        filePid > 0 &&
        !aliveFn(filePid)
      ) {
        if (unlinkRegularFileSafe(fullPath)) cleanedFiles.push(name);
      }
      continue;
    }

    const parsed = readRes.data;
    if (parsed.kind !== 'mcp') continue;
    const pid = Number(parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid !== filePid) {
      if (cleanupStale && Number.isInteger(filePid) && filePid > 0 && !aliveFn(filePid)) {
        if (unlinkRegularFileSafe(fullPath)) cleanedFiles.push(name);
      }
      continue;
    }

    const ppid = Number(parsed.ppid);
    const pidAlive = Boolean(aliveFn(pid));
    const orphanDeadParent = Number.isInteger(ppid) && ppid > 1 && !aliveFn(ppid);

    if (!pidAlive || orphanDeadParent) {
      if (cleanupStale && unlinkRegularFileSafe(fullPath)) {
        cleanedFiles.push(name);
      }
      continue;
    }

    const snapRootNorm = resolveSnapshotRootNorm(parsed);
    if (targetRootNorm) {
      if (!snapRootNorm || snapRootNorm !== targetRootNorm) {
        continue;
      }
    }

    snapshots.push({
      ...parsed,
      pid,
      ppid: Number.isInteger(ppid) ? ppid : 0,
      pluginRootNorm: snapRootNorm,
      fileName: name,
    });
  }

  snapshots.sort((a, b) => a.pid - b.pid);
  return { runtimeDir: dir, snapshots, cleanedFiles };
}

export function detectMcpRuntimeDrift({
  pluginRoot,
  stateDir = '',
  runtimeDir = '',
  watchFiles = DEFAULT_DRIFT_WATCH_FILES,
  currentVersion = '',
  currentStamps = null,
  currentFingerprint = '',
  isProcessAlive = defaultIsProcessAlive,
  cleanupStale = true,
} = {}) {
  const resolvedRoot = pluginRoot ? resolve(String(pluginRoot)) : '';
  const diskVersion = String(currentVersion || readPluginManifestVersion(resolvedRoot) || '').trim();
  const { snapshots, cleanedFiles } = readMcpRuntimeSnapshots({
    pluginRoot: resolvedRoot,
    stateDir,
    runtimeDir,
    isProcessAlive,
    cleanupStale,
  });

  if (snapshots.length === 0) {
    return {
      drifted: false,
      versionChanged: false,
      filesChanged: false,
      driftReason: '',
      driftSummary: '',
      startedVersion: '',
      currentVersion: diskVersion,
      diskVersion,
      changedFiles: [],
      stalePids: [],
      activePids: [],
      activeCount: 0,
      staleCount: 0,
      startedFingerprint: '',
      diskFingerprint: String(currentFingerprint || ''),
      cleanedFiles,
    };
  }

  const watchList = [...new Set(['plugin.json', ...(Array.isArray(watchFiles) ? watchFiles : DEFAULT_DRIFT_WATCH_FILES)])].filter(Boolean);
  const diskStamps =
    currentStamps && typeof currentStamps === 'object'
      ? currentStamps
      : capturePluginStamps(resolvedRoot, watchList);
  const diskFingerprint = String(
    currentFingerprint || computeSnapshotFingerprint(diskVersion, diskStamps),
  ).trim();

  const activePids = snapshots.map((s) => s.pid);
  const staleSnapshots = [];
  const stalePids = [];
  const changedSet = new Set();
  let anyVersionChanged = false;
  let anyFilesChanged = false;

  for (const snap of snapshots) {
    const snapVersion = String(snap.baseline?.version || snap.version || '').trim();
    const snapStamps =
      snap.baseline?.stamps && typeof snap.baseline.stamps === 'object'
        ? snap.baseline.stamps
        : null;
    const snapFingerprint = String(snap.baseline?.fingerprint || '').trim();

    const snapChangedFiles = [];
    if (snapStamps) {
      const keysToCheck = new Set([
        ...watchList.filter((rel) => Object.prototype.hasOwnProperty.call(snapStamps, rel)),
        ...Object.keys(snapStamps),
      ]);
      for (const rel of keysToCheck) {
        const prevStamp = snapStamps[rel];
        const curStamp =
          Object.prototype.hasOwnProperty.call(diskStamps, rel)
            ? diskStamps[rel]
            : resolvedRoot
              ? readFileStamp(join(resolvedRoot, rel))
              : 'missing';
        if (prevStamp !== curStamp) {
          snapChangedFiles.push(rel);
        }
      }
    }

    const verChanged = Boolean(snapVersion && diskVersion && snapVersion !== diskVersion);
    const fpChanged = Boolean(!snapStamps && snapFingerprint && diskFingerprint && snapFingerprint !== diskFingerprint);
    const filesChanged = snapChangedFiles.length > 0;
    const snapDrifted = verChanged || filesChanged || fpChanged;

    if (snapDrifted) {
      staleSnapshots.push({
        snap,
        snapVersion,
        snapFingerprint,
        verChanged,
        filesChanged,
      });
      stalePids.push(snap.pid);
      if (verChanged) anyVersionChanged = true;
      if (filesChanged) anyFilesChanged = true;
      for (const rel of snapChangedFiles) {
        changedSet.add(rel);
      }
      if (verChanged && !changedSet.has('plugin.json')) {
        changedSet.add('plugin.json');
      }
    }
  }

  const orderedChanged = [];
  for (const rel of watchList) {
    if (changedSet.has(rel)) orderedChanged.push(rel);
  }
  for (const rel of changedSet) {
    if (!orderedChanged.includes(rel)) orderedChanged.push(rel);
  }

  const drifted = stalePids.length > 0;
  let startedVersion = '';
  let startedFingerprint = '';
  if (drifted) {
    const versionLagging = staleSnapshots.find((item) => item.verChanged && item.snapVersion);
    const chosen = versionLagging || staleSnapshots[0];
    startedVersion = chosen?.snapVersion || '';
    startedFingerprint = chosen?.snapFingerprint || '';
  } else {
    startedVersion = String(snapshots[0]?.baseline?.version || snapshots[0]?.version || diskVersion || '').trim();
    startedFingerprint = String(snapshots[0]?.baseline?.fingerprint || diskFingerprint || '').trim();
  }

  let driftReason = '';
  if (drifted) {
    if (anyVersionChanged && orderedChanged.some((f) => f !== 'plugin.json')) {
      driftReason = 'mcp_version_and_modules_changed';
    } else if (anyVersionChanged) {
      driftReason = 'mcp_version_changed';
    } else {
      driftReason = 'mcp_modules_changed';
    }
  }

  let driftSummary = '';
  if (drifted) {
    const parts = [];
    if (anyVersionChanged && startedVersion && diskVersion && startedVersion !== diskVersion) {
      parts.push(`MCP v${startedVersion} -> v${diskVersion}`);
    }
    const moduleFiles = orderedChanged.filter((f) => f !== 'plugin.json');
    const previewList = moduleFiles.length > 0 ? moduleFiles : orderedChanged;
    const filesPreview = formatChangedFilesPreview(previewList, 2);
    if (filesPreview) {
      parts.push(filesPreview);
    }
    driftSummary = parts.join('; ');
  }

  return {
    drifted,
    versionChanged: anyVersionChanged,
    filesChanged: anyFilesChanged,
    driftReason,
    driftSummary,
    startedVersion,
    currentVersion: diskVersion,
    diskVersion,
    changedFiles: orderedChanged,
    stalePids,
    activePids,
    activeCount: activePids.length,
    staleCount: stalePids.length,
    startedFingerprint,
    diskFingerprint,
    cleanedFiles,
  };
}

export function readPendingReload({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
} = {}) {
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  if (!ensureSafeRuntimeDir(dir, { create: false })) return null;
  const pendingPath = join(dir, 'pending-reload.json');
  const readRes = readJsonRegularFileSafe(pendingPath);
  if (!readRes.ok || !readRes.data) return null;
  const data = readRes.data;
  if (data.kind && data.kind !== 'pending_reload') return null;

  const targetRootNorm = pluginRoot ? normalizePluginRootPath(pluginRoot) : '';
  const recordRootNorm = resolveSnapshotRootNorm(data);
  if (targetRootNorm && (!recordRootNorm || recordRootNorm !== targetRootNorm)) {
    return null;
  }

  const staleMcpPids = Array.isArray(data.staleMcpPids)
    ? [...new Set(data.staleMcpPids.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0))]
    : [];

  return {
    kind: 'pending_reload',
    pluginRoot: String(data.pluginRoot || ''),
    pluginRootNorm: recordRootNorm,
    fromVersion: String(data.fromVersion || '').trim(),
    toVersion: String(data.toVersion || '').trim(),
    fromCommit: String(data.fromCommit || '').trim(),
    toCommit: String(data.toCommit || '').trim(),
    previousBranch: String(data.previousBranch || '').trim(),
    currentBranch: String(data.currentBranch || '').trim(),
    codeChanged: Boolean(data.codeChanged),
    appliedAt: String(data.appliedAt || '').trim(),
    appliedByPid: Number.isInteger(Number(data.appliedByPid)) ? Number(data.appliedByPid) : 0,
    appliedByPpid: Number.isInteger(Number(data.appliedByPpid)) ? Number(data.appliedByPpid) : 0,
    staleMcpPids,
  };
}

export function writePendingReload({
  pluginRoot,
  stateDir = '',
  runtimeDir = '',
  fromVersion = '',
  toVersion = '',
  fromCommit = '',
  toCommit = '',
  previousBranch = '',
  currentBranch = '',
  codeChanged = true,
  appliedAt = '',
  appliedByPid = process.pid,
  appliedByPpid = process.ppid,
  staleMcpPids = null,
  isProcessAlive = defaultIsProcessAlive,
  watchFiles = DEFAULT_DRIFT_WATCH_FILES,
} = {}) {
  const resolvedRoot = pluginRoot ? resolve(String(pluginRoot)) : '';
  if (!resolvedRoot) return { ok: false, path: '', record: null };

  const aliveFn = typeof isProcessAlive === 'function' ? isProcessAlive : defaultIsProcessAlive;
  const existing = readPendingReload({ pluginRoot: resolvedRoot, stateDir, runtimeDir });
  const existingPids = Array.isArray(existing?.staleMcpPids)
    ? existing.staleMcpPids.filter((pid) => aliveFn(pid))
    : [];

  let capturedPids = [];
  if (Array.isArray(staleMcpPids)) {
    capturedPids = staleMcpPids
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0 && aliveFn(n));
  } else {
    const mcpProbe = detectMcpRuntimeDrift({
      pluginRoot: resolvedRoot,
      stateDir,
      runtimeDir,
      watchFiles,
      currentVersion: toVersion || readPluginManifestVersion(resolvedRoot),
      isProcessAlive: aliveFn,
      cleanupStale: true,
    });
    capturedPids = mcpProbe.stalePids;
  }

  const mergedPids = [...new Set([...existingPids, ...capturedPids])].sort((a, b) => a - b);
  const resolvedFromVer = String(
    (existing && existing.fromVersion && existingPids.length > 0 ? existing.fromVersion : '') ||
      fromVersion ||
      '',
  ).trim();

  const record = {
    kind: 'pending_reload',
    pluginRoot: resolvedRoot,
    pluginRootNorm: normalizePluginRootPath(resolvedRoot),
    fromVersion: resolvedFromVer,
    toVersion: String(toVersion || resolvedFromVer || '').trim(),
    fromCommit: String(fromCommit || '').trim(),
    toCommit: String(toCommit || '').trim(),
    previousBranch: String(previousBranch || '').trim(),
    currentBranch: String(currentBranch || '').trim(),
    codeChanged: Boolean(codeChanged),
    appliedAt: String(appliedAt || new Date().toISOString()),
    appliedByPid: Number.isInteger(Number(appliedByPid)) ? Number(appliedByPid) : 0,
    appliedByPpid: Number.isInteger(Number(appliedByPpid)) ? Number(appliedByPpid) : 0,
    staleMcpPids: mergedPids,
  };

  const pendingPath = getPendingReloadPath({ stateDir, runtimeDir });
  const written = writeJsonAtomicSafe(pendingPath, record);
  return { ok: written, path: pendingPath, record: written ? record : null };
}

export function clearPendingReload({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
  force = false,
} = {}) {
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  if (!ensureSafeRuntimeDir(dir, { create: false })) return false;
  const pendingPath = join(dir, 'pending-reload.json');
  const lst = safeLstat(pendingPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  if (!force && pluginRoot) {
    const targetRootNorm = normalizePluginRootPath(pluginRoot);
    const readRes = readJsonRegularFileSafe(pendingPath);
    if (readRes.ok && readRes.data) {
      const recordRootNorm = resolveSnapshotRootNorm(readRes.data);
      if (targetRootNorm && recordRootNorm && recordRootNorm !== targetRootNorm) {
        return false;
      }
    }
  }
  return unlinkRegularFileSafe(pendingPath);
}

function resolveCurrentVersionForDrift(sidecarDrift, mcpDrift, pending, appliedUpdate) {
  return String(
    sidecarDrift?.diskVersion ||
      mcpDrift?.currentVersion ||
      pending?.toVersion ||
      appliedUpdate?.currentVersion ||
      sidecarDrift?.startedVersion ||
      '',
  ).trim();
}

export function evaluatePluginDriftState({
  pluginRoot,
  stateDir = '',
  runtimeDir = '',
  driftMonitor = null,
  sidecarDrift: providedSidecarDrift = null,
  force = false,
  appliedUpdate = null,
  isProcessAlive = defaultIsProcessAlive,
  nowFn = Date.now,
  currentPid = process.pid,
  pendingReloadTtlMs = DEFAULT_PENDING_RELOAD_TTL_MS,
  watchFiles = DEFAULT_DRIFT_WATCH_FILES,
} = {}) {
  const resolvedRoot = pluginRoot ? resolve(String(pluginRoot)) : '';
  const aliveFn = typeof isProcessAlive === 'function' ? isProcessAlive : defaultIsProcessAlive;
  const rawNow = typeof nowFn === 'function' ? Number(nowFn()) : NaN;
  const now = Number.isFinite(rawNow) ? rawNow : Date.now();

  const sidecarDrift =
    providedSidecarDrift ||
    (driftMonitor
      ? driftMonitor.check({ force })
      : createDriftMonitor({ pluginRoot: resolvedRoot, files: watchFiles, throttleMs: 0, nowFn }).check({
          force: true,
        }));

  const currentStamps =
    sidecarDrift?.currentStamps ||
    (typeof driftMonitor?.getLastCurrentStamps === 'function'
      ? driftMonitor.getLastCurrentStamps()
      : null);

  const mcpDrift = detectMcpRuntimeDrift({
    pluginRoot: resolvedRoot,
    stateDir,
    runtimeDir,
    watchFiles: driftMonitor?.watchFiles || watchFiles,
    currentVersion: sidecarDrift.diskVersion,
    currentStamps,
    currentFingerprint: sidecarDrift.diskFingerprint,
    isProcessAlive: aliveFn,
    cleanupStale: true,
  });

  let pending = readPendingReload({
    pluginRoot: resolvedRoot,
    stateDir,
    runtimeDir,
  });

  if (pending) {
    const pendingStalePids = Array.isArray(pending.staleMcpPids) ? pending.staleMcpPids : [];
    const livingPendingStalePids = pendingStalePids.filter((pid) => aliveFn(pid));
    const sidecarAligned = !sidecarDrift.drifted && !appliedUpdate;
    const mcpAligned = !mcpDrift.drifted && livingPendingStalePids.length === 0;

    let shouldClearPending = false;
    if (sidecarAligned && mcpAligned) {
      if (pendingStalePids.length > 0) {
        shouldClearPending = true;
      } else if (mcpDrift.activeCount > 0) {
        shouldClearPending = true;
      } else if (
        Number.isInteger(pending.appliedByPpid) &&
        pending.appliedByPpid > 1 &&
        !aliveFn(pending.appliedByPpid)
      ) {
        shouldClearPending = true;
      } else if (
        !pending.codeChanged &&
        pending.fromVersion &&
        pending.fromVersion === pending.toVersion &&
        pending.appliedByPid > 0 &&
        pending.appliedByPid !== currentPid
      ) {
        shouldClearPending = true;
      } else {
        const appliedAtMs = Date.parse(pending.appliedAt || '');
        const ttl = Number.isFinite(Number(pendingReloadTtlMs))
          ? Math.max(0, Number(pendingReloadTtlMs))
          : DEFAULT_PENDING_RELOAD_TTL_MS;
        if (Number.isFinite(appliedAtMs) && now >= appliedAtMs && now - appliedAtMs >= ttl) {
          shouldClearPending = true;
        }
      }
    }

    if (shouldClearPending) {
      clearPendingReload({ pluginRoot: resolvedRoot, stateDir, runtimeDir });
      pending = null;
    }
  }

  const sidecarHasDrift = Boolean(sidecarDrift.drifted || appliedUpdate);
  const mcpHasDrift = Boolean(mcpDrift.drifted);
  const pendingActive = Boolean(pending);

  let driftSource = 'none';
  if (sidecarHasDrift && mcpHasDrift) {
    driftSource = 'both';
  } else if (sidecarHasDrift) {
    driftSource = 'sidecar';
  } else if (mcpHasDrift) {
    driftSource = 'mcp';
  } else if (pendingActive) {
    driftSource = 'pending_reload';
  }

  const versionDrifted = driftSource !== 'none';
  const diskVersion = resolveCurrentVersionForDrift(sidecarDrift, mcpDrift, pending, appliedUpdate);
  const sidecarStartedVersion = String(sidecarDrift.startedVersion || '').trim();

  let startedVersion = sidecarStartedVersion;
  if (driftSource === 'mcp') {
    startedVersion = mcpDrift.startedVersion || sidecarStartedVersion;
  } else if (driftSource === 'pending_reload') {
    startedVersion = pending?.fromVersion || sidecarStartedVersion;
  } else if (
    driftSource === 'both' &&
    sidecarStartedVersion === diskVersion &&
    mcpDrift.startedVersion
  ) {
    startedVersion = mcpDrift.startedVersion;
  }

  const mergedFiles = [];
  for (const rel of sidecarDrift.changedFiles || []) {
    if (rel && !mergedFiles.includes(rel)) mergedFiles.push(rel);
  }
  for (const rel of mcpDrift.changedFiles || []) {
    if (rel && !mergedFiles.includes(rel)) mergedFiles.push(rel);
  }

  const branchTransition =
    appliedUpdate?.previousBranch &&
    appliedUpdate?.currentBranch &&
    appliedUpdate.previousBranch !== appliedUpdate.currentBranch
      ? `${appliedUpdate.previousBranch} -> ${appliedUpdate.currentBranch}`
      : pending?.previousBranch &&
          pending?.currentBranch &&
          pending.previousBranch !== pending.currentBranch
        ? `${pending.previousBranch} -> ${pending.currentBranch}`
        : '';

  let driftReason = '';
  if (sidecarDrift.drifted) {
    driftReason = sidecarDrift.driftReason;
  } else if (appliedUpdate) {
    driftReason = 'applied_update';
  } else if (mcpDrift.drifted) {
    driftReason = mcpDrift.driftReason;
  } else if (pendingActive) {
    driftReason = 'pending_reload';
  }

  let driftSummary = '';
  if (sidecarDrift.drifted) {
    driftSummary = sidecarDrift.driftSummary;
    if (mcpDrift.drifted && mcpDrift.driftSummary && mcpDrift.driftSummary !== sidecarDrift.driftSummary) {
      driftSummary = `${sidecarDrift.driftSummary}; ${mcpDrift.driftSummary}`;
    }
  } else if (appliedUpdate) {
    driftSummary = branchTransition || (appliedUpdate.currentVersion ? `v${appliedUpdate.currentVersion}` : '');
  } else if (mcpDrift.drifted) {
    driftSummary = mcpDrift.driftSummary;
  } else if (pendingActive) {
    const parts = [];
    if (pending.fromVersion && pending.toVersion && pending.fromVersion !== pending.toVersion) {
      parts.push(`v${pending.fromVersion} -> v${pending.toVersion}`);
    } else if (pending.toVersion) {
      parts.push(`v${pending.toVersion}`);
    }
    if (branchTransition) parts.push(branchTransition);
    driftSummary = parts.join('; ');
  }

  const pendingPayload = pending
    ? {
        fromVersion: pending.fromVersion,
        toVersion: pending.toVersion,
        fromCommit: pending.fromCommit,
        toCommit: pending.toCommit,
        previousBranch: pending.previousBranch,
        currentBranch: pending.currentBranch,
        appliedAt: pending.appliedAt,
        codeChanged: pending.codeChanged,
        staleMcpPidsCount: pending.staleMcpPids.length,
      }
    : null;

  return {
    versionDrifted,
    driftSource,
    driftReason,
    driftSummary,
    startedVersion,
    sidecarStartedVersion,
    diskVersion,
    currentVersion: diskVersion,
    changedFiles: mergedFiles,
    diskFingerprint: String(sidecarDrift.diskFingerprint || mcpDrift.diskFingerprint || ''),
    checkedAt: Number(sidecarDrift.checkedAt) || now,
    sidecarDrift,
    mcpDrift: {
      drifted: mcpDrift.drifted,
      startedVersion: mcpDrift.startedVersion,
      currentVersion: mcpDrift.currentVersion,
      changedFiles: [...mcpDrift.changedFiles],
      stalePids: [...mcpDrift.stalePids],
      activePids: [...mcpDrift.activePids],
      activeCount: mcpDrift.activeCount,
      staleCount: mcpDrift.staleCount,
      startedFingerprint: mcpDrift.startedFingerprint,
      diskFingerprint: mcpDrift.diskFingerprint,
    },
    pendingReload: pendingPayload,
  };
}
