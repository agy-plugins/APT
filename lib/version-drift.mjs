import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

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
    check,
  };
}
