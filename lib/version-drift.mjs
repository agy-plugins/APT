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
import { uptime } from 'node:os';
import { basename, dirname, join, resolve, win32 as win32Path } from 'node:path';
import { getStateDir } from './ls-client.mjs';

export const DEFAULT_PENDING_RELOAD_TTL_MS = 15 * 60 * 1000;
const MCP_SNAPSHOT_SUPPORT_VERSION = '2.1.1';
const BOOT_TIME_SKEW_GRACE_MS = 5000;
const MAX_RUNTIME_SNAPSHOT_BYTES = 512 * 1024;
const MCP_SNAPSHOT_FILE_RE = /^mcp-(\d+)\.json$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ATOMIC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export const DEFAULT_DRIFT_WATCH_FILES = [
  'plugin.json',
  'sidecars/threads/main.mjs',
  'sidecars/threads/app.js',
  'sidecars/threads/index.html',
  'sidecars/threads/theme.css',
  'sidecars/threads/package.json',
  'sidecars/threads/sidecar.json',
  'mcp/server.mjs',
  'lib/db.mjs',
  'lib/sqlite-migration.mjs',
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
  'lib/engines/claude-engine.mjs',
  'lib/engines/claude-client.mjs',
  'lib/engines/claude-events.mjs',
  'lib/engines/claude-external-sessions.mjs',
  'lib/engines/claude-ssh.mjs',
  'lib/engines/claude-ssh-packer.mjs',
  'lib/engines/claude-ssh-mirror.mjs',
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
  if (!targetPath) return null;
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function safeRealpath(targetPath) {
  if (!targetPath) return '';
  try {
    return realpathSync(targetPath);
  } catch {
    return '';
  }
}

function parseSemver(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
  };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function supportsMcpRuntimeSnapshotVersion(version) {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  return compareSemver(version, MCP_SNAPSHOT_SUPPORT_VERSION) >= 0;
}

function decodePluginRootFileUri(raw) {
  const s = String(raw || '').trim();
  if (!/^file:/i.test(s)) return s;
  if (CONTROL_CHAR_RE.test(s) || /[?#]/.test(s)) return '';
  let stripped = '';
  if (/^file:\/\/localhost(?=\/|$)/i.test(s)) {
    stripped = s.slice('file://localhost'.length);
  } else if (/^file:\/\//i.test(s)) {
    stripped = s.slice('file://'.length);
  } else {
    return '';
  }
  if (!stripped || stripped === '/') return '';
  let decoded = '';
  try {
    decoded = decodeURIComponent(stripped);
  } catch {
    return '';
  }
  if (!decoded || CONTROL_CHAR_RE.test(decoded) || decoded.includes('\u00b7')) {
    return '';
  }
  if (/^\/[A-Za-z]:/.test(decoded)) {
    decoded = decoded.slice(1);
  }
  if (!decoded.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(decoded)) {
    return '';
  }
  return decoded;
}

function stripWindowsExtendedPathPrefix(p) {
  const s = String(p || '');
  if (/^\\\\\?\\UNC\\/i.test(s)) {
    return `\\\\${s.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (/^\/\/\?\/UNC\//i.test(s)) {
    return `//${s.slice('//?/UNC/'.length)}`;
  }
  if (/^\\\\\?\\[A-Za-z]:(?:[\\/]|$)/.test(s)) {
    return s.slice('\\\\?\\'.length);
  }
  if (/^\/\/\?\/[A-Za-z]:(?:[\\/]|$)/.test(s)) {
    return s.slice('//?/'.length);
  }
  return s;
}

function isWindowsPathCandidate(p) {
  return /^[A-Za-z]:(?:[\\/]|$)|^\\\\[^\\]|^\/\/[^/]/.test(p);
}

export function normalizePluginRootPath(pluginRoot) {
  const raw = String(pluginRoot || '').trim();
  if (!raw || CONTROL_CHAR_RE.test(raw)) return '';
  const decoded = decodePluginRootFileUri(raw);
  if (!decoded) return '';

  const preStripped = stripWindowsExtendedPathPrefix(decoded);
  const winStyle = process.platform === 'win32' || isWindowsPathCandidate(preStripped);
  let resolved = winStyle && process.platform !== 'win32' ? win32Path.resolve(preStripped) : resolve(preStripped);
  if (process.platform === 'win32' || !winStyle) {
    const real = safeRealpath(resolved);
    if (real) resolved = real;
  }

  const stripped = stripWindowsExtendedPathPrefix(resolved);
  const isUnc = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]/.test(stripped);
  const body = isUnc ? stripped.slice(2) : stripped;
  let normalized = `${isUnc ? '//' : ''}${body.replace(/[\\/]+/g, '/')}`;
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return winStyle ? normalized.toLowerCase() : normalized;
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

export function resolveSystemBootTimeMs({
  nowMs = Date.now(),
  bootTimeMs = undefined,
  uptimeSec = undefined,
} = {}) {
  if (bootTimeMs !== undefined && bootTimeMs !== null && Number.isFinite(Number(bootTimeMs))) {
    return Number(bootTimeMs);
  }
  const rawUptime =
    uptimeSec !== undefined && uptimeSec !== null && Number.isFinite(Number(uptimeSec))
      ? Number(uptimeSec)
      : uptime();
  const safeUptimeSec = Number.isFinite(rawUptime) ? Math.max(0, rawUptime) : 0;
  return Number(nowMs) - safeUptimeSec * 1000;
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

function isNormalizedEqualOrDescendant(childReal, parentReal) {
  const normChild = normalizePluginRootPath(childReal);
  const normParent = normalizePluginRootPath(parentReal);
  if (!normChild || !normParent) return false;
  if (normChild === normParent) return true;
  const prefix = normParent.endsWith('/') ? normParent : `${normParent}/`;
  return normChild.startsWith(prefix);
}

function validateSafeRuntimeDir(dirPath, { stateDir = '', create = false } = {}) {
  const rawTarget = String(dirPath || '').trim();
  if (!rawTarget) return { ok: false, realRuntimeDir: '', realParentDir: '' };
  const resolvedTarget = resolve(rawTarget);
  const resolvedParent = String(stateDir || '').trim()
    ? resolve(String(stateDir).trim())
    : dirname(resolvedTarget);

  let parentLst = safeLstat(resolvedParent);
  if (!parentLst) {
    if (!create) return { ok: false, realRuntimeDir: '', realParentDir: '' };
    try {
      mkdirSync(resolvedParent, { recursive: true });
    } catch {
      return { ok: false, realRuntimeDir: '', realParentDir: '' };
    }
    parentLst = safeLstat(resolvedParent);
  }
  if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) {
    return { ok: false, realRuntimeDir: '', realParentDir: '' };
  }
  const realParent = safeRealpath(resolvedParent);
  if (!realParent) {
    return { ok: false, realRuntimeDir: '', realParentDir: '' };
  }

  const relRuntime =
    normalizePluginRootPath(resolvedTarget) === normalizePluginRootPath(resolvedParent)
      ? ''
      : basename(resolvedTarget);
  const targetInRealParent = relRuntime ? join(realParent, relRuntime) : realParent;
  const candidatePath =
    dirname(resolvedTarget) &&
    normalizePluginRootPath(dirname(resolvedTarget)) === normalizePluginRootPath(resolvedParent)
      ? targetInRealParent
      : resolvedTarget;

  let rtLst = safeLstat(candidatePath);
  if (!rtLst) {
    if (!create) return { ok: false, realRuntimeDir: '', realParentDir: realParent };
    try {
      mkdirSync(candidatePath, { recursive: true });
    } catch {
      return { ok: false, realRuntimeDir: '', realParentDir: realParent };
    }
    rtLst = safeLstat(candidatePath);
  }
  if (!rtLst || rtLst.isSymbolicLink() || !rtLst.isDirectory()) {
    return { ok: false, realRuntimeDir: '', realParentDir: realParent };
  }
  const realRuntime = safeRealpath(candidatePath);
  if (!realRuntime || !isNormalizedEqualOrDescendant(realRuntime, realParent)) {
    return { ok: false, realRuntimeDir: '', realParentDir: realParent };
  }
  return { ok: true, realRuntimeDir: realRuntime, realParentDir: realParent };
}

function unlinkRegularFileSafe(filePath, expectedDir = '') {
  const lst = safeLstat(filePath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  if (expectedDir) {
    const realFile = safeRealpath(filePath);
    if (!realFile || !isNormalizedEqualOrDescendant(realFile, expectedDir)) {
      return false;
    }
  }
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function sleepSyncBrief(ms) {
  try {
    Atomics.wait(ATOMIC_SLEEP_BUF, 0, 0, ms);
  } catch {
    // Fallback if Atomics.wait is unavailable
  }
}

function writeJsonAtomicSafe(targetPath, data, { stateDir = '' } = {}) {
  const parentDir = dirname(targetPath);
  const dirCheck = validateSafeRuntimeDir(parentDir, { stateDir, create: true });
  if (!dirCheck.ok || !dirCheck.realRuntimeDir) {
    return false;
  }
  const safeTarget = join(dirCheck.realRuntimeDir, basename(targetPath));
  const existingLst = safeLstat(safeTarget);
  if (existingLst && (existingLst.isSymbolicLink() || !existingLst.isFile())) {
    return false;
  }
  if (existingLst) {
    const realExisting = safeRealpath(safeTarget);
    if (!realExisting || !isNormalizedEqualOrDescendant(realExisting, dirCheck.realRuntimeDir)) {
      return false;
    }
  }

  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const nonce = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  const tmpPath = join(dirCheck.realRuntimeDir, `${basename(safeTarget)}.${nonce}.tmp`);
  try {
    writeFileSync(tmpPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch {
    return false;
  }

  const retryDelays = [0, 4, 8, 12, 16];
  for (let attempt = 0; attempt < retryDelays.length; attempt++) {
    if (retryDelays[attempt] > 0) {
      sleepSyncBrief(retryDelays[attempt]);
    }
    const preRenameLst = safeLstat(safeTarget);
    if (preRenameLst && (preRenameLst.isSymbolicLink() || !preRenameLst.isFile())) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure
      }
      return false;
    }
    try {
      renameSync(tmpPath, safeTarget);
      return true;
    } catch (err) {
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
  return false;
}

function readJsonRegularFileSafe(filePath, { expectedDir = '', maxBytes = MAX_RUNTIME_SNAPSHOT_BYTES } = {}) {
  const lst = safeLstat(filePath);
  if (!lst) return { ok: false, reason: 'missing', data: null };
  if (lst.isSymbolicLink()) return { ok: false, reason: 'symlink', data: null };
  if (!lst.isFile()) return { ok: false, reason: 'not_file', data: null };
  if (lst.size > maxBytes) return { ok: false, reason: 'too_large', data: null };
  if (expectedDir) {
    const realFile = safeRealpath(filePath);
    if (!realFile || !isNormalizedEqualOrDescendant(realFile, expectedDir)) {
      return { ok: false, reason: 'symlink', data: null };
    }
  }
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

  const written = writeJsonAtomicSafe(snapshotPath, record, { stateDir });
  return { ok: written, path: snapshotPath, record: written ? record : null };
}

export function removeMcpRuntimeSnapshot({
  stateDir = '',
  runtimeDir = '',
  pid = process.pid,
} = {}) {
  try {
    const dir = resolveRuntimeDir({ stateDir, runtimeDir });
    const dirCheck = validateSafeRuntimeDir(dir, { stateDir, create: false });
    if (!dirCheck.ok || !dirCheck.realRuntimeDir) return false;
    const safePid = Number(pid);
    if (!Number.isInteger(safePid) || safePid <= 0) return false;
    const snapshotPath = join(dirCheck.realRuntimeDir, `mcp-${safePid}.json`);
    return unlinkRegularFileSafe(snapshotPath, dirCheck.realRuntimeDir);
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
  nowFn = Date.now,
  bootTimeMs = undefined,
  uptimeSec = undefined,
} = {}) {
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  const dirCheck = validateSafeRuntimeDir(dir, { stateDir, create: false });
  if (!dirCheck.ok || !dirCheck.realRuntimeDir) {
    return { runtimeDir: dir, snapshots: [], cleanedFiles: [] };
  }
  const safeDir = dirCheck.realRuntimeDir;

  const targetRootNorm = pluginRoot ? normalizePluginRootPath(pluginRoot) : '';
  const aliveFn = typeof isProcessAlive === 'function' ? isProcessAlive : defaultIsProcessAlive;
  const rawNow = typeof nowFn === 'function' ? Number(nowFn()) : NaN;
  const nowMs = Number.isFinite(rawNow) ? rawNow : Date.now();
  const effectiveBootTimeMs = resolveSystemBootTimeMs({ nowMs, bootTimeMs, uptimeSec });

  let entries = [];
  try {
    entries = readdirSync(safeDir, { withFileTypes: true });
  } catch {
    return { runtimeDir: safeDir, snapshots: [], cleanedFiles: [] };
  }

  const snapshots = [];
  const cleanedFiles = [];

  for (const ent of entries) {
    const name = ent?.name || '';
    const match = MCP_SNAPSHOT_FILE_RE.exec(name);
    if (!match) continue;
    if (ent.isSymbolicLink && ent.isSymbolicLink()) continue;

    const fullPath = join(safeDir, name);
    const filePid = Number(match[1]);
    const readRes = readJsonRegularFileSafe(fullPath, { expectedDir: safeDir });

    if (!readRes.ok) {
      if (readRes.reason === 'symlink') continue;
      if (
        cleanupStale &&
        (readRes.reason === 'corrupt_json' || readRes.reason === 'invalid_shape') &&
        Number.isInteger(filePid) &&
        filePid > 0 &&
        !aliveFn(filePid)
      ) {
        if (unlinkRegularFileSafe(fullPath, safeDir)) cleanedFiles.push(name);
      }
      continue;
    }

    const parsed = readRes.data;
    if (parsed.kind !== 'mcp') continue;
    const pid = Number(parsed.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid !== filePid) {
      if (cleanupStale && Number.isInteger(filePid) && filePid > 0 && !aliveFn(filePid)) {
        if (unlinkRegularFileSafe(fullPath, safeDir)) cleanedFiles.push(name);
      }
      continue;
    }

    const ppid = Number(parsed.ppid);
    const pidAlive = Boolean(aliveFn(pid));
    const startedAtMs = Date.parse(parsed.startedAt || '');
    const staleFromPreviousBoot = Boolean(
      Number.isFinite(startedAtMs) &&
        Number.isFinite(effectiveBootTimeMs) &&
        startedAtMs < effectiveBootTimeMs - BOOT_TIME_SKEW_GRACE_MS,
    );

    if (!pidAlive || staleFromPreviousBoot) {
      if (cleanupStale && unlinkRegularFileSafe(fullPath, safeDir)) {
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

  snapshots.sort((a, b) => {
    const ta = Date.parse(a.startedAt || '');
    const tb = Date.parse(b.startedAt || '');
    const va = Number.isFinite(ta) ? ta : Number.MAX_SAFE_INTEGER;
    const vb = Number.isFinite(tb) ? tb : Number.MAX_SAFE_INTEGER;
    if (va !== vb) return va - vb;
    return a.pid - b.pid;
  });
  return { runtimeDir: safeDir, snapshots, cleanedFiles };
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
  nowFn = Date.now,
  bootTimeMs = undefined,
  uptimeSec = undefined,
} = {}) {
  const resolvedRoot = pluginRoot ? resolve(String(pluginRoot)) : '';
  const diskVersion = String(currentVersion || readPluginManifestVersion(resolvedRoot) || '').trim();
  const { snapshots, cleanedFiles } = readMcpRuntimeSnapshots({
    pluginRoot: resolvedRoot,
    stateDir,
    runtimeDir,
    isProcessAlive,
    cleanupStale,
    nowFn,
    bootTimeMs,
    uptimeSec,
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
  const dirCheck = validateSafeRuntimeDir(dir, { stateDir, create: false });
  if (!dirCheck.ok || !dirCheck.realRuntimeDir) return null;
  const safeDir = dirCheck.realRuntimeDir;
  const pendingPath = join(safeDir, 'pending-reload.json');
  const readRes = readJsonRegularFileSafe(pendingPath, { expectedDir: safeDir });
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
  const rawHotPid = Number(data.hotRestartedPid);
  const rawActiveAtApply = Number(data.activeMcpCountAtApply);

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
    hotRestartedPid: Number.isInteger(rawHotPid) && rawHotPid > 0 ? rawHotPid : 0,
    activeMcpCountAtApply:
      Number.isInteger(rawActiveAtApply) && rawActiveAtApply >= 0 ? rawActiveAtApply : staleMcpPids.length,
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
  activeMcpCountAtApply = undefined,
  isProcessAlive = defaultIsProcessAlive,
  watchFiles = DEFAULT_DRIFT_WATCH_FILES,
  nowFn = Date.now,
  bootTimeMs = undefined,
  uptimeSec = undefined,
} = {}) {
  const resolvedRoot = pluginRoot ? resolve(String(pluginRoot)) : '';
  if (!resolvedRoot) return { ok: false, path: '', record: null };

  const aliveFn = typeof isProcessAlive === 'function' ? isProcessAlive : defaultIsProcessAlive;
  const existing = readPendingReload({ pluginRoot: resolvedRoot, stateDir, runtimeDir });
  const existingPids = Array.isArray(existing?.staleMcpPids)
    ? existing.staleMcpPids.filter((pid) => aliveFn(pid))
    : [];

  let capturedPids = [];
  let detectedActiveCount = 0;
  if (Array.isArray(staleMcpPids)) {
    capturedPids = staleMcpPids
      .map((n) => Number(n))
      .filter((n) => Number.isInteger(n) && n > 0 && aliveFn(n));
    if (activeMcpCountAtApply !== undefined && Number.isInteger(Number(activeMcpCountAtApply))) {
      detectedActiveCount = Math.max(0, Number(activeMcpCountAtApply));
    } else if (capturedPids.length > 0) {
      detectedActiveCount = capturedPids.length;
    } else {
      const activeSnapRes = readMcpRuntimeSnapshots({
        pluginRoot: resolvedRoot,
        stateDir,
        runtimeDir,
        isProcessAlive: aliveFn,
        cleanupStale: true,
        nowFn,
        bootTimeMs,
        uptimeSec,
      });
      detectedActiveCount = activeSnapRes.snapshots.length;
    }
  } else {
    const mcpProbe = detectMcpRuntimeDrift({
      pluginRoot: resolvedRoot,
      stateDir,
      runtimeDir,
      watchFiles,
      currentVersion: toVersion || readPluginManifestVersion(resolvedRoot),
      isProcessAlive: aliveFn,
      cleanupStale: true,
      nowFn,
      bootTimeMs,
      uptimeSec,
    });
    capturedPids = mcpProbe.stalePids;
    detectedActiveCount = mcpProbe.activeCount;
  }

  const mergedPids = [...new Set([...existingPids, ...capturedPids])].sort((a, b) => a - b);
  const resolvedFromVer = String(existing?.fromVersion || fromVersion || '').trim();
  const resolvedFromCommit = String(existing?.fromCommit || fromCommit || '').trim();
  const resolvedPrevBranch = String(existing?.previousBranch || previousBranch || '').trim();
  const resolvedCodeChanged = Boolean(existing?.codeChanged || codeChanged);
  const resolvedActiveCountAtApply = Math.max(
    Number.isInteger(existing?.activeMcpCountAtApply) ? existing.activeMcpCountAtApply : 0,
    detectedActiveCount,
    mergedPids.length,
  );

  const record = {
    kind: 'pending_reload',
    pluginRoot: resolvedRoot,
    pluginRootNorm: normalizePluginRootPath(resolvedRoot),
    fromVersion: resolvedFromVer,
    toVersion: String(toVersion || resolvedFromVer || '').trim(),
    fromCommit: resolvedFromCommit,
    toCommit: String(toCommit || '').trim(),
    previousBranch: resolvedPrevBranch,
    currentBranch: String(currentBranch || '').trim(),
    codeChanged: resolvedCodeChanged,
    appliedAt: String(appliedAt || new Date().toISOString()),
    appliedByPid: Number.isInteger(Number(appliedByPid)) ? Number(appliedByPid) : 0,
    appliedByPpid: Number.isInteger(Number(appliedByPpid)) ? Number(appliedByPpid) : 0,
    hotRestartedPid: 0,
    activeMcpCountAtApply: resolvedActiveCountAtApply,
    staleMcpPids: mergedPids,
  };

  const pendingPath = getPendingReloadPath({ stateDir, runtimeDir });
  const written = writeJsonAtomicSafe(pendingPath, record, { stateDir });
  return { ok: written, path: pendingPath, record: written ? record : null };
}

function markPendingReloadHotRestarted({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
  hotRestartedPid = 0,
} = {}) {
  const safeHotPid = Number(hotRestartedPid);
  if (!Number.isInteger(safeHotPid) || safeHotPid <= 0) return false;
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  const dirCheck = validateSafeRuntimeDir(dir, { stateDir, create: false });
  if (!dirCheck.ok || !dirCheck.realRuntimeDir) return false;
  const safeDir = dirCheck.realRuntimeDir;
  const pendingPath = join(safeDir, 'pending-reload.json');
  const readRes = readJsonRegularFileSafe(pendingPath, { expectedDir: safeDir });
  if (!readRes.ok || !readRes.data) return false;
  const raw = readRes.data;
  if (raw.kind && raw.kind !== 'pending_reload') return false;
  const targetRootNorm = pluginRoot ? normalizePluginRootPath(pluginRoot) : '';
  const recordRootNorm = resolveSnapshotRootNorm(raw);
  if (targetRootNorm && (!recordRootNorm || recordRootNorm !== targetRootNorm)) {
    return false;
  }
  if (Number(raw.hotRestartedPid) === safeHotPid) {
    return false;
  }
  const updated = {
    ...raw,
    hotRestartedPid: safeHotPid,
  };
  return writeJsonAtomicSafe(pendingPath, updated, { stateDir });
}

export function clearPendingReload({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
  force = false,
} = {}) {
  const dir = resolveRuntimeDir({ stateDir, runtimeDir });
  const dirCheck = validateSafeRuntimeDir(dir, { stateDir, create: false });
  if (!dirCheck.ok || !dirCheck.realRuntimeDir) return false;
  const safeDir = dirCheck.realRuntimeDir;
  const pendingPath = join(safeDir, 'pending-reload.json');
  const lst = safeLstat(pendingPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  if (!force && pluginRoot) {
    const targetRootNorm = normalizePluginRootPath(pluginRoot);
    const readRes = readJsonRegularFileSafe(pendingPath, { expectedDir: safeDir });
    if (readRes.ok && readRes.data) {
      const recordRootNorm = resolveSnapshotRootNorm(readRes.data);
      if (targetRootNorm && recordRootNorm && recordRootNorm !== targetRootNorm) {
        return false;
      }
    }
  }
  return unlinkRegularFileSafe(pendingPath, safeDir);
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
  bootTimeMs = undefined,
  uptimeSec = undefined,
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
    nowFn,
    bootTimeMs,
    uptimeSec,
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
      if (
        pending.toVersion &&
        sidecarDrift.diskVersion &&
        pending.toVersion !== sidecarDrift.diskVersion
      ) {
        shouldClearPending = true;
      } else if (pendingStalePids.length > 0) {
        shouldClearPending = true;
      } else if (mcpDrift.activeCount > 0) {
        shouldClearPending = true;
      } else if (
        supportsMcpRuntimeSnapshotVersion(pending.fromVersion) &&
        (pending.activeMcpCountAtApply || 0) === 0 &&
        currentPid > 0 &&
        pending.appliedByPid > 0 &&
        currentPid !== pending.appliedByPid
      ) {
        shouldClearPending = true;
      } else if (
        pending.hotRestartedPid > 0 &&
        currentPid > 0 &&
        currentPid !== pending.appliedByPid &&
        currentPid !== pending.hotRestartedPid
      ) {
        shouldClearPending = true;
      } else {
        const appliedAtMs = Date.parse(pending.appliedAt || '');
        const ttl = Number.isFinite(Number(pendingReloadTtlMs))
          ? Math.max(0, Number(pendingReloadTtlMs))
          : DEFAULT_PENDING_RELOAD_TTL_MS;
        if (Number.isFinite(appliedAtMs) && now >= appliedAtMs && now - appliedAtMs >= ttl) {
          shouldClearPending = true;
        } else if (
          pending.hotRestartedPid === 0 &&
          currentPid > 0 &&
          pending.appliedByPid > 0 &&
          currentPid !== pending.appliedByPid
        ) {
          const stamped = markPendingReloadHotRestarted({
            pluginRoot: resolvedRoot,
            stateDir,
            runtimeDir,
            hotRestartedPid: currentPid,
          });
          if (stamped) {
            pending = { ...pending, hotRestartedPid: currentPid };
          }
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
        hotRestartedPid: pending.hotRestartedPid,
        activeMcpCountAtApply: pending.activeMcpCountAtApply,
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
