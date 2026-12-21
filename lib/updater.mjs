import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertPinnedPath,
  atomicWriteJsonSync,
  defaultIsProcessAlive,
  inspectOperationLockSync,
} from './atomic-fs.mjs';
import { openStoreDb, queryAllRunningThreads } from './db.mjs';
import { inspectPluginInstallGuard } from './install-guard.mjs';
import {
  deriveAptMcpExpectedName,
  getMcpServerStates,
  getStateDir,
  isForbiddenHostStateDirGuardActive,
  refreshMcpServer,
  resolveAptMcpServerName,
  resolveLsEndpoint,
} from './ls-client.mjs';
import {
  canonicalizeGithubRepoSlug,
  createUpdaterFetcher,
  isAllowedGithubAssetUrl,
  isAllowedGithubRepoPathUrl,
  normalizeValidatedSlugSegments,
  readResponseHeader,
} from './net-proxy.mjs';
import { listSidecarDescriptors, normalizePluginRootPath } from './runtime-control.mjs';
import { loadSettings, saveSettings } from './store.mjs';
import {
  dispatchDetachedUpdateJob,
  readInstallRecoverySafe,
  readLastWorkerLogLine,
  readUpdateStateSafe,
  resolveUpdatePaths,
} from './update-worker.mjs';
import {
  clearPendingReload,
  DEFAULT_DRIFT_WATCH_FILES,
  DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  detectMcpRuntimeDrift,
  markPendingReloadMcpHotReloaded,
  readActiveMcpInflightStates,
  readPendingReload,
  writePendingReload,
} from './version-drift.mjs';

export {
  canonicalizeGithubRepoSlug,
  isAllowedGithubAssetUrl,
  isAllowedGithubRepoPathUrl,
};

const MODULE_PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function resolveDefaultPluginDir() {
  const override = String(
    process.env.APT_PLUGIN_ROOT || process.env.PROJECT_THREADS_PLUGIN_ROOT || '',
  ).trim();
  return override ? resolve(override) : MODULE_PLUGIN_DIR;
}
const DEFAULT_REPO_SLUG = 'agy-plugins/APT';
const LEGACY_REPO_SLUGS = new Set([
  'shawnjim/antigravity-project-threads',
  'agy-plugins/project-threads',
]);
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const AUTO_NORMAL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const AUTO_MISSING_BUNDLE_CACHE_TTL_MS = 15 * 60 * 1000;
const RATE_LIMIT_BACKOFF_TTL_MS = 60 * 60 * 1000;
const DEFAULT_GIT_TIMEOUT_MS = 20_000;
const DEFAULT_HTTP_TIMEOUT_MS = 4_000;
const DEFAULT_RELEASE_NOTES_TIMEOUT_MS = 4_000;
const DEFAULT_NONGIT_TOTAL_TIMEOUT_MS = 18_000;
const MAX_NONGIT_API_TIMEOUT_MS = 11_000;
const MIN_FALLBACK_BUDGET_MS = 7_000;
const MAX_GITHUB_API_JSON_BYTES = 1024 * 1024;
const MAX_GITHUB_ATOM_BYTES = 512 * 1024;
const MAX_CHECKSUM_TEXT_BYTES = 4 * 1024;
const MAX_ASSET_REDIRECT_HOPS = 3;
const ATOMIC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

const inMemoryCache = new Map(); // `${stateDir}::${pluginKey}::${channel}` -> entry
const inFlightChecks = new Map(); // `${stateDir}::${pluginKey}::${channel}` -> Promise
let hotReloadInFlight = false;

export function resetUpdateCache() {
  inMemoryCache.clear();
  inFlightChecks.clear();
}

function defaultSleepAsync(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

export async function hotReloadAptMcp({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
  lsClient = null,
  resolveEndpoint = null,
  endpoint = null,
  isProcessAlive = undefined,
  sleepImpl = null,
  nowFn = Date.now,
  maxWaitMs = 3000,
  pollIntervalMs = 150,
  getStatesTimeoutMs = 6000,
  refreshTimeoutMs = 12000,
  staleTtlMs = DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  driftMonitor = null,
  watchFiles = DEFAULT_DRIFT_WATCH_FILES,
  sidecarDriftedHint = false,
  preservePendingReload = false,
} = {}) {
  const readSidecarDriftedSafe = () => {
    try {
      const check =
        driftMonitor && typeof driftMonitor.check === 'function'
          ? driftMonitor.check({ force: true })
          : null;
      return Boolean(check?.drifted || sidecarDriftedHint);
    } catch {
      return Boolean(sidecarDriftedHint);
    }
  };

  if (hotReloadInFlight) {
    const sidecarDrifted = readSidecarDriftedSafe();
    return {
      ok: false,
      statusCode: 409,
      action: 'hot_reload',
      serverName: '',
      previousPids: [],
      activePids: [],
      mcpHotReloaded: false,
      mcpDrifted: false,
      sidecarDrifted,
      versionDrifted: sidecarDrifted,
      fallbackManual: false,
      errorCode: 'hot_reload_in_progress',
      message: 'An MCP hot-reload operation is already in progress.',
    };
  }

  hotReloadInFlight = true;
  let sidecarDrifted = false;
  let resolvedServerName = '';
  try {
    sidecarDrifted = readSidecarDriftedSafe();
    const resolvedRoot = resolve(pluginRoot || resolveDefaultPluginDir());
    let resolvedStateDir = String(stateDir || '').trim();
    if (!resolvedStateDir) {
      try {
        resolvedStateDir = getStateDir();
      } catch (err) {
        if (err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST') {
          return {
            ok: false,
            statusCode: 200,
            action: 'hot_reload',
            serverName: '',
            previousPids: [],
            activePids: [],
            mcpHotReloaded: false,
            mcpDrifted: false,
            sidecarDrifted,
            versionDrifted: sidecarDrifted,
            fallbackManual: true,
            errorCode: 'skipped_in_test_isolation',
            message: 'Skipped live Antigravity LS discovery/RefreshMcpServers in test isolation mode.',
          };
        }
        throw err;
      }
    }

    const driftOpts = {
      pluginRoot: resolvedRoot,
      stateDir: resolvedStateDir,
      runtimeDir,
      watchFiles,
      nowFn,
      ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
    };

    const inflightRes = readActiveMcpInflightStates(resolvedStateDir, {
      runtimeDir,
      pluginRoot: resolvedRoot,
      nowFn,
      staleTtlMs,
      ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
    });
    const beforeDrift = detectMcpRuntimeDrift(driftOpts);
    const previousPids = [...beforeDrift.activePids];
    const previousStalePids = [...beforeDrift.stalePids];
    const pendingBefore = readPendingReload({
      pluginRoot: resolvedRoot,
      stateDir: resolvedStateDir,
      runtimeDir,
    });

    if (inflightRes.totalInFlightCount > 0 && inflightRes.activePids.length > 0) {
      return {
        ok: false,
        statusCode: 409,
        action: 'hot_reload',
        serverName: '',
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: false,
        errorCode: 'mcp_busy_inflight',
        busyPids: [...inflightRes.activePids],
        inFlightCount: inflightRes.totalInFlightCount,
        message: `Coordinator is currently executing ${inflightRes.totalInFlightCount} tool call(s) (PID: ${inflightRes.activePids.join(', ')}).`,
      };
    }

    const hasExplicitMockLs = Boolean(lsClient || resolveEndpoint || endpoint);
    const testIsolationActive =
      isForbiddenHostStateDirGuardActive() ||
      String(process.env.APT_FORBID_DEFAULT_HOST_STATE_DIR || '').trim() === '1';
    if (testIsolationActive && !hasExplicitMockLs) {
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: '',
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: true,
        errorCode: 'skipped_in_test_isolation',
        message: 'Skipped live Antigravity LS discovery/RefreshMcpServers in test isolation mode.',
      };
    }

    let resolvedEp = null;
    try {
      resolvedEp =
        endpoint ||
        (typeof resolveEndpoint === 'function' ? await resolveEndpoint() : resolveLsEndpoint());
    } catch (err) {
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: '',
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: true,
        errorCode: 'ls_endpoint_unavailable',
        message: err?.message || 'Unable to resolve Antigravity LS endpoint.',
      };
    }

    if (!resolvedEp || !String(resolvedEp.address || '').trim()) {
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: '',
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: true,
        errorCode: 'ls_endpoint_unavailable',
        message: 'Antigravity LS endpoint is unavailable in this session.',
      };
    }

    const getStatesFn =
      lsClient && typeof lsClient.getMcpServerStates === 'function'
        ? lsClient.getMcpServerStates
        : getMcpServerStates;
    const refreshFn =
      lsClient && typeof lsClient.refreshMcpServer === 'function'
        ? lsClient.refreshMcpServer
        : refreshMcpServer;

    // Never accept caller-supplied serverName; always resolve strictly via GetMcpServerStates + pluginRoot
    let statesResp = null;
    try {
      statesResp = await getStatesFn(resolvedEp, { timeoutMs: getStatesTimeoutMs });
    } catch (err) {
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: '',
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: true,
        errorCode: 'mcp_states_failed',
        message: err?.message || 'Failed to query GetMcpServerStates from Antigravity LS.',
      };
    }

    const expectedName = deriveAptMcpExpectedName(resolvedRoot);
    const targetServerName = resolveAptMcpServerName(statesResp, resolvedRoot, expectedName);
    if (!targetServerName) {
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: '',
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: true,
        errorCode: 'mcp_server_not_found',
        message: 'Could not unambiguously identify the APT MCP server from GetMcpServerStates.',
      };
    }
    resolvedServerName = targetServerName;

    // Re-check inflight state immediately before RefreshMcpServers to close the TOCTOU window during GetMcpServerStates
    const inflightRecheck = readActiveMcpInflightStates(resolvedStateDir, {
      runtimeDir,
      pluginRoot: resolvedRoot,
      nowFn,
      staleTtlMs,
      ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
    });
    if (inflightRecheck.totalInFlightCount > 0 && inflightRecheck.activePids.length > 0) {
      return {
        ok: false,
        statusCode: 409,
        action: 'hot_reload',
        serverName: targetServerName,
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: false,
        errorCode: 'mcp_busy_inflight',
        busyPids: [...inflightRecheck.activePids],
        inFlightCount: inflightRecheck.totalInFlightCount,
        message: `Coordinator is currently executing ${inflightRecheck.totalInFlightCount} tool call(s) (PID: ${inflightRecheck.activePids.join(', ')}).`,
      };
    }

    try {
      await refreshFn(resolvedEp, targetServerName, { timeoutMs: refreshTimeoutMs });
    } catch (err) {
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: targetServerName,
        previousPids,
        activePids: [...beforeDrift.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(beforeDrift.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(beforeDrift.drifted || sidecarDrifted || pendingBefore),
        fallbackManual: true,
        errorCode: 'refresh_mcp_failed',
        message: err?.message || `RefreshMcpServers failed for "${targetServerName}".`,
      };
    }

    const effectiveMaxWaitMs = Number.isFinite(Number(maxWaitMs))
      ? Math.max(0, Number(maxWaitMs))
      : 3000;
    const effectivePollMs = Number.isFinite(Number(pollIntervalMs))
      ? Math.max(10, Number(pollIntervalMs))
      : 150;
    const sleepFn = typeof sleepImpl === 'function' ? sleepImpl : defaultSleepAsync;
    const readNowMs = () => {
      const n = typeof nowFn === 'function' ? Number(nowFn()) : NaN;
      return Number.isFinite(n) ? n : Date.now();
    };
    const deadlineMs = readNowMs() + effectiveMaxWaitMs;

    let finalProbe = detectMcpRuntimeDrift(driftOpts);
    const isReloadAligned = (probe) => {
      if (!probe || probe.drifted) return false;
      if (!(probe.activeCount > 0)) return false;
      const oldStaleGone = previousStalePids.every((p) => !probe.activePids.includes(p));
      if (!oldStaleGone) return false;
      return probe.activePids.some((p) => !previousPids.includes(p));
    };

    while (!isReloadAligned(finalProbe) && readNowMs() < deadlineMs) {
      const remaining = deadlineMs - readNowMs();
      if (remaining <= 0) break;
      await sleepFn(Math.min(effectivePollMs, remaining));
      finalProbe = detectMcpRuntimeDrift(driftOpts);
    }

    const mcpReloadConfirmed = isReloadAligned(finalProbe);

    if (!mcpReloadConfirmed) {
      const pendingAfterTimeout = readPendingReload({
        pluginRoot: resolvedRoot,
        stateDir: resolvedStateDir,
        runtimeDir,
      });
      return {
        ok: false,
        statusCode: 200,
        action: 'hot_reload',
        serverName: targetServerName,
        previousPids,
        activePids: [...finalProbe.activePids],
        mcpHotReloaded: false,
        mcpDrifted: Boolean(finalProbe.drifted),
        sidecarDrifted,
        versionDrifted: Boolean(finalProbe.drifted || sidecarDrifted || pendingAfterTimeout),
        fallbackManual: true,
        errorCode: 'mcp_reload_timeout',
        message: 'RefreshMcpServers was sent, but the new MCP snapshot did not settle within the timeout window.',
      };
    }

    if (pendingBefore) {
      if (!sidecarDrifted && !preservePendingReload) {
        clearPendingReload({
          pluginRoot: resolvedRoot,
          stateDir: resolvedStateDir,
          runtimeDir,
        });
      } else {
        markPendingReloadMcpHotReloaded({
          pluginRoot: resolvedRoot,
          stateDir: resolvedStateDir,
          runtimeDir,
          staleMcpPids: finalProbe.stalePids,
          mcpHotReloaded: true,
        });
      }
    }

    const pendingAfter = readPendingReload({
      pluginRoot: resolvedRoot,
      stateDir: resolvedStateDir,
      runtimeDir,
    });
    const versionDrifted = Boolean(finalProbe.drifted || sidecarDrifted || pendingAfter);

    return {
      ok: true,
      statusCode: 200,
      action: 'hot_reload',
      serverName: targetServerName,
      previousPids,
      activePids: [...finalProbe.activePids],
      mcpHotReloaded: true,
      mcpDrifted: Boolean(finalProbe.drifted),
      sidecarDrifted,
      versionDrifted,
      fallbackManual: false,
      errorCode: '',
      message: versionDrifted
        ? `MCP server "${targetServerName}" hot-reloaded; panel/sidecar reload still pending.`
        : `MCP server "${targetServerName}" hot-reloaded and aligned.`,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: 200,
      action: 'hot_reload',
      serverName: resolvedServerName || '',
      previousPids: [],
      activePids: [],
      mcpHotReloaded: false,
      mcpDrifted: false,
      sidecarDrifted,
      versionDrifted: sidecarDrifted,
      fallbackManual: true,
      errorCode: 'hot_reload_error',
      message: err?.message || 'Unexpected error during MCP hot-reload.',
    };
  } finally {
    hotReloadInFlight = false;
  }
}

export function normalizeUpdateChannel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'stable' || s === 'dev') return s;
  return '';
}

export function inferChannelFromBranch(branch) {
  return String(branch || '').trim().toLowerCase() === 'dev' ? 'dev' : 'stable';
}

const SEMVER_PRE_IDENT_RE = '(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)';
const STRICT_SEMVER_RE = new RegExp(
  `^v?(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${SEMVER_PRE_IDENT_RE}(?:\\.${SEMVER_PRE_IDENT_RE})*))?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

export function parseSemver(raw) {
  const s = String(raw || '').trim();
  const m = s.match(STRICT_SEMVER_RE);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.').filter(Boolean) : [],
    raw: s,
  };
}

export function compareSemver(a, b) {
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

function stripLeadingV(v) {
  return String(v || '').trim().replace(/^v/i, '');
}

function normalizeFsPath(p) {
  if (!p) return '';
  let resolved = resolve(String(p));
  try {
    resolved = realpathSync(resolved);
  } catch {
    // Keep resolved path when target cannot be realpathed
  }
  const cleaned = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isSameFsPath(a, b) {
  if (!a || !b) return false;
  return normalizeFsPath(a) === normalizeFsPath(b);
}

const ALLOWED_GITHUB_REMOTE_PROTOCOLS = new Set([
  'https:',
  'http:',
  'ssh:',
  'git:',
  'git+https:',
  'git+ssh:',
]);

export function parseGithubRepoSlug(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || /[\x00-\x20\x7f]/.test(s)) return '';

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if (!ALLOWED_GITHUB_REMOTE_PROTOCOLS.has(parsed.protocol)) return '';
      if (parsed.hostname.toLowerCase() !== 'github.com') return '';
      if (parsed.port) {
        const allowSshPort =
          (parsed.protocol === 'ssh:' || parsed.protocol === 'git+ssh:') &&
          (parsed.port === '22' || parsed.port === '443');
        if (!allowSshPort) return '';
      }
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length < 2) return '';
      return normalizeValidatedSlugSegments(segments[0], segments[1]);
    } catch {
      return '';
    }
  }

  const scpMatch = s.match(/^(?:[^@/\s]+@)?github\.com:([^/\s]+)\/([^/\s#?]+)$/i);
  if (!scpMatch) return '';
  return normalizeValidatedSlugSegments(scpMatch[1], scpMatch[2]);
}

export function sanitizeGithubReleaseUrl(rawUrl, fallbackUrl = '') {
  const validate = (cand) => {
    const raw = String(cand || '').trim();
    if (!raw || raw.length > 2048 || /[\x00-\x1f\x7f"'<>\\]/.test(raw)) return '';
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:') return '';
      if (parsed.hostname.toLowerCase() !== 'github.com') return '';
      if (parsed.port) return '';
      if (parsed.username || parsed.password) return '';
      if (!parsed.pathname || parsed.pathname === '/') return '';
      return parsed.toString();
    } catch {
      return '';
    }
  };
  return validate(rawUrl) || validate(fallbackUrl) || '';
}

const EN_RELEASE_HEADING_RE =
  /^\s*#{1,3}\s+(?:Release\s+Notes(?:\s*[\(（]\s*English\s*[\)）])?|English(?:\s+Release\s+Notes)?|What['’]s\s+New\s*[\(（]\s*English\s*[\)）])\s*$/i;
const ZH_RELEASE_HEADING_RE =
  /^\s*#{1,3}\s+(?:更新日[志誌](?:\s*[\(（]\s*(?:简体|繁體|繁体)?中文\s*[\)）])?|(?:简体|繁體|繁体)?中文\s*更新日[志誌]|Release\s+Notes\s*[\(（]\s*(?:简体|繁體|繁体)?中文\s*[\)）]|(?:简体|繁體|繁体)?中文)\s*$/i;
const FULL_CHANGELOG_LINE_RE =
  /^\s*(?:[-*]\s+)?(?:\*\*|__)?Full\s+Changelog(?:\*\*|__)?\s*[:：]\s*\S.*$/i;
const HORIZONTAL_RULE_RE = /^\s*(?:[-*_]){3,}\s*$/;

function stepFenceState(line, fenceState) {
  const trimmed = String(line || '').trim();
  if (!fenceState) {
    const openMatch = trimmed.match(/^(`{3,}|~{3,})(.*)$/);
    if (!openMatch) return { nextFence: null, insideOrEdge: false };
    const marker = openMatch[1];
    const fenceChar = marker[0];
    const info = openMatch[2] || '';
    // CommonMark: backtick info string cannot contain backticks (prevents ```foo``` single-line inline code flip)
    if (fenceChar === '`' && info.includes('`')) {
      return { nextFence: null, insideOrEdge: false };
    }
    return {
      nextFence: { char: fenceChar, len: marker.length },
      insideOrEdge: true,
    };
  }
  const closeMatch = trimmed.match(/^(`{3,}|~{3,})\s*$/);
  if (
    closeMatch &&
    closeMatch[1][0] === fenceState.char &&
    closeMatch[1].length >= fenceState.len
  ) {
    return { nextFence: null, insideOrEdge: true };
  }
  return { nextFence: fenceState, insideOrEdge: true };
}

function trimEdgeBlankAndHrLines(lines, { stripHorizontalRules = true } = {}) {
  let start = 0;
  let end = lines.length;
  const isEdge = (line) => {
    const trimmed = String(line || '').trim();
    if (!trimmed) return true;
    return stripHorizontalRules && HORIZONTAL_RULE_RE.test(trimmed);
  };
  while (start < end && isEdge(lines[start])) start += 1;
  while (end > start && isEdge(lines[end - 1])) end -= 1;
  return lines.slice(start, end);
}

function stripTrailingFullChangelog(lines) {
  const out = [...lines];
  while (out.length > 0 && !String(out[out.length - 1] || '').trim()) {
    out.pop();
  }
  let strippedFooter = false;
  while (out.length > 0 && FULL_CHANGELOG_LINE_RE.test(String(out[out.length - 1] || ''))) {
    out.pop();
    strippedFooter = true;
    while (out.length > 0 && !String(out[out.length - 1] || '').trim()) {
      out.pop();
    }
  }
  if (strippedFooter) {
    while (out.length > 0 && HORIZONTAL_RULE_RE.test(String(out[out.length - 1] || ''))) {
      out.pop();
      while (out.length > 0 && !String(out[out.length - 1] || '').trim()) {
        out.pop();
      }
    }
  }
  // Also strip any non-code Full Changelog footer lines remaining near the bottom
  const filtered = [];
  let fenceState = null;
  for (const line of out) {
    const stepped = stepFenceState(line, fenceState);
    fenceState = stepped.nextFence;
    if (!stepped.insideOrEdge && FULL_CHANGELOG_LINE_RE.test(String(line || '').trim())) {
      continue;
    }
    filtered.push(line);
  }
  return trimEdgeBlankAndHrLines(filtered, { stripHorizontalRules: false });
}

export function parseBilingualReleaseNotes(body) {
  const raw = String(body ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
  if (!raw.trim()) {
    return { en: '', zh: '', full: '' };
  }

  const cleanedLines = stripTrailingFullChangelog(raw.split('\n'));
  const full = cleanedLines.join('\n').trim();
  if (!full) {
    return { en: '', zh: '', full: '' };
  }

  let enIdx = -1;
  let zhIdx = -1;
  let fenceState = null;
  for (let i = 0; i < cleanedLines.length; i += 1) {
    const line = cleanedLines[i];
    const stepped = stepFenceState(line, fenceState);
    fenceState = stepped.nextFence;
    if (stepped.insideOrEdge) continue;
    if (enIdx === -1 && EN_RELEASE_HEADING_RE.test(line)) {
      enIdx = i;
    } else if (zhIdx === -1 && ZH_RELEASE_HEADING_RE.test(line)) {
      zhIdx = i;
    }
  }

  if (enIdx !== -1 && zhIdx !== -1) {
    const enSlice =
      enIdx < zhIdx
        ? cleanedLines.slice(enIdx + 1, zhIdx)
        : cleanedLines.slice(enIdx + 1);
    const zhSlice =
      zhIdx < enIdx
        ? cleanedLines.slice(zhIdx + 1, enIdx)
        : cleanedLines.slice(zhIdx + 1);
    return {
      en: trimEdgeBlankAndHrLines(enSlice).join('\n'),
      zh: trimEdgeBlankAndHrLines(zhSlice).join('\n'),
      full,
    };
  }

  if (enIdx !== -1) {
    return {
      en: trimEdgeBlankAndHrLines(cleanedLines.slice(enIdx + 1)).join('\n'),
      zh: '',
      full,
    };
  }

  if (zhIdx !== -1) {
    return {
      en: '',
      zh: trimEdgeBlankAndHrLines(cleanedLines.slice(zhIdx + 1)).join('\n'),
      full,
    };
  }

  const strippedFull = trimEdgeBlankAndHrLines(cleanedLines).join('\n');
  const cjkMatches = strippedFull.match(/[\u4e00-\u9fff]/g) || [];
  const latinMatches = strippedFull.match(/[A-Za-z]/g) || [];
  const nonSpaceLen = strippedFull.replace(/\s+/g, '').length;
  const isMostlyZh =
    cjkMatches.length > 0 &&
    (latinMatches.length === 0 ||
      (cjkMatches.length >= 2 && nonSpaceLen > 0 && cjkMatches.length / nonSpaceLen >= 0.15));

  return isMostlyZh
    ? { en: '', zh: strippedFull, full: strippedFull }
    : { en: strippedFull, zh: '', full: strippedFull };
}

function readPluginManifest(pluginDir, remoteUrl = '') {
  const manifestPath = join(pluginDir, 'plugin.json');
  let parsed = null;
  if (existsSync(manifestPath)) {
    try {
      parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch {
      parsed = null;
    }
  }
  const repoRaw =
    typeof parsed?.repository === 'string'
      ? parsed.repository
      : typeof parsed?.repository?.url === 'string'
        ? parsed.repository.url
        : typeof parsed?.homepage === 'string'
          ? parsed.homepage
          : '';
  const remoteSlug = canonicalizeGithubRepoSlug(parseGithubRepoSlug(remoteUrl));
  const rawManifestSlug = parseGithubRepoSlug(repoRaw);
  const manifestSlug = canonicalizeGithubRepoSlug(rawManifestSlug);
  const repoSlug = remoteSlug || manifestSlug || DEFAULT_REPO_SLUG;
  const keepRepoRaw =
    Boolean(repoRaw) &&
    !remoteSlug &&
    rawManifestSlug &&
    !LEGACY_REPO_SLUGS.has(rawManifestSlug.toLowerCase());
  return {
    name: String(parsed?.name || 'apt').trim(),
    displayName: String(parsed?.displayName || 'APT').trim(),
    version: String(parsed?.version || '0.0.0').trim(),
    repository: keepRepoRaw ? repoRaw : `https://github.com/${repoSlug}`,
    repoSlug,
    releasesPageUrl: `https://github.com/${repoSlug}/releases`,
    releasesApiUrl: `https://api.github.com/repos/${repoSlug}/releases?per_page=20`,
  };
}

function runGitResult(args, cwd, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  return new Promise((resolveOut) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
      (err, stdout, stderr) => {
        const rawOut = String(stdout || '');
        const rawErr = String(stderr || '');
        if (err) {
          const code = typeof err.code === 'number' ? err.code : 1;
          resolveOut({
            ok: false,
            code,
            stdout: rawOut,
            stderr: rawErr,
            error: (rawErr || rawOut || err.message || 'git command failed').trim(),
          });
        } else {
          resolveOut({
            ok: true,
            code: 0,
            stdout: rawOut,
            stderr: rawErr,
            error: '',
          });
        }
      },
    );
  });
}

async function inspectLocalGit(pluginDir, remoteName = 'origin') {
  const empty = {
    isGitInstall: false,
    branch: '',
    detached: false,
    headSha: '',
    shortSha: '',
    isDirty: false,
    dirtyCount: 0,
    dirtyFiles: [],
    hasOrigin: false,
    remoteUrl: '',
    currentTag: '',
  };

  if (!pluginDir || !existsSync(pluginDir)) return empty;

  const topRes = await runGitResult(['rev-parse', '--show-toplevel'], pluginDir, 5000);
  if (!topRes.ok || !isSameFsPath(topRes.stdout.trim(), pluginDir)) {
    return empty;
  }

  const [branchRes, headRes, shortRes, statusRes, remoteRes, tagRes] = await Promise.all([
    runGitResult(['symbolic-ref', '--short', 'HEAD'], pluginDir, 5000),
    runGitResult(['rev-parse', 'HEAD'], pluginDir, 5000),
    runGitResult(['rev-parse', '--short', 'HEAD'], pluginDir, 5000),
    runGitResult(['status', '--porcelain'], pluginDir, 5000),
    runGitResult(['remote', 'get-url', remoteName], pluginDir, 5000),
    runGitResult(['describe', '--tags', '--exact-match', 'HEAD'], pluginDir, 5000),
  ]);

  const dirtyLines = statusRes.ok
    ? statusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0)
    : [];

  return {
    isGitInstall: true,
    branch: branchRes.ok ? branchRes.stdout.trim() : '',
    detached: !branchRes.ok,
    headSha: headRes.ok ? headRes.stdout.trim() : '',
    shortSha: shortRes.ok ? shortRes.stdout.trim() : '',
    isDirty: dirtyLines.length > 0,
    dirtyCount: dirtyLines.length,
    dirtyFiles: dirtyLines.slice(0, 20),
    hasOrigin: remoteRes.ok && Boolean(remoteRes.stdout.trim()),
    remoteUrl: remoteRes.ok ? remoteRes.stdout.trim() : '',
    currentTag: tagRes.ok ? tagRes.stdout.trim() : '',
  };
}

function sleepSyncBrief(ms) {
  try {
    Atomics.wait(ATOMIC_SLEEP_BUF, 0, 0, ms);
  } catch {
    // Ignore when Atomics.wait is unavailable
  }
}

function writeJsonFileAtomic(file, data, { mode = undefined } = {}) {
  atomicWriteJsonSync(file, data, {
    mode: mode ?? 0o600,
    ensureDir: true,
    maxRetries: 5,
    retryDelayMs: 12,
  });
}

function getCacheFilePath(stateDir) {
  return join(stateDir, 'update-cache.json');
}

function getUpdateCheckFilePath(stateDir) {
  return join(stateDir, 'update-check.json');
}

function makeCacheEntryKey(pluginDir, channel) {
  return `${normalizeFsPath(pluginDir)}::${channel}`;
}

function readUpdateCheckEntry(stateDir, pluginDir, channel) {
  const entryKey = makeCacheEntryKey(pluginDir, channel);
  const file = getUpdateCheckFilePath(stateDir);
  if (!existsSync(file)) return null;
  try {
    const lst = lstatSync(file);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const entry = parsed?.entries?.[entryKey];
    return entry && typeof entry === 'object' ? { ...entry } : null;
  } catch {
    return null;
  }
}

function writeUpdateCheckEntry(stateDir, pluginDir, channel, patch = {}) {
  const entryKey = makeCacheEntryKey(pluginDir, channel);
  const file = getUpdateCheckFilePath(stateDir);
  let doc = { version: 1, entries: {} };
  if (existsSync(file)) {
    try {
      const lst = lstatSync(file);
      if (!lst.isSymbolicLink() && lst.isFile()) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
          doc = { version: 1, entries: { ...parsed.entries } };
        }
      }
    } catch {
      doc = { version: 1, entries: {} };
    }
  }
  const prev = doc.entries[entryKey] && typeof doc.entries[entryKey] === 'object'
    ? doc.entries[entryKey]
    : {};
  doc.entries[entryKey] = { ...prev, ...patch };
  try {
    writeJsonFileAtomic(file, doc, { mode: 0o600 });
  } catch {
    // Non-fatal persistence failure
  }
  return doc.entries[entryKey];
}

function evaluateDismissState(
  stateDir,
  pluginDir,
  channel,
  checkEntry,
  status,
  manifest,
  localGit,
  { readOnly = false } = {},
) {
  const rawDismissedVer = stripLeadingV(checkEntry?.dismissedVersion || '');
  const rawDismissedSha = String(checkEntry?.dismissedTargetSha || '').trim();
  const rawDismissedAt = String(checkEntry?.dismissedAt || '').trim();
  if (!rawDismissedVer) {
    return { isDismissed: false, dismissedVersion: '', dismissedAt: '', cleared: false };
  }

  let shouldClear = false;
  const verCmp = manifest?.version ? compareSemver(manifest.version, rawDismissedVer) : -1;
  const hasSuccessfulCheck = Boolean(status?.ok === true && status?.checkedAt);
  if (verCmp > 0) {
    shouldClear = true;
  } else if (
    status?.hasUpdate &&
    status?.targetVersion &&
    compareSemver(status.targetVersion, rawDismissedVer) > 0
  ) {
    shouldClear = true;
  } else if (
    localGit?.isGitInstall &&
    status?.hasUpdate &&
    status?.targetSha &&
    rawDismissedSha &&
    status.targetSha !== rawDismissedSha &&
    (!status.targetVersion || compareSemver(status.targetVersion, rawDismissedVer) === 0)
  ) {
    shouldClear = true;
  } else if (verCmp === 0) {
    if (localGit?.isGitInstall && rawDismissedSha) {
      if (localGit.headSha === rawDismissedSha || (hasSuccessfulCheck && !status?.hasUpdate)) {
        shouldClear = true;
      }
    } else {
      shouldClear = true;
    }
  }

  if (shouldClear) {
    if (!readOnly) {
      writeUpdateCheckEntry(stateDir, pluginDir, channel, {
        dismissedVersion: '',
        dismissedTargetSha: '',
        dismissedAt: '',
      });
    }
    return { isDismissed: false, dismissedVersion: '', dismissedAt: '', cleared: true };
  }

  const stillApplies = Boolean(
    status?.hasUpdate &&
      (!status?.targetVersion || compareSemver(status.targetVersion, rawDismissedVer) <= 0),
  );
  return {
    isDismissed: stillApplies,
    dismissedVersion: rawDismissedVer,
    dismissedAt: rawDismissedAt,
    cleared: false,
  };
}

function readCachedEntry(stateDir, pluginDir, channel) {
  const entryKey = makeCacheEntryKey(pluginDir, channel);
  const memKey = `${stateDir}::${entryKey}`;
  if (inMemoryCache.has(memKey)) {
    return inMemoryCache.get(memKey);
  }
  const cacheFile = getCacheFilePath(stateDir);
  if (!existsSync(cacheFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
    const entry = parsed?.entries?.[entryKey] || null;
    if (entry) inMemoryCache.set(memKey, entry);
    return entry;
  } catch {
    return null;
  }
}

function writeCachedEntry(stateDir, pluginDir, channel, entry) {
  const entryKey = makeCacheEntryKey(pluginDir, channel);
  const memKey = `${stateDir}::${entryKey}`;
  inMemoryCache.set(memKey, entry);

  const cacheFile = getCacheFilePath(stateDir);
  let doc = { version: 1, entries: {} };
  if (existsSync(cacheFile)) {
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        doc = { version: 1, entries: { ...parsed.entries } };
      }
    } catch {
      doc = { version: 1, entries: {} };
    }
  }
  doc.entries[entryKey] = entry;
  try {
    writeJsonFileAtomic(cacheFile, doc);
  } catch {
    // Cache persistence failure should never break update checks
  }
}

function getEffectiveCacheTtlMs(entry, { autoPolicy = false, cacheTtlMs = DEFAULT_CACHE_TTL_MS } = {}) {
  if (!autoPolicy) return cacheTtlMs;
  if (entry?.cacheKind === 'missing_bundle') {
    return AUTO_MISSING_BUNDLE_CACHE_TTL_MS;
  }
  if (
    entry?.result &&
    !entry.result.isGitInstall &&
    entry.result.hasUpdate &&
    !entry.result.bundleAvailable
  ) {
    return AUTO_MISSING_BUNDLE_CACHE_TTL_MS;
  }
  return AUTO_NORMAL_CACHE_TTL_MS;
}

function isCacheEntryValidForLocal(
  entry,
  manifest,
  localGit,
  cacheTtlMs,
  { nowMs = Date.now(), autoPolicy = false } = {},
) {
  if (!entry || !entry.checkedAt || !entry.result) return false;
  const effectiveTtlMs = getEffectiveCacheTtlMs(entry, { autoPolicy, cacheTtlMs });
  const ageMs = nowMs - Date.parse(entry.checkedAt);
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= effectiveTtlMs) return false;
  if (String(entry.localVersion || '') !== String(manifest.version || '')) return false;
  if (Boolean(entry.isGitInstall) !== Boolean(localGit.isGitInstall)) return false;
  if (localGit.isGitInstall) {
    if (String(entry.localHeadSha || '') !== String(localGit.headSha || '')) return false;
    if (String(entry.localBranch || '') !== String(localGit.branch || '')) return false;
  }
  return true;
}

function resolveChannelChoice(requestedChannel, localGit) {
  const explicit = normalizeUpdateChannel(requestedChannel);
  if (explicit) return { channel: explicit, channelSource: 'explicit' };
  const settings = loadSettings();
  const saved = normalizeUpdateChannel(settings?.updateChannel);
  if (saved) return { channel: saved, channelSource: 'saved' };
  return {
    channel: inferChannelFromBranch(localGit.branch),
    channelSource: 'inferred',
  };
}

function buildBaseStatus(manifest, localGit, channel, channelSource) {
  return {
    ok: true,
    pluginName: manifest.name,
    displayName: manifest.displayName,
    installType: localGit.isGitInstall ? 'git' : 'release',
    isGitInstall: localGit.isGitInstall,
    channel,
    channelSource,
    currentVersion: manifest.version,
    currentBranch: localGit.branch,
    detached: localGit.detached,
    currentSha: localGit.headSha,
    currentShortSha: localGit.shortSha,
    currentTag: localGit.currentTag,
    isDirty: localGit.isDirty,
    dirtyCount: localGit.dirtyCount,
    dirtyFiles: localGit.dirtyFiles,
    targetChannel: channel,
    targetBranch: channel === 'dev' ? 'dev' : 'main',
    targetRef: '',
    targetVersion: '',
    targetSha: '',
    targetShortSha: '',
    latestTag: '',
    targetExactTag: '',
    behindCount: 0,
    aheadCount: 0,
    channelMismatch: false,
    hasUpdate: false,
    canApplyUpdate: false,
    hasCommitsBeyondRelease: false,
    summary: '',
    recentCommits: [],
    latestCommitDate: '',
    releaseTag: '',
    releaseName: '',
    releaseUrl: sanitizeGithubReleaseUrl(manifest.releasesPageUrl),
    releasePublishedAt: '',
    releaseIsPrerelease: false,
    releaseBody: '',
    releaseNotesByLang: { en: '', zh: '' },
    releaseNotesSource: 'git_commit_fallback',
    bundleAsset: null,
    bundleAvailable: false,
    checkSource: '',
    rateLimitedFallback: false,
    rateLimited: false,
    isDismissed: false,
    dismissedVersion: '',
    dismissedAt: '',
    checkedAt: '',
    fromCache: false,
    cacheFresh: false,
    checking: false,
    offline: false,
    errorCode: '',
    error: '',
  };
}

function buildFallbackReleaseFields(manifest, fallbackUrl = '') {
  return {
    releaseTag: '',
    releaseName: '',
    releaseUrl: sanitizeGithubReleaseUrl(fallbackUrl, manifest.releasesPageUrl),
    releasePublishedAt: '',
    releaseIsPrerelease: false,
    releaseBody: '',
    releaseNotesByLang: { en: '', zh: '' },
    releaseNotesSource: 'git_commit_fallback',
  };
}

function buildReleaseFields(release, manifest, fallbackUrl = '') {
  const baseFallback = buildFallbackReleaseFields(manifest, fallbackUrl);
  if (!release || typeof release !== 'object') {
    return baseFallback;
  }
  const releaseTag = String(release.tag_name || '').trim();
  const releaseName = String(release.name || releaseTag).trim();
  const tagPageUrl =
    releaseTag && /^v?\d+\.\d+\.\d+/i.test(releaseTag)
      ? `https://github.com/${manifest.repoSlug}/releases/tag/${encodeURIComponent(releaseTag)}`
      : baseFallback.releaseUrl;
  const releaseUrl = sanitizeGithubReleaseUrl(release.html_url, tagPageUrl);
  const releasePublishedAt = String(release.published_at || release.created_at || '').trim();
  const releaseIsPrerelease = Boolean(release.prerelease);
  const rawBody = String(release.body || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .trim();
  const parsed = parseBilingualReleaseNotes(rawBody);
  const hasNotes = Boolean(parsed.en || parsed.zh || parsed.full);
  return {
    releaseTag,
    releaseName,
    releaseUrl,
    releasePublishedAt,
    releaseIsPrerelease,
    releaseBody: rawBody,
    releaseNotesByLang: {
      en: parsed.en,
      zh: parsed.zh,
    },
    releaseNotesSource: hasNotes ? 'github_release' : 'git_commit_fallback',
  };
}

function hasCompleteBundleAsset(res) {
  return Boolean(
    res?.hasUpdate &&
      res?.bundleAvailable &&
      res?.bundleAsset?.url &&
      (res?.bundleAsset?.sha256 || res?.bundleAsset?.checksumUrl),
  );
}

function hydrateCachedResult(result, manifest) {
  if (!result || typeof result !== 'object') return result;
  const notes = result.releaseNotesByLang && typeof result.releaseNotesByLang === 'object'
    ? {
        en: String(result.releaseNotesByLang.en || ''),
        zh: String(result.releaseNotesByLang.zh || ''),
      }
    : { en: '', zh: '' };
  const releaseSource =
    result.releaseNotesSource === 'github_release' ? 'github_release' : 'git_commit_fallback';
  const bundleAsset =
    result.bundleAsset && typeof result.bundleAsset === 'object'
      ? {
          name: String(result.bundleAsset.name || ''),
          url: String(result.bundleAsset.url || ''),
          size: Number(result.bundleAsset.size) || 0,
          sha256: String(result.bundleAsset.sha256 || ''),
          sha256Source: String(result.bundleAsset.sha256Source || ''),
          checksumName: String(result.bundleAsset.checksumName || ''),
          checksumUrl: String(result.bundleAsset.checksumUrl || ''),
        }
      : null;
  const bundleAvailable = Boolean(result.bundleAvailable);
  const hydrated = {
    ...result,
    targetExactTag: String(result.targetExactTag || ''),
    hasCommitsBeyondRelease: Boolean(result.hasCommitsBeyondRelease),
    releaseTag: String(result.releaseTag || ''),
    releaseName: String(result.releaseName || ''),
    releaseUrl: sanitizeGithubReleaseUrl(result.releaseUrl, manifest.releasesPageUrl),
    releasePublishedAt: String(result.releasePublishedAt || ''),
    releaseIsPrerelease: Boolean(result.releaseIsPrerelease),
    releaseBody: String(result.releaseBody || ''),
    releaseNotesByLang: notes,
    releaseNotesSource: releaseSource,
    bundleAsset,
    bundleAvailable,
    checkSource: String(result.checkSource || ''),
    rateLimitedFallback: Boolean(result.rateLimitedFallback),
    rateLimited: Boolean(result.rateLimited),
  };
  hydrated.canApplyUpdate = hydrated.isGitInstall
    ? Boolean(hydrated.canApplyUpdate)
    : hasCompleteBundleAsset(hydrated);
  return hydrated;
}

function extractReleaseSummary(release) {
  const body = String(release?.body || '');
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').replace(/^[-*+]\s+/, '').trim())
    .filter((line) => line && !/^[-*_]{3,}$/.test(line) && !/^<!--/.test(line));
  const picked = lines[0] || String(release?.name || release?.tag_name || '').trim();
  return picked.length > 180 ? `${picked.slice(0, 179)}…` : picked;
}

async function resolveGitTargetRef(pluginDir, channel, remoteName) {
  if (channel === 'dev') {
    const devRef = `${remoteName}/dev`;
    const devCheck = await runGitResult(['rev-parse', '--verify', `${devRef}^{commit}`], pluginDir, 5000);
    if (!devCheck.ok) {
      return {
        ok: false,
        errorCode: 'target_branch_missing',
        error: `Remote branch "${devRef}" was not found.`,
      };
    }
    const sha = devCheck.stdout.trim();
    const [tagRes, pointsAtRes] = await Promise.all([
      runGitResult(['describe', '--tags', '--abbrev=0', sha], pluginDir, 5000),
      runGitResult(['tag', '--points-at', sha], pluginDir, 5000),
    ]);
    const exactSemverTags = pointsAtRes.ok
      ? pointsAtRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter((tag) => /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag))
          .sort((a, b) => compareSemver(b, a))
      : [];
    return {
      ok: true,
      targetBranch: 'dev',
      targetRef: devRef,
      targetSha: sha,
      latestTag: tagRes.ok ? tagRes.stdout.trim() : '',
      exactTag: exactSemverTags[0] || '',
    };
  }

  // Stable channel: origin/main (fallback origin/master), plus latest formal vX.Y.Z / stable tags
  let targetBranch = '';
  let targetRef = '';
  let targetSha = '';

  for (const cand of ['main', 'master']) {
    const ref = `${remoteName}/${cand}`;
    const res = await runGitResult(['rev-parse', '--verify', `${ref}^{commit}`], pluginDir, 5000);
    if (res.ok) {
      targetBranch = cand;
      targetRef = ref;
      targetSha = res.stdout.trim();
      break;
    }
  }

  const [stableTagRes, tagListRes] = await Promise.all([
    runGitResult(['rev-parse', '--verify', 'refs/tags/stable^{commit}'], pluginDir, 5000),
    runGitResult(['tag', '-l', 'v*'], pluginDir, 5000),
  ]);

  const stableSemverTags = tagListRes.ok
    ? tagListRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag))
        .sort((a, b) => compareSemver(b, a))
    : [];

  const highestStableTag = stableSemverTags[0] || '';
  const stableTagSha = stableTagRes.ok ? stableTagRes.stdout.trim() : '';

  if (!targetSha && stableTagSha) {
    targetRef = 'refs/tags/stable';
    targetSha = stableTagSha;
  }
  if (!targetSha && highestStableTag) {
    const tShaRes = await runGitResult(
      ['rev-parse', '--verify', `refs/tags/${highestStableTag}^{commit}`],
      pluginDir,
      5000,
    );
    if (tShaRes.ok) {
      targetRef = `refs/tags/${highestStableTag}`;
      targetSha = tShaRes.stdout.trim();
    }
  }

  if (!targetSha) {
    return {
      ok: false,
      errorCode: 'target_branch_missing',
      error: `Remote stable branch "${remoteName}/main" was not found.`,
    };
  }

  let latestTag = '';
  if (highestStableTag) {
    const tShaRes = await runGitResult(
      ['rev-parse', '--verify', `refs/tags/${highestStableTag}^{commit}`],
      pluginDir,
      5000,
    );
    const highestTagSha = tShaRes.ok ? tShaRes.stdout.trim() : '';
    if (highestTagSha === targetSha || !targetBranch) {
      latestTag = highestStableTag;
    } else if (stableTagSha && stableTagSha === targetSha) {
      latestTag = highestStableTag || 'stable';
    } else {
      const exactTagRes = await runGitResult(
        ['describe', '--tags', '--exact-match', targetSha],
        pluginDir,
        5000,
      );
      latestTag = exactTagRes.ok ? exactTagRes.stdout.trim() : highestStableTag;
    }
  } else if (stableTagSha && stableTagSha === targetSha) {
    latestTag = 'stable';
  }

  return {
    ok: true,
    targetBranch,
    targetRef,
    targetSha,
    latestTag,
    exactTag: /^v\d+\.\d+\.\d+$/.test(latestTag) ? latestTag : '',
  };
}

async function readVersionAtGitCommit(pluginDir, commitSha) {
  const res = await runGitResult(['show', `${commitSha}:plugin.json`], pluginDir, 5000);
  if (!res.ok) return '';
  try {
    const parsed = JSON.parse(res.stdout);
    return String(parsed?.version || '').trim();
  } catch {
    return '';
  }
}

/**
 * Read a Fetch-style response body as UTF-8 text while enforcing a strict byte ceiling.
 */
export async function readResponseTextLimited(res, maxBytes) {
  const limit = Math.max(1, Number(maxBytes) || MAX_GITHUB_API_JSON_BYTES);
  const clRaw = readResponseHeader(res, 'content-length');
  if (clRaw && /^\d+$/.test(clRaw) && Number(clRaw) > limit) {
    const err = new Error(`Response Content-Length (${clRaw}) exceeds ${limit} byte limit`);
    err.code = 'RESPONSE_TOO_LARGE';
    try {
      await res?.body?.cancel?.();
      res?.body?.destroy?.();
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += buf.length;
        if (totalBytes > limit) {
          await reader.cancel().catch(() => {});
          const err = new Error(`Response body exceeded ${limit} byte limit`);
          err.code = 'RESPONSE_TOO_LARGE';
          throw err;
        }
        chunks.push(buf);
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    } finally {
      reader.releaseLock?.();
    }
  }

  if (res?.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let totalBytes = 0;
    for await (const value of res.body) {
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      totalBytes += buf.length;
      if (totalBytes > limit) {
        res.body.destroy?.();
        const err = new Error(`Response body exceeded ${limit} byte limit`);
        err.code = 'RESPONSE_TOO_LARGE';
        throw err;
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
  }

  if (typeof res?.text === 'function') {
    const text = String(await res.text());
    if (Buffer.byteLength(text, 'utf8') > limit) {
      const err = new Error(`Response text exceeded ${limit} byte limit`);
      err.code = 'RESPONSE_TOO_LARGE';
      throw err;
    }
    return text;
  }

  if (typeof res?.json === 'function') {
    const data = await res.json();
    const text = JSON.stringify(data);
    if (Buffer.byteLength(text, 'utf8') > limit) {
      const err = new Error(`Response JSON exceeded ${limit} byte limit`);
      err.code = 'RESPONSE_TOO_LARGE';
      throw err;
    }
    return text;
  }

  return '';
}

async function readJsonLimited(res, maxBytes = MAX_GITHUB_API_JSON_BYTES) {
  if (res?.body || typeof res?.text === 'function') {
    const text = await readResponseTextLimited(res, maxBytes);
    return JSON.parse(text);
  }
  const data = await res.json();
  const byteLen = Buffer.byteLength(JSON.stringify(data) || '', 'utf8');
  if (byteLen > maxBytes) {
    const err = new Error(`Response JSON exceeded ${maxBytes} byte limit`);
    err.code = 'RESPONSE_TOO_LARGE';
    throw err;
  }
  return data;
}

function cancelResponseBodySafe(res) {
  try {
    res?.body?.cancel?.().catch?.(() => {});
    res?.body?.destroy?.();
  } catch {
    // Ignore stream cancel errors
  }
}

async function fetchAssetWithWhitelistRedirects(
  initialUrl,
  repoSlug,
  fetchFn,
  { method = 'GET', headers = {}, timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, signal: externalSignal = null } = {},
) {
  if (typeof fetchFn !== 'function') {
    return { ok: false, status: 0, errorCode: 'fetch_unavailable', finalUrl: '', response: null };
  }
  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_HTTP_TIMEOUT_MS);
  const deadlineMs = Date.now() + effectiveTimeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  timer.unref?.();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else if (typeof externalSignal.addEventListener === 'function') {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let curUrl = String(initialUrl || '').trim();
  try {
    for (let hop = 0; hop <= MAX_ASSET_REDIRECT_HOPS; hop += 1) {
      if (!isAllowedGithubAssetUrl(curUrl, repoSlug)) {
        return { ok: false, status: 0, errorCode: 'disallowed_asset_url', finalUrl: curUrl, response: null };
      }
      const hopTimeoutMs = Math.max(50, deadlineMs - Date.now());
      const res = await fetchFn(curUrl, {
        method,
        redirect: 'manual',
        headers: { 'User-Agent': 'APT-Updater', ...headers },
        signal: controller.signal,
        timeoutMs: hopTimeoutMs,
      });
      const status = Number(res?.status) || 0;
      if (status >= 300 && status < 400) {
        const loc = readResponseHeader(res, 'location');
        cancelResponseBodySafe(res);
        if (!loc) {
          return { ok: false, status, errorCode: 'invalid_redirect', finalUrl: curUrl, response: null };
        }
        if (hop >= MAX_ASSET_REDIRECT_HOPS) {
          return { ok: false, status, errorCode: 'too_many_redirects', finalUrl: curUrl, response: null };
        }
        let nextUrl;
        try {
          nextUrl = new URL(loc, curUrl).toString();
        } catch {
          return { ok: false, status, errorCode: 'invalid_redirect', finalUrl: curUrl, response: null };
        }
        if (!isAllowedGithubAssetUrl(nextUrl, repoSlug)) {
          return { ok: false, status, errorCode: 'disallowed_redirect_url', finalUrl: nextUrl, response: null };
        }
        curUrl = nextUrl;
        continue;
      }
      return {
        ok: status === 200 || status === 206,
        status,
        errorCode: status === 200 || status === 206 ? '' : 'asset_http_error',
        finalUrl: curUrl,
        response: res,
      };
    }
    return { ok: false, status: 0, errorCode: 'too_many_redirects', finalUrl: curUrl, response: null };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      errorCode: err?.name === 'AbortError' ? 'github_timeout' : 'asset_fetch_failed',
      finalUrl: curUrl,
      response: null,
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Probe whether a GitHub release asset URL is reachable using up to 3 whitelisted redirects.
 * Uses HEAD first and falls back to GET with `Range: bytes=0-0` on 405/501 or proxy/HEAD failures.
 */
export async function probeAssetAvailable(
  url,
  repoSlug,
  fetchFn,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
) {
  const headRes = await fetchAssetWithWhitelistRedirects(url, repoSlug, fetchFn, {
    method: 'HEAD',
    timeoutMs,
  });
  if (headRes.ok) {
    cancelResponseBodySafe(headRes.response);
    return {
      ok: true,
      available: true,
      status: headRes.status,
      finalUrl: headRes.finalUrl,
      rateLimited: false,
      errorCode: '',
    };
  }

  const shouldFallbackToRangeGet =
    headRes.status === 405 ||
    headRes.status === 501 ||
    headRes.errorCode === 'asset_fetch_failed';
  if (!shouldFallbackToRangeGet) {
    return {
      ok: false,
      available: false,
      status: headRes.status,
      finalUrl: headRes.finalUrl,
      rateLimited: headRes.status === 403 || headRes.status === 429,
      errorCode: headRes.errorCode,
    };
  }

  const getRes = await fetchAssetWithWhitelistRedirects(url, repoSlug, fetchFn, {
    method: 'GET',
    headers: { Range: 'bytes=0-0' },
    timeoutMs,
  });
  cancelResponseBodySafe(getRes.response);
  return {
    ok: getRes.ok,
    available: getRes.ok,
    status: getRes.status,
    finalUrl: getRes.finalUrl,
    rateLimited: getRes.status === 403 || getRes.status === 429,
    errorCode: getRes.ok ? '' : getRes.errorCode,
  };
}

function parseSha256ChecksumText(rawText, expectedAssetName = '') {
  const lines = String(rawText || '').split(/\r?\n/);
  const cleanExpected = expectedAssetName ? String(expectedAssetName).trim().split('/').pop() : '';
  let sawMismatchedFilename = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([0-9a-f]{64})(?:\s+\*?(.+))?$/i);
    if (!match) continue;
    const hex = match[1].toLowerCase();
    const rawFile = match[2] ? match[2].trim() : '';
    if (!rawFile) {
      return { sha256: hex, errorCode: '' };
    }
    const cleanFile = rawFile.replace(/^\.\//, '').split(/[\\/]/).pop();
    if (!cleanExpected || cleanFile === cleanExpected) {
      return { sha256: hex, errorCode: '' };
    }
    sawMismatchedFilename = true;
  }

  return {
    sha256: '',
    errorCode: sawMismatchedFilename ? 'checksum_filename_mismatch' : 'invalid_checksum',
  };
}

/**
 * Download and parse a `.sha256` checksum text asset (<= 4 KB, <= 3 whitelisted redirects).
 */
export async function fetchChecksumText(
  url,
  repoSlug,
  fetchFn,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  expectedAssetName = '',
) {
  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || DEFAULT_HTTP_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  timer.unref?.();
  let res = null;
  try {
    res = await fetchAssetWithWhitelistRedirects(url, repoSlug, fetchFn, {
      method: 'GET',
      timeoutMs: effectiveTimeoutMs,
      signal: controller.signal,
    });
    if (!res.ok || !res.response) {
      cancelResponseBodySafe(res.response);
      return {
        ok: false,
        status: res.status,
        text: '',
        sha256: '',
        rateLimited: res.status === 403 || res.status === 429,
        errorCode: res.errorCode || 'checksum_fetch_failed',
      };
    }

    let text = '';
    try {
      text = await readResponseTextLimited(res.response, MAX_CHECKSUM_TEXT_BYTES);
    } catch (err) {
      cancelResponseBodySafe(res.response);
      return {
        ok: false,
        status: res.status,
        text: '',
        sha256: '',
        rateLimited: false,
        errorCode:
          err?.name === 'AbortError' || controller.signal.aborted
            ? 'github_timeout'
            : err?.code === 'RESPONSE_TOO_LARGE'
              ? 'checksum_too_large'
              : 'checksum_read_failed',
      };
    }

    const parsed = parseSha256ChecksumText(text, expectedAssetName);
    return {
      ok: Boolean(parsed.sha256),
      status: res.status,
      text,
      sha256: parsed.sha256,
      rateLimited: false,
      errorCode: parsed.errorCode,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Linear O(N) CDATA stripper for Atom XML feeds (prevents CDATA poisoning and regex ReDoS).
 */
export function stripCdata(xml) {
  const src = String(xml ?? '');
  let out = '';
  let pos = 0;
  while (pos < src.length) {
    const start = src.indexOf('<![CDATA[', pos);
    if (start === -1) {
      out += src.slice(pos);
      break;
    }
    out += src.slice(pos, start);
    const end = src.indexOf(']]>', start + 9);
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

function extractTagAttr(tagContent, attrName) {
  const lower = tagContent.toLowerCase();
  const target = `${attrName.toLowerCase()}=`;
  let pos = 0;
  while ((pos = lower.indexOf(target, pos)) !== -1) {
    if (pos > 0 && !/[\s<]/.test(lower[pos - 1])) {
      pos += target.length;
      continue;
    }
    let idx = pos + target.length;
    const quote = tagContent[idx];
    if (quote !== '"' && quote !== "'") {
      pos = idx;
      continue;
    }
    idx += 1;
    const endQuote = tagContent.indexOf(quote, idx);
    if (endQuote === -1) return '';
    return tagContent.slice(idx, endQuote).replace(/&amp;/g, '&').trim();
  }
  return '';
}

function extractHighestTagFromAtom(xmlText, repoSlug) {
  const cleanXml = stripCdata(xmlText);
  const candidates = [];
  let cursor = 0;
  while (cursor < cleanXml.length) {
    const entryStart = cleanXml.indexOf('<entry', cursor);
    if (entryStart === -1) break;
    const entryTagEnd = cleanXml.indexOf('>', entryStart);
    if (entryTagEnd === -1) break;
    const entryEnd = cleanXml.indexOf('</entry>', entryTagEnd + 1);
    if (entryEnd === -1) break;

    const entryBody = cleanXml.slice(entryTagEnd + 1, entryEnd);
    cursor = entryEnd + 8;

    let updatedAt = '';
    const updStart = entryBody.indexOf('<updated>');
    if (updStart !== -1) {
      const updEnd = entryBody.indexOf('</updated>', updStart + 9);
      if (updEnd !== -1) {
        updatedAt = entryBody.slice(updStart + 9, updEnd).trim();
      }
    }

    let linkPos = 0;
    while (linkPos < entryBody.length) {
      const ls = entryBody.indexOf('<link', linkPos);
      if (ls === -1) break;
      const le = entryBody.indexOf('>', ls + 5);
      if (le === -1) break;
      const linkTag = entryBody.slice(ls, le + 1);
      linkPos = le + 1;

      const href = extractTagAttr(linkTag, 'href');
      if (!href || !isAllowedGithubRepoPathUrl(href, repoSlug, '/releases/tag/')) continue;
      let parsedHref;
      try {
        parsedHref = new URL(href);
      } catch {
        continue;
      }
      const segs = parsedHref.pathname.split('/').filter(Boolean);
      if (segs.length !== 5) continue;
      const rawTag = segs[4] || '';
      let decodedTag = '';
      try {
        decodedTag = decodeURIComponent(rawTag).trim();
      } catch {
        continue;
      }
      if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-rc\.(?:0|[1-9]\d*))?$/.test(decodedTag)) {
        continue;
      }
      candidates.push({
        tag: decodedTag,
        url: parsedHref.toString(),
        updatedAt,
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSemver(b.tag, a.tag));
  return candidates[0];
}

function extractSha256FromDigest(rawDigest) {
  const m = String(rawDigest || '').trim().match(/^sha256:([0-9a-f]{64})$/i);
  return m ? m[1].toLowerCase() : '';
}

function buildBundleAssetUrls(repoSlug, tag, version) {
  const cleanVer = stripLeadingV(version || tag);
  const bundleName = `apt-v${cleanVer}.bundle.gz`;
  const checksumName = `${bundleName}.sha256`;
  const baseDownload = `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(tag)}`;
  return {
    bundleName,
    checksumName,
    bundleUrl: `${baseDownload}/${encodeURIComponent(bundleName)}`,
    checksumUrl: `${baseDownload}/${encodeURIComponent(checksumName)}`,
  };
}

async function resolveBundleMetadataFromRelease({
  release,
  manifest,
  targetVersion,
  fetchFn,
  timeoutMs,
}) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  if (assets.length === 0) {
    return { bundleAsset: null, bundleAvailable: false };
  }
  const cleanVer = stripLeadingV(targetVersion || release?.tag_name || '');
  const expectedBundleName = `apt-v${cleanVer}.bundle.gz`;
  const expectedChecksumName = `${expectedBundleName}.sha256`;

  const uploadedAssets = assets.filter(
    (a) => a && typeof a === 'object' && (!a.state || a.state === 'uploaded'),
  );
  const bundleRaw = uploadedAssets.find((a) => String(a.name || '').trim() === expectedBundleName);
  const checksumRaw = uploadedAssets.find((a) => String(a.name || '').trim() === expectedChecksumName);

  if (!bundleRaw) {
    return { bundleAsset: null, bundleAvailable: false };
  }

  const safeBundleUrl = isAllowedGithubAssetUrl(bundleRaw.browser_download_url, manifest.repoSlug)
    ? String(bundleRaw.browser_download_url).trim()
    : '';
  if (!safeBundleUrl) {
    return { bundleAsset: null, bundleAvailable: false };
  }

  const safeChecksumUrl =
    checksumRaw && isAllowedGithubAssetUrl(checksumRaw.browser_download_url, manifest.repoSlug)
      ? String(checksumRaw.browser_download_url).trim()
      : '';

  let sha256 = extractSha256FromDigest(bundleRaw.digest);
  let sha256Source = sha256 ? 'asset_digest' : '';
  if (!sha256 && safeChecksumUrl && typeof fetchFn === 'function') {
    const chk = await fetchChecksumText(
      safeChecksumUrl,
      manifest.repoSlug,
      fetchFn,
      timeoutMs,
      expectedBundleName,
    );
    if (chk.ok && chk.sha256) {
      sha256 = chk.sha256;
      sha256Source = 'checksum_file';
    }
  }

  const bundleAsset = {
    name: expectedBundleName,
    url: safeBundleUrl,
    size: Number(bundleRaw.size) || 0,
    sha256,
    sha256Source,
    checksumName: safeChecksumUrl ? expectedChecksumName : '',
    checksumUrl: safeChecksumUrl,
  };
  return {
    bundleAsset,
    bundleAvailable: Boolean(safeBundleUrl && sha256),
  };
}

function buildFallbackCachedNotes(cachedResult, targetTag, manifest, releaseUrl) {
  if (
    cachedResult &&
    cachedResult.releaseNotesSource === 'github_release' &&
    cachedResult.releaseTag === targetTag
  ) {
    return {
      releaseTag: targetTag,
      releaseName: String(cachedResult.releaseName || targetTag),
      releaseUrl: sanitizeGithubReleaseUrl(cachedResult.releaseUrl, releaseUrl),
      releasePublishedAt: String(cachedResult.releasePublishedAt || ''),
      releaseIsPrerelease: Boolean(cachedResult.releaseIsPrerelease),
      releaseBody: String(cachedResult.releaseBody || ''),
      releaseNotesByLang: {
        en: String(cachedResult.releaseNotesByLang?.en || ''),
        zh: String(cachedResult.releaseNotesByLang?.zh || ''),
      },
      releaseNotesSource: 'github_release',
    };
  }
  return buildFallbackReleaseFields(manifest, releaseUrl);
}

async function resolveFallbackBundleProbe({
  manifest,
  tag,
  targetVersion,
  fetchFn,
  timeoutMs,
}) {
  const { bundleName, checksumName, bundleUrl, checksumUrl } = buildBundleAssetUrls(
    manifest.repoSlug,
    tag,
    targetVersion,
  );
  const [chkRes, probeRes] = await Promise.all([
    fetchChecksumText(checksumUrl, manifest.repoSlug, fetchFn, timeoutMs, bundleName),
    probeAssetAvailable(bundleUrl, manifest.repoSlug, fetchFn, timeoutMs),
  ]);
  const bundleAvailable = Boolean(probeRes.available && chkRes.ok && chkRes.sha256);
  const bundleAsset =
    probeRes.available || chkRes.ok
      ? {
          name: bundleName,
          url: bundleUrl,
          size: 0,
          sha256: chkRes.sha256 || '',
          sha256Source: chkRes.sha256 ? 'checksum_file' : '',
          checksumName: chkRes.ok ? checksumName : '',
          checksumUrl: chkRes.ok ? checksumUrl : '',
        }
      : null;
  return { bundleAsset, bundleAvailable };
}

/**
 * Fallback stable-channel checker via `HEAD https://github.com/<owner>/<repo>/releases/latest` (302 Location).
 */
export async function checkStableReleaseViaWeb({
  manifest,
  localGit = { isGitInstall: false, branch: '', headSha: '', shortSha: '', currentTag: '', isDirty: false, dirtyCount: 0, dirtyFiles: [] },
  channelSource = 'explicit',
  fetchFn,
  timeoutMs = MIN_FALLBACK_BUDGET_MS,
  cachedResult = null,
  nowFn = Date.now,
}) {
  const base = buildBaseStatus(manifest, localGit, 'stable', channelSource);
  const nowIso = new Date(typeof nowFn === 'function' ? Number(nowFn()) : Date.now()).toISOString();
  if (typeof fetchFn !== 'function') {
    return { ...base, ok: false, offline: true, errorCode: 'fetch_unavailable', checkedAt: nowIso };
  }

  const latestWebUrl = `https://github.com/${manifest.repoSlug}/releases/latest`;
  const effectiveTimeout = Math.max(100, Number(timeoutMs) || MIN_FALLBACK_BUDGET_MS);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  timer.unref?.();

  let res;
  try {
    res = await fetchFn(latestWebUrl, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'APT-Updater' },
      signal: controller.signal,
      timeoutMs: effectiveTimeout,
    });
    if (res?.status === 405 || res?.status === 501) {
      cancelResponseBodySafe(res);
      const retryTimeoutMs = Math.max(50, effectiveTimeout - (Date.now() - startedAt));
      res = await fetchFn(latestWebUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': 'APT-Updater' },
        signal: controller.signal,
        timeoutMs: retryTimeoutMs,
      });
      cancelResponseBodySafe(res);
    }
  } catch (err) {
    return {
      ...base,
      ok: false,
      offline: true,
      errorCode: err?.name === 'AbortError' ? 'github_timeout' : 'github_fetch_failed',
      error: err?.message || 'Unable to reach GitHub releases page.',
      checkedAt: nowIso,
    };
  } finally {
    clearTimeout(timer);
  }

  const status = Number(res?.status) || 0;
  if (status === 403 || status === 429) {
    return {
      ...base,
      ok: false,
      offline: false,
      rateLimited: true,
      errorCode: 'rate_limited',
      error: `GitHub web fallback rate-limited (HTTP ${status}).`,
      checkedAt: nowIso,
    };
  }

  const loc = status >= 300 && status < 400 ? readResponseHeader(res, 'location') : '';
  if (!loc) {
    if (status >= 200 && status < 300) {
      return {
        ...base,
        ok: true,
        targetVersion: manifest.version,
        hasUpdate: false,
        canApplyUpdate: false,
        checkSource: 'github_web_fallback',
        rateLimitedFallback: true,
        ...buildFallbackReleaseFields(manifest, manifest.releasesPageUrl),
        checkedAt: nowIso,
      };
    }
    return {
      ...base,
      ok: false,
      offline: false,
      errorCode: 'github_http_error',
      error: `GitHub releases web endpoint returned HTTP ${status || 'error'}.`,
      checkedAt: nowIso,
    };
  }

  let resolvedLoc;
  try {
    resolvedLoc = new URL(loc, latestWebUrl).toString();
  } catch {
    resolvedLoc = '';
  }

  if (!isAllowedGithubRepoPathUrl(resolvedLoc, manifest.repoSlug, '/releases/tag/')) {
    return {
      ...base,
      ok: true,
      targetVersion: manifest.version,
      hasUpdate: false,
      canApplyUpdate: false,
      checkSource: 'github_web_fallback',
      rateLimitedFallback: true,
      ...buildFallbackReleaseFields(manifest, manifest.releasesPageUrl),
      checkedAt: nowIso,
    };
  }

  const segs = new URL(resolvedLoc).pathname.split('/').filter(Boolean);
  let tag = '';
  if (segs.length === 5) {
    try {
      tag = decodeURIComponent(segs[4] || '').trim();
    } catch {
      tag = '';
    }
  }
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)) {
    return {
      ...base,
      ok: true,
      targetVersion: manifest.version,
      hasUpdate: false,
      canApplyUpdate: false,
      checkSource: 'github_web_fallback',
      rateLimitedFallback: true,
      ...buildFallbackReleaseFields(manifest, manifest.releasesPageUrl),
      checkedAt: nowIso,
    };
  }

  const targetVersion = stripLeadingV(tag);
  const hasUpdate = Boolean(
    targetVersion && manifest.version && compareSemver(targetVersion, manifest.version) > 0,
  );
  const remainingBudget = Math.max(200, effectiveTimeout - (Date.now() - startedAt));
  const { bundleAsset, bundleAvailable } = await resolveFallbackBundleProbe({
    manifest,
    tag,
    targetVersion,
    fetchFn,
    timeoutMs: remainingBudget,
  });

  const notesFields = buildFallbackCachedNotes(cachedResult, tag, manifest, resolvedLoc);
  return {
    ...base,
    ...notesFields,
    ok: true,
    targetRef: tag,
    targetVersion,
    latestTag: tag,
    hasUpdate,
    canApplyUpdate: Boolean(
      hasUpdate && bundleAvailable && bundleAsset?.url && (bundleAsset?.sha256 || bundleAsset?.checksumUrl),
    ),
    bundleAsset,
    bundleAvailable,
    checkSource: 'github_web_fallback',
    rateLimitedFallback: true,
    rateLimited: false,
    checkedAt: nowIso,
  };
}

/**
 * Fallback dev-channel checker via `GET https://github.com/<owner>/<repo>/releases.atom` (<= 512 KB).
 */
export async function checkDevReleaseViaAtom({
  manifest,
  localGit = { isGitInstall: false, branch: '', headSha: '', shortSha: '', currentTag: '', isDirty: false, dirtyCount: 0, dirtyFiles: [] },
  channelSource = 'explicit',
  fetchFn,
  timeoutMs = MIN_FALLBACK_BUDGET_MS,
  cachedResult = null,
  nowFn = Date.now,
}) {
  const base = buildBaseStatus(manifest, localGit, 'dev', channelSource);
  const nowIso = new Date(typeof nowFn === 'function' ? Number(nowFn()) : Date.now()).toISOString();
  if (typeof fetchFn !== 'function') {
    return { ...base, ok: false, offline: true, errorCode: 'fetch_unavailable', checkedAt: nowIso };
  }

  const atomUrl = `https://github.com/${manifest.repoSlug}/releases.atom`;
  const effectiveTimeout = Math.max(100, Number(timeoutMs) || MIN_FALLBACK_BUDGET_MS);
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  timer.unref?.();

  let xmlText = '';
  try {
    let res;
    try {
      res = await fetchFn(atomUrl, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/atom+xml, application/xml, text/xml',
          'User-Agent': 'APT-Updater',
        },
        signal: controller.signal,
        timeoutMs: effectiveTimeout,
      });
    } catch (err) {
      return {
        ...base,
        ok: false,
        offline: true,
        errorCode: err?.name === 'AbortError' ? 'github_timeout' : 'github_fetch_failed',
        error: err?.message || 'Unable to reach GitHub releases.atom feed.',
        checkedAt: nowIso,
      };
    }

    const status = Number(res?.status) || 0;
    if (status === 403 || status === 429) {
      cancelResponseBodySafe(res);
      return {
        ...base,
        ok: false,
        offline: false,
        rateLimited: true,
        errorCode: 'rate_limited',
        error: `GitHub releases.atom rate-limited (HTTP ${status}).`,
        checkedAt: nowIso,
      };
    }

    if (!res?.ok) {
      cancelResponseBodySafe(res);
      return {
        ...base,
        ok: false,
        offline: false,
        errorCode: 'github_http_error',
        error: `GitHub releases.atom returned HTTP ${status || 'error'}.`,
        checkedAt: nowIso,
      };
    }

    try {
      xmlText = await readResponseTextLimited(res, MAX_GITHUB_ATOM_BYTES);
    } catch (err) {
      cancelResponseBodySafe(res);
      return {
        ...base,
        ok: false,
        offline: err?.name === 'AbortError' || controller.signal.aborted,
        errorCode:
          err?.name === 'AbortError' || controller.signal.aborted
            ? 'github_timeout'
            : err?.code === 'RESPONSE_TOO_LARGE'
              ? 'github_response_too_large'
              : 'github_parse_error',
        error: err?.message || 'Failed to read GitHub releases.atom feed.',
        checkedAt: nowIso,
      };
    }
  } finally {
    clearTimeout(timer);
  }

  const chosen = extractHighestTagFromAtom(xmlText, manifest.repoSlug);
  if (!chosen) {
    return {
      ...base,
      ok: true,
      targetVersion: manifest.version,
      hasUpdate: false,
      canApplyUpdate: false,
      checkSource: 'github_atom_fallback',
      rateLimitedFallback: true,
      ...buildFallbackReleaseFields(manifest, manifest.releasesPageUrl),
      checkedAt: nowIso,
    };
  }

  const targetVersion = stripLeadingV(chosen.tag);
  const hasUpdate = Boolean(
    targetVersion && manifest.version && compareSemver(targetVersion, manifest.version) > 0,
  );
  const remainingBudget = Math.max(200, effectiveTimeout - (Date.now() - startedAt));
  const { bundleAsset, bundleAvailable } = await resolveFallbackBundleProbe({
    manifest,
    tag: chosen.tag,
    targetVersion,
    fetchFn,
    timeoutMs: remainingBudget,
  });

  const notesFields = buildFallbackCachedNotes(cachedResult, chosen.tag, manifest, chosen.url);
  return {
    ...base,
    ...notesFields,
    ok: true,
    targetRef: chosen.tag,
    targetVersion,
    latestTag: chosen.tag,
    hasUpdate,
    canApplyUpdate: Boolean(
      hasUpdate && bundleAvailable && bundleAsset?.url && (bundleAsset?.sha256 || bundleAsset?.checksumUrl),
    ),
    latestCommitDate: chosen.updatedAt || notesFields.releasePublishedAt || '',
    bundleAsset,
    bundleAvailable,
    checkSource: 'github_atom_fallback',
    rateLimitedFallback: true,
    rateLimited: false,
    checkedAt: nowIso,
  };
}

async function fetchGithubJson(url, fetchFn, timeoutMs = DEFAULT_RELEASE_NOTES_TIMEOUT_MS) {
  if (typeof fetchFn !== 'function') {
    return { ok: false, status: 0, errorCode: 'fetch_unavailable', data: null };
  }
  const effectiveTimeoutMs = Math.max(
    50,
    Number(timeoutMs) || DEFAULT_RELEASE_NOTES_TIMEOUT_MS,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  timer.unref?.();
  try {
    let response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'APT-Updater',
        },
        signal: controller.signal,
        timeoutMs: effectiveTimeoutMs,
      });
    } catch (err) {
      return {
        ok: false,
        status: 0,
        errorCode: err?.name === 'AbortError' ? 'github_timeout' : 'github_fetch_failed',
        data: null,
      };
    }

    if (!response?.ok) {
      cancelResponseBodySafe(response);
      return {
        ok: false,
        status: Number(response?.status) || 500,
        errorCode: 'github_http_error',
        data: null,
      };
    }

    try {
      const data = await readJsonLimited(response, MAX_GITHUB_API_JSON_BYTES);
      return { ok: true, status: Number(response.status) || 200, errorCode: '', data };
    } catch (err) {
      cancelResponseBodySafe(response);
      return {
        ok: false,
        status: err?.name === 'AbortError' || controller.signal.aborted ? 0 : Number(response.status) || 200,
        errorCode:
          err?.name === 'AbortError' || controller.signal.aborted ? 'github_timeout' : 'github_parse_error',
        data: null,
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

function pickLatestValidRelease(releases, { includePrerelease = true } = {}) {
  const list = Array.isArray(releases)
    ? releases.filter((r) => r && !r.draft && Boolean(parseSemver(r.tag_name || r.name)))
    : [];
  const candidates = includePrerelease
    ? list
    : list.filter((r) => {
        const parsed = parseSemver(r.tag_name || r.name);
        return !r.prerelease && parsed && parsed.prerelease.length === 0;
      });
  if (!candidates.length) return null;
  const sorted = [...candidates].sort((a, b) => {
    const cmp = compareSemver(b.tag_name || b.name, a.tag_name || a.name);
    if (cmp !== 0) return cmp;
    return String(b.published_at || '').localeCompare(String(a.published_at || ''));
  });
  return sorted[0] || null;
}

function isAbortOrRateLimitFailure(res) {
  return res.status === 0 || res.status === 403 || res.status === 429;
}

async function fetchGithubReleaseForGitTarget({
  manifest,
  localGit,
  channel,
  target,
  targetVersion = '',
  currentVersion = '',
  hasUpdate = false,
  fallbackUrl,
  fetchFn,
  timeoutMs = DEFAULT_RELEASE_NOTES_TIMEOUT_MS,
}) {
  const remoteSlug = canonicalizeGithubRepoSlug(parseGithubRepoSlug(localGit.remoteUrl));
  if (!remoteSlug || typeof fetchFn !== 'function') {
    return buildFallbackReleaseFields(manifest, fallbackUrl);
  }

  const repoSlug = manifest.repoSlug || remoteSlug;
  const apiBase = `https://api.github.com/repos/${repoSlug}`;

  try {
    if (channel === 'stable') {
      const candidateTag =
        target.latestTag && /^v\d+\.\d+\.\d+$/i.test(target.latestTag) ? target.latestTag : '';
      if (candidateTag) {
        const tagRes = await fetchGithubJson(
          `${apiBase}/releases/tags/${encodeURIComponent(candidateTag)}`,
          fetchFn,
          timeoutMs,
        );
        if (tagRes.ok && tagRes.data && !tagRes.data.draft && !tagRes.data.prerelease) {
          return buildReleaseFields(tagRes.data, manifest, fallbackUrl);
        }
        if (isAbortOrRateLimitFailure(tagRes)) {
          return buildFallbackReleaseFields(manifest, fallbackUrl);
        }
      }

      const latestRes = await fetchGithubJson(`${apiBase}/releases/latest`, fetchFn, timeoutMs);
      if (latestRes.ok && latestRes.data && !latestRes.data.draft && !latestRes.data.prerelease) {
        const latestReleaseTag = String(latestRes.data.tag_name || '').trim();
        if (
          (candidateTag &&
            (!latestReleaseTag || compareSemver(latestReleaseTag, candidateTag) < 0)) ||
          (targetVersion &&
            (!latestReleaseTag || compareSemver(latestReleaseTag, targetVersion) < 0))
        ) {
          return buildFallbackReleaseFields(manifest, fallbackUrl);
        }
        return buildReleaseFields(latestRes.data, manifest, fallbackUrl);
      }
      return buildFallbackReleaseFields(manifest, fallbackUrl);
    }

    // dev channel: exact tag on target commit first, otherwise recent 10 releases (including prereleases)
    const exactTag =
      target.exactTag && /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/i.test(target.exactTag)
        ? target.exactTag
        : '';
    if (exactTag) {
      const tagRes = await fetchGithubJson(
        `${apiBase}/releases/tags/${encodeURIComponent(exactTag)}`,
        fetchFn,
        timeoutMs,
      );
      if (tagRes.ok && tagRes.data && !tagRes.data.draft) {
        return buildReleaseFields(tagRes.data, manifest, fallbackUrl);
      }
      if (isAbortOrRateLimitFailure(tagRes)) {
        return buildFallbackReleaseFields(manifest, fallbackUrl);
      }
    }

    const listRes = await fetchGithubJson(
      `${apiBase}/releases?per_page=10`,
      fetchFn,
      timeoutMs,
    );
    if (listRes.ok) {
      const chosen = pickLatestValidRelease(listRes.data, { includePrerelease: true });
      if (chosen) {
        const chosenTag = String(chosen.tag_name || '').trim();
        const isStaleForDev =
          !chosenTag ||
          (targetVersion && compareSemver(chosenTag, targetVersion) < 0) ||
          (hasUpdate && currentVersion && compareSemver(chosenTag, currentVersion) <= 0) ||
          (!chosen.prerelease &&
            !exactTag &&
            ((target.latestTag && chosenTag === target.latestTag) || hasUpdate));
        if (isStaleForDev) {
          return buildFallbackReleaseFields(manifest, fallbackUrl);
        }
        return buildReleaseFields(chosen, manifest, fallbackUrl);
      }
    }
  } catch {
    // Release notes lookup must never fail Git update checks
  }
  return buildFallbackReleaseFields(manifest, fallbackUrl);
}

async function runGitUpdateCheck({
  pluginDir,
  manifest,
  localGit,
  channel,
  channelSource,
  remoteName,
  timeoutMs,
  httpTimeoutMs = DEFAULT_RELEASE_NOTES_TIMEOUT_MS,
  fetchFn = globalThis.fetch,
  hasExplicitFetch = false,
  cachedResult = null,
  skipFetch = false,
}) {
  const base = buildBaseStatus(manifest, localGit, channel, channelSource);

  if (!localGit.hasOrigin) {
    return {
      ...base,
      ok: false,
      offline: false,
      errorCode: 'no_remote',
      error: `Git remote "${remoteName}" is not configured.`,
      checkedAt: new Date().toISOString(),
    };
  }

  if (!skipFetch) {
    const fetchRes = await runGitResult(
      ['fetch', remoteName, '--tags', '--force'],
      pluginDir,
      timeoutMs,
    );
    if (!fetchRes.ok) {
      return {
        ...base,
        ok: false,
        offline: true,
        errorCode: 'fetch_failed',
        error: fetchRes.error || `git fetch ${remoteName} failed`,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  const target = await resolveGitTargetRef(pluginDir, channel, remoteName);
  if (!target.ok) {
    return {
      ...base,
      ok: false,
      errorCode: target.errorCode,
      error: target.error,
      checkedAt: new Date().toISOString(),
    };
  }

  const [shortRes, countRes, logRes, remoteManifestVersion] = await Promise.all([
    runGitResult(['rev-parse', '--short', target.targetSha], pluginDir, 5000),
    runGitResult(['rev-list', '--left-right', '--count', `HEAD...${target.targetSha}`], pluginDir, 5000),
    runGitResult(['log', '-1', '--pretty=format:%s%n%cI', target.targetSha], pluginDir, 5000),
    readVersionAtGitCommit(pluginDir, target.targetSha),
  ]);

  let aheadCount = 0;
  let behindCount = 0;
  if (countRes.ok) {
    const parts = countRes.stdout.trim().split(/\s+/);
    aheadCount = Number(parts[0]) || 0;
    behindCount = Number(parts[1]) || 0;
  }

  let recentCommits = [];
  if (behindCount > 0) {
    const recentRes = await runGitResult(
      ['log', '--no-decorate', '--pretty=format:%h %s', '-n', '5', `HEAD..${target.targetSha}`],
      pluginDir,
      5000,
    );
    if (recentRes.ok) {
      recentCommits = recentRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  const logLines = logRes.ok ? logRes.stdout.split(/\r?\n/) : [];
  const latestCommitSubject = String(logLines[0] || '').trim();
  const latestCommitDate = String(logLines[1] || '').trim();

  let targetVersion = remoteManifestVersion || '';
  if (target.latestTag && /^v\d+\.\d+\.\d+/.test(target.latestTag)) {
    const tagVer = stripLeadingV(target.latestTag);
    if (!targetVersion || (channel === 'stable' && compareSemver(tagVer, targetVersion) > 0)) {
      targetVersion = tagVer;
    }
  }
  if (!targetVersion) targetVersion = manifest.version;

  const channelMismatch = Boolean(target.targetBranch && localGit.branch !== target.targetBranch);
  const versionNewer = Boolean(
    targetVersion && manifest.version && compareSemver(targetVersion, manifest.version) > 0,
  );
  const hasUpdate = Boolean(behindCount > 0 || versionNewer);
  const canApplyUpdate = Boolean(hasUpdate || channelMismatch);

  const fallbackReleaseUrl =
    target.latestTag && /^v\d+\.\d+\.\d+/i.test(target.latestTag)
      ? `https://github.com/${manifest.repoSlug}/releases/tag/${encodeURIComponent(target.latestTag)}`
      : manifest.releasesPageUrl;

  let releaseFields;
  if (
    skipFetch &&
    !hasExplicitFetch &&
    cachedResult &&
    cachedResult.releaseNotesSource === 'github_release' &&
    (!target.latestTag || cachedResult.releaseTag === target.latestTag) &&
    (!targetVersion ||
      !cachedResult.releaseTag ||
      compareSemver(cachedResult.releaseTag, targetVersion) >= 0) &&
    (!hasUpdate ||
      !manifest.version ||
      !cachedResult.releaseTag ||
      compareSemver(cachedResult.releaseTag, manifest.version) > 0)
  ) {
    releaseFields = {
      releaseTag: String(cachedResult.releaseTag || ''),
      releaseName: String(cachedResult.releaseName || ''),
      releaseUrl: sanitizeGithubReleaseUrl(cachedResult.releaseUrl, fallbackReleaseUrl),
      releasePublishedAt: String(cachedResult.releasePublishedAt || ''),
      releaseIsPrerelease: Boolean(cachedResult.releaseIsPrerelease),
      releaseBody: String(cachedResult.releaseBody || ''),
      releaseNotesByLang: {
        en: String(cachedResult.releaseNotesByLang?.en || ''),
        zh: String(cachedResult.releaseNotesByLang?.zh || ''),
      },
      releaseNotesSource: 'github_release',
    };
  } else {
    releaseFields = await fetchGithubReleaseForGitTarget({
      manifest,
      localGit,
      channel,
      target,
      targetVersion,
      currentVersion: manifest.version,
      hasUpdate,
      fallbackUrl: fallbackReleaseUrl,
      fetchFn,
      timeoutMs: httpTimeoutMs,
    });
  }

  const hasCommitsBeyondRelease = Boolean(
    releaseFields.releaseNotesSource === 'github_release' &&
      behindCount > 0 &&
      (!target.exactTag ||
        (releaseFields.releaseTag && target.exactTag !== releaseFields.releaseTag)),
  );

  return {
    ...base,
    ok: true,
    targetBranch: target.targetBranch,
    targetRef: target.targetRef,
    targetVersion,
    targetSha: target.targetSha,
    targetShortSha: shortRes.ok ? shortRes.stdout.trim() : target.targetSha.slice(0, 7),
    latestTag: target.latestTag,
    targetExactTag: target.exactTag || '',
    behindCount,
    aheadCount,
    channelMismatch,
    hasUpdate,
    canApplyUpdate,
    hasCommitsBeyondRelease,
    summary: latestCommitSubject,
    recentCommits,
    latestCommitDate,
    ...releaseFields,
    checkedAt: new Date().toISOString(),
  };
}

async function runGithubReleaseCheck({
  manifest,
  localGit,
  channel,
  channelSource,
  fetchFn = globalThis.fetch,
  githubApiUrl = '',
  timeoutMs = DEFAULT_NONGIT_TOTAL_TIMEOUT_MS,
  cachedResult = null,
  nowFn = Date.now,
}) {
  const base = buildBaseStatus(manifest, localGit, channel, channelSource);
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const apiUrl = githubApiUrl || manifest.releasesApiUrl;

  if (typeof fetchFn !== 'function') {
    return {
      ...base,
      ok: false,
      offline: true,
      errorCode: 'fetch_unavailable',
      error: 'Fetch API is unavailable in this runtime.',
      checkedAt: nowIso,
    };
  }

  const totalBudgetMs = Math.max(200, Number(timeoutMs) || DEFAULT_NONGIT_TOTAL_TIMEOUT_MS);
  const apiBudgetMs =
    totalBudgetMs >= DEFAULT_NONGIT_TOTAL_TIMEOUT_MS
      ? MAX_NONGIT_API_TIMEOUT_MS
      : Math.max(100, Math.floor(totalBudgetMs * 0.6));
  const startedAt = Date.now();
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), apiBudgetMs);
  timer.unref?.();
  const clearApiTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  let response;
  let parsedPayload;
  try {
    try {
      response = await fetchFn(apiUrl, {
        method: 'GET',
        redirect: 'error',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'APT-Updater',
        },
        signal: controller.signal,
        timeoutMs: apiBudgetMs,
      });
    } catch (err) {
      return {
        ...base,
        ok: false,
        offline: true,
        errorCode: err?.name === 'AbortError' ? 'github_timeout' : 'github_fetch_failed',
        error:
          err?.name === 'AbortError'
            ? 'Timed out while reaching GitHub Releases API.'
            : err?.message || 'Unable to reach GitHub Releases API.',
        checkedAt: nowIso,
      };
    }

    const status = Number(response?.status) || 0;
    if (status === 403 || status === 429) {
      clearApiTimer();
      cancelResponseBodySafe(response);
      const remainingBudget = Math.max(
        totalBudgetMs >= DEFAULT_NONGIT_TOTAL_TIMEOUT_MS ? MIN_FALLBACK_BUDGET_MS : 200,
        totalBudgetMs - (Date.now() - startedAt),
      );
      const fallbackRes =
        channel === 'dev'
          ? await checkDevReleaseViaAtom({
              manifest,
              localGit,
              channelSource,
              fetchFn,
              timeoutMs: remainingBudget,
              cachedResult,
              nowFn,
            })
          : await checkStableReleaseViaWeb({
              manifest,
              localGit,
              channelSource,
              fetchFn,
              timeoutMs: remainingBudget,
              cachedResult,
              nowFn,
            });
      if (fallbackRes.rateLimited) {
        return {
          ...base,
          ok: false,
          offline: false,
          rateLimited: true,
          errorCode: 'rate_limited',
          error: 'GitHub API rate limit exceeded. Please try again later.',
          checkedAt: nowIso,
        };
      }
      return fallbackRes;
    }

    if (!response?.ok) {
      cancelResponseBodySafe(response);
      return {
        ...base,
        ok: false,
        offline: false,
        errorCode: 'github_http_error',
        error: `GitHub Releases API returned HTTP ${status || 'error'}.`,
        checkedAt: nowIso,
      };
    }

    try {
      parsedPayload = await readJsonLimited(response, MAX_GITHUB_API_JSON_BYTES);
    } catch (err) {
      cancelResponseBodySafe(response);
      const isTimeout = err?.name === 'AbortError' || controller.signal.aborted;
      return {
        ...base,
        ok: false,
        offline: isTimeout,
        errorCode: isTimeout ? 'github_timeout' : 'github_parse_error',
        error: isTimeout
          ? 'Timed out while reading GitHub Releases API response.'
          : 'Invalid JSON response from GitHub Releases API.',
        checkedAt: nowIso,
      };
    }
  } finally {
    clearApiTimer();
  }

  const releaseList = Array.isArray(parsedPayload)
    ? parsedPayload
    : parsedPayload && typeof parsedPayload === 'object'
      ? [parsedPayload]
      : [];
  let chosen = pickLatestValidRelease(releaseList, { includePrerelease: channel === 'dev' });

  if (!chosen && channel === 'stable' && !githubApiUrl && Array.isArray(parsedPayload) && parsedPayload.length >= 20) {
    const latestRes = await fetchGithubJson(
      `https://api.github.com/repos/${manifest.repoSlug}/releases/latest`,
      fetchFn,
      Math.max(200, totalBudgetMs - (Date.now() - startedAt)),
    );
    if (latestRes.ok && latestRes.data && !latestRes.data.draft && !latestRes.data.prerelease) {
      chosen = latestRes.data;
    } else if (latestRes.status === 403 || latestRes.status === 429) {
      const fbRes = await checkStableReleaseViaWeb({
        manifest,
        localGit,
        channelSource,
        fetchFn,
        timeoutMs: Math.max(200, totalBudgetMs - (Date.now() - startedAt)),
        cachedResult,
        nowFn,
      });
      if (!fbRes.rateLimited) return fbRes;
    }
  }

  if (!chosen) {
    return {
      ...base,
      ok: true,
      targetVersion: manifest.version,
      hasUpdate: false,
      canApplyUpdate: false,
      summary: '',
      checkSource: 'github_api',
      ...buildFallbackReleaseFields(manifest, manifest.releasesPageUrl),
      checkedAt: nowIso,
    };
  }

  const latestTag = String(chosen.tag_name || '').trim();
  const targetVersion = stripLeadingV(latestTag) || manifest.version;
  const hasUpdate = Boolean(
    targetVersion && manifest.version && compareSemver(targetVersion, manifest.version) > 0,
  );
  const releaseFields = buildReleaseFields(chosen, manifest, manifest.releasesPageUrl);
  const remainingForAsset = Math.max(200, totalBudgetMs - (Date.now() - startedAt));
  const { bundleAsset, bundleAvailable } = await resolveBundleMetadataFromRelease({
    release: chosen,
    manifest,
    targetVersion,
    fetchFn,
    timeoutMs: remainingForAsset,
  });

  return {
    ...base,
    ok: true,
    targetRef: latestTag,
    targetVersion,
    latestTag,
    hasUpdate,
    canApplyUpdate: Boolean(
      hasUpdate && bundleAvailable && bundleAsset?.url && (bundleAsset?.sha256 || bundleAsset?.checksumUrl),
    ),
    bundleAsset,
    bundleAvailable,
    checkSource: 'github_api',
    rateLimitedFallback: false,
    rateLimited: false,
    summary: extractReleaseSummary(chosen),
    latestCommitDate: String(chosen.published_at || '').trim(),
    ...releaseFields,
    checkedAt: nowIso,
  };
}

function resolveUpdaterFetchFn({
  fetchImpl,
  fetchFn,
  totalTimeoutMs,
}) {
  if (fetchImpl !== undefined) return { hasExplicitFetch: true, resolvedFetch: fetchImpl };
  if (fetchFn !== undefined) return { hasExplicitFetch: true, resolvedFetch: fetchFn };
  return {
    hasExplicitFetch: false,
    resolvedFetch: createUpdaterFetcher({
      totalTimeoutMs: Math.max(200, Number(totalTimeoutMs) || DEFAULT_NONGIT_TOTAL_TIMEOUT_MS),
    }),
  };
}

export async function checkPluginUpdate({
  channel = '',
  force = true,
  persistChannel = true,
  pluginDir = '',
  stateDir = '',
  remoteName = 'origin',
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  autoPolicy = false,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  httpTimeoutMs = undefined,
  fetchFn = undefined,
  fetchImpl = undefined,
  githubApiUrl = '',
  skipFetch = false,
  nowFn = Date.now,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const localGit = await inspectLocalGit(resolvedPluginDir, remoteName);
  const effectiveHttpTimeoutMs =
    httpTimeoutMs !== undefined
      ? Number(httpTimeoutMs) || DEFAULT_HTTP_TIMEOUT_MS
      : localGit.isGitInstall
        ? DEFAULT_HTTP_TIMEOUT_MS
        : DEFAULT_NONGIT_TOTAL_TIMEOUT_MS;
  const { hasExplicitFetch, resolvedFetch } = resolveUpdaterFetchFn({
    fetchImpl,
    fetchFn,
    totalTimeoutMs: effectiveHttpTimeoutMs,
  });

  const manifest = readPluginManifest(resolvedPluginDir, localGit.remoteUrl);
  const { channel: effectiveChannel, channelSource } = resolveChannelChoice(channel, localGit);
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();

  if (persistChannel && normalizeUpdateChannel(channel)) {
    try {
      saveSettings({ updateChannel: effectiveChannel });
    } catch {
      // Ignore non-fatal settings persistence failure
    }
  }

  const cached = readCachedEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel);
  const checkMeta = readUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel);
  if (
    !force &&
    isCacheEntryValidForLocal(cached, manifest, localGit, cacheTtlMs, { nowMs, autoPolicy })
  ) {
    const baseCached = {
      ...hydrateCachedResult(cached.result, manifest),
      channel: effectiveChannel,
      channelSource,
      isDirty: localGit.isDirty,
      dirtyCount: localGit.dirtyCount,
      dirtyFiles: localGit.dirtyFiles,
      fromCache: true,
      cacheFresh: true,
      checking: false,
    };
    const dismissInfo = evaluateDismissState(
      resolvedStateDir,
      resolvedPluginDir,
      effectiveChannel,
      checkMeta,
      baseCached,
      manifest,
      localGit,
    );
    return {
      ...baseCached,
      isDismissed: dismissInfo.isDismissed,
      dismissedVersion: dismissInfo.dismissedVersion,
      dismissedAt: dismissInfo.dismissedAt,
    };
  }

  const flightKey = `${resolvedStateDir}::${makeCacheEntryKey(resolvedPluginDir, effectiveChannel)}`;
  if (!skipFetch && !hasExplicitFetch && inFlightChecks.has(flightKey)) {
    return inFlightChecks.get(flightKey);
  }

  const runPromise = (async () => {
    const result = localGit.isGitInstall
      ? await runGitUpdateCheck({
          pluginDir: resolvedPluginDir,
          manifest,
          localGit,
          channel: effectiveChannel,
          channelSource,
          remoteName,
          timeoutMs,
          httpTimeoutMs: effectiveHttpTimeoutMs,
          fetchFn: resolvedFetch,
          hasExplicitFetch,
          cachedResult: cached?.result || null,
          skipFetch,
        })
      : await runGithubReleaseCheck({
          manifest,
          localGit,
          channel: effectiveChannel,
          channelSource,
          fetchFn: resolvedFetch,
          githubApiUrl,
          timeoutMs: effectiveHttpTimeoutMs,
          cachedResult: cached?.result || null,
          nowFn,
        });

    const checkNowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
    if (result.ok) {
      const cacheKind =
        !localGit.isGitInstall && result.hasUpdate && !result.bundleAvailable
          ? 'missing_bundle'
          : 'normal';
      const entryTtlMs =
        cacheKind === 'missing_bundle' ? AUTO_MISSING_BUNDLE_CACHE_TTL_MS : AUTO_NORMAL_CACHE_TTL_MS;
      writeCachedEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel, {
        checkedAt: result.checkedAt,
        isGitInstall: localGit.isGitInstall,
        localVersion: manifest.version,
        localHeadSha: localGit.headSha,
        localBranch: localGit.branch,
        cacheKind,
        ttlMs: entryTtlMs,
        result,
      });
      writeUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel, {
        rateLimitBackoffUntilMs: 0,
        ...(autoPolicy ? { lastAutoCheckAtMs: checkNowMs } : {}),
      });
    } else if (result.errorCode === 'rate_limited' || result.rateLimited) {
      writeUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel, {
        rateLimitBackoffUntilMs: checkNowMs + RATE_LIMIT_BACKOFF_TTL_MS,
        ...(autoPolicy ? { lastAutoCheckAtMs: checkNowMs } : {}),
      });
    } else if (autoPolicy) {
      writeUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel, {
        lastAutoCheckAtMs: checkNowMs,
      });
    }

    const latestCheckMeta = readUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel);
    const dismissInfo = evaluateDismissState(
      resolvedStateDir,
      resolvedPluginDir,
      effectiveChannel,
      latestCheckMeta,
      result,
      manifest,
      localGit,
    );

    return {
      ...result,
      isDismissed: dismissInfo.isDismissed,
      dismissedVersion: dismissInfo.dismissedVersion,
      dismissedAt: dismissInfo.dismissedAt,
      fromCache: false,
      cacheFresh: result.ok,
      checking: false,
    };
  })();

  if (!skipFetch && !hasExplicitFetch) {
    inFlightChecks.set(flightKey, runPromise);
  }
  try {
    return await runPromise;
  } finally {
    if (!skipFetch && !hasExplicitFetch && inFlightChecks.get(flightKey) === runPromise) {
      inFlightChecks.delete(flightKey);
    }
  }
}

export async function getPluginUpdateStatus({
  channel = '',
  backgroundRefresh = false,
  autoPolicy = false,
  readOnly = false,
  pluginDir = '',
  stateDir = '',
  remoteName = 'origin',
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  httpTimeoutMs = undefined,
  fetchFn = undefined,
  fetchImpl = undefined,
  githubApiUrl = '',
  nowFn = Date.now,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const localGit = await inspectLocalGit(resolvedPluginDir, remoteName);
  const manifest = readPluginManifest(resolvedPluginDir, localGit.remoteUrl);
  const { channel: effectiveChannel, channelSource } = resolveChannelChoice(channel, localGit);
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();

  const flightKey = `${resolvedStateDir}::${makeCacheEntryKey(resolvedPluginDir, effectiveChannel)}`;
  const cached = readCachedEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel);
  const checkMeta = readUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel);
  const backoffUntilMs = Number(checkMeta?.rateLimitBackoffUntilMs) || 0;
  const inRateLimitBackoff = Boolean(autoPolicy && backoffUntilMs > nowMs);
  const cacheFresh = isCacheEntryValidForLocal(cached, manifest, localGit, cacheTtlMs, {
    nowMs,
    autoPolicy,
  });

  let status;
  if (cacheFresh && cached?.result) {
    status = {
      ...hydrateCachedResult(cached.result, manifest),
      channel: effectiveChannel,
      channelSource,
      currentVersion: manifest.version,
      currentBranch: localGit.branch,
      currentSha: localGit.headSha,
      currentShortSha: localGit.shortSha,
      isDirty: localGit.isDirty,
      dirtyCount: localGit.dirtyCount,
      dirtyFiles: localGit.dirtyFiles,
      fromCache: true,
      cacheFresh: true,
      checking: inFlightChecks.has(flightKey),
    };
  } else {
    const base = buildBaseStatus(manifest, localGit, effectiveChannel, channelSource);
    const sameLocal =
      cached?.result &&
      String(cached.localVersion || '') === String(manifest.version || '') &&
      Boolean(cached.isGitInstall) === Boolean(localGit.isGitInstall) &&
      (!localGit.isGitInstall ||
        (String(cached.localHeadSha || '') === String(localGit.headSha || '') &&
          String(cached.localBranch || '') === String(localGit.branch || '')));

    status = sameLocal
      ? {
          ...hydrateCachedResult(cached.result, manifest),
          channel: effectiveChannel,
          channelSource,
          isDirty: localGit.isDirty,
          dirtyCount: localGit.dirtyCount,
          dirtyFiles: localGit.dirtyFiles,
          fromCache: true,
          cacheFresh: false,
          checking: inFlightChecks.has(flightKey),
        }
      : {
          ...base,
          channelMismatch: Boolean(
            localGit.isGitInstall && localGit.branch && localGit.branch !== base.targetBranch,
          ),
          canApplyUpdate: Boolean(
            localGit.isGitInstall && localGit.branch && localGit.branch !== base.targetBranch,
          ),
          fromCache: false,
          cacheFresh: false,
          checking: inFlightChecks.has(flightKey),
        };

    if (inRateLimitBackoff) {
      status.rateLimited = true;
      status.rateLimitBackoff = true;
      status.rateLimitBackoffUntil = new Date(backoffUntilMs).toISOString();
    } else if (!readOnly && backgroundRefresh && !inFlightChecks.has(flightKey)) {
      status.checking = true;
      checkPluginUpdate({
        channel: effectiveChannel,
        force: true,
        persistChannel: false,
        pluginDir: resolvedPluginDir,
        stateDir: resolvedStateDir,
        remoteName,
        cacheTtlMs,
        autoPolicy,
        timeoutMs,
        ...(httpTimeoutMs !== undefined ? { httpTimeoutMs } : {}),
        ...(fetchFn !== undefined ? { fetchFn } : {}),
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
        githubApiUrl,
        nowFn,
      }).catch(() => {});
    }
  }

  const dismissInfo = evaluateDismissState(
    resolvedStateDir,
    resolvedPluginDir,
    effectiveChannel,
    checkMeta,
    status,
    manifest,
    localGit,
    { readOnly },
  );

  return {
    ...status,
    isDismissed: dismissInfo.isDismissed,
    dismissedVersion: dismissInfo.dismissedVersion,
    dismissedAt: dismissInfo.dismissedAt,
  };
}

/**
 * Persist or clear `dismissedVersion` / `dismissedTargetSha` for a plugin directory + channel slot.
 */
export async function setPluginUpdateDismissed({
  dismissed = true,
  version = '',
  targetSha = '',
  channel = '',
  pluginDir = '',
  stateDir = '',
  remoteName = 'origin',
  nowFn = Date.now,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const localGit = await inspectLocalGit(resolvedPluginDir, remoteName);
  const manifest = readPluginManifest(resolvedPluginDir, localGit.remoteUrl);
  const { channel: effectiveChannel } = resolveChannelChoice(channel, localGit);
  const nowMs = typeof nowFn === 'function' ? Number(nowFn()) : Date.now();
  const cached = readCachedEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel);
  const cachedRes = cached?.result || null;

  if (dismissed) {
    const cleanInputVer = stripLeadingV(version);
    const cleanCachedVer = stripLeadingV(cachedRes?.targetVersion || '');
    const targetVer = cleanInputVer || cleanCachedVer || (cachedRes?.hasUpdate ? manifest.version : '');
    if (!targetVer || !parseSemver(targetVer)) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'invalid_dismiss_version',
        error: 'A valid target version is required to dismiss an update.',
      };
    }
    const cleanSha = String(targetSha || cachedRes?.targetSha || '').trim();
    const isGitSameVerCommit = Boolean(
      localGit.isGitInstall &&
        cleanSha &&
        compareSemver(targetVer, manifest.version) === 0 &&
        cleanSha !== localGit.headSha,
    );
    if (compareSemver(targetVer, manifest.version) <= 0 && !isGitSameVerCommit) {
      return {
        ok: false,
        statusCode: 400,
        errorCode: 'no_dismissable_update',
        error: 'Cannot dismiss a version that is not newer than the installed version.',
      };
    }
    writeUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel, {
      dismissedVersion: targetVer,
      dismissedTargetSha: cleanSha,
      dismissedAt: new Date(nowMs).toISOString(),
    });
  } else {
    writeUpdateCheckEntry(resolvedStateDir, resolvedPluginDir, effectiveChannel, {
      dismissedVersion: '',
      dismissedTargetSha: '',
      dismissedAt: '',
    });
  }

  const nextStatus = await getPluginUpdateStatus({
    channel: effectiveChannel,
    backgroundRefresh: false,
    pluginDir: resolvedPluginDir,
    stateDir: resolvedStateDir,
    remoteName,
    nowFn,
  });
  return {
    ...nextStatus,
    ok: true,
    action: 'update_dismiss',
    dismissed: Boolean(dismissed),
  };
}

const ACTIVE_JOB_STATUSES = new Set([
  'preparing',
  'downloading',
  'verifying',
  'installing',
  'restarting',
  'rolling_back',
]);
const TERMINAL_JOB_STATUSES = new Set(['completed', 'rolled-back', 'failed']);
const RECOVERY_COOLDOWN_MS = 30_000;
const RECOVERY_MAX_ATTEMPTS = 3;

function evaluateUpdateExecutionGates({
  resolvedPluginDir,
  resolvedStateDir,
  runtimeDir = '',
  geminiDir = '',
  nowFn = Date.now,
  staleTtlMs = DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  isProcessAlive = undefined,
  db = null,
  runningThreads = undefined,
} = {}) {
  const guard = inspectPluginInstallGuard({
    pluginRoot: resolvedPluginDir,
    ...(geminiDir ? { geminiDir } : {}),
  });

  if (guard.status === 'dual_install' || guard.hasConflict) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'dual_install',
      error:
        'Multiple APT / project-threads plugin installations detected; resolve duplicate installs before running this operation.',
      installGuard: guard,
    };
  }

  const matchedInstall = Array.isArray(guard.installs)
    ? guard.installs.find((item) => item.isCurrent) || null
    : null;
  if (!matchedInstall) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'unmanaged_install_path',
      error:
        'Automatic bundle updates and controlled restarts are restricted to managed plugin installations inside ~/.gemini/config/plugins/.',
      installGuard: guard,
    };
  }

  let pinnedInstall;
  try {
    pinnedInstall = assertPinnedPath(resolvedPluginDir, guard.pluginsDir, { requireDirectory: true });
  } catch (err) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: err?.code === 'ERR_SYMLINK_REJECTED' ? 'symlink_rejected' : 'unmanaged_install_path',
      error: err?.message || 'Plugin install directory failed path pinning verification.',
      installGuard: guard,
    };
  }

  const inflightRes = readActiveMcpInflightStates(resolvedStateDir, {
    ...(runtimeDir ? { runtimeDir } : {}),
    pluginRoot: resolvedPluginDir,
    nowFn,
    staleTtlMs,
    ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
  });
  if (inflightRes.totalInFlightCount > 0 && inflightRes.activePids.length > 0) {
    const activeTools = [
      ...new Set(
        inflightRes.states
          .flatMap((s) => (Array.isArray(s?.tools) ? s.tools : []))
          .filter(Boolean),
      ),
    ];
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'mcp_busy_inflight',
      busyPids: [...inflightRes.activePids],
      inFlightCount: inflightRes.totalInFlightCount,
      activeTools,
      error: `Coordinator MCP is currently executing ${inflightRes.totalInFlightCount} tool call(s) (PID: ${inflightRes.activePids.join(', ')}${activeTools.length ? `; tools: ${activeTools.join(', ')}` : ''}). Please retry once idle.`,
    };
  }

  let activeThreads = Array.isArray(runningThreads) ? runningThreads : [];
  if (!Array.isArray(runningThreads)) {
    let targetDb = db;
    if (!targetDb) {
      const dbPath = join(resolvedStateDir, 'apt.db');
      if (existsSync(dbPath)) {
        targetDb = openStoreDb(resolvedStateDir);
      }
    }
    if (targetDb) {
      activeThreads = queryAllRunningThreads(targetDb);
    }
  }
  if (activeThreads.length > 0) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'threads_busy_running',
      runningCount: activeThreads.length,
      runningThreads: activeThreads.slice(0, 10).map((t) => ({
        threadId: t.threadId || '',
        title: t.title || '',
        bucket: t.bucket || '',
        runState: t.runState || '',
      })),
      error: `${activeThreads.length} thread(s) are currently running or queued in the background. Wait for completion before applying updates or restarting the panel.`,
    };
  }

  const updatePaths = resolveUpdatePaths(resolvedStateDir);
  const recovery = readInstallRecoverySafe(updatePaths.recoveryPath);
  if (recovery) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'recovery_pending',
      recoveryKind: String(recovery.kind || ''),
      error: 'An interrupted plugin update or restart needs recovery before starting a new operation.',
    };
  }

  const lockInfo = inspectOperationLockSync(updatePaths.lockPath, {
    ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
    now: nowFn,
  });
  if (lockInfo.busy) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'update_in_progress',
      holder: lockInfo.payload || null,
      error: 'Another update or restart job is already in progress.',
    };
  }

  const configKey =
    String(matchedInstall.configKey || '').trim() ||
    String(matchedInstall.manifestName || '').trim() ||
    String(matchedInstall.dirName || '').trim() ||
    'apt';

  return {
    ok: true,
    guard,
    matchedInstall,
    configKey,
    installedDevIno: pinnedInstall.targetStats,
    pluginsDirDevIno: pinnedInstall.baseStats,
  };
}

async function applyArchiveBundleUpdate({
  channel = '',
  persistChannel = true,
  resolvedPluginDir,
  resolvedStateDir,
  runtimeDir = '',
  geminiDir = '',
  expectedVersion = '',
  bootToken = '',
  remoteName = 'origin',
  httpTimeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  fetchFn = undefined,
  fetchImpl = undefined,
  githubApiUrl = '',
  isProcessAlive = undefined,
  staleTtlMs = DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  nowFn = Date.now,
  db = null,
  runningThreads = undefined,
  workerDeps = undefined,
  localGit,
  manifest,
  effectiveChannel,
}) {
  const gateRes = evaluateUpdateExecutionGates({
    resolvedPluginDir,
    resolvedStateDir,
    runtimeDir,
    geminiDir,
    nowFn,
    staleTtlMs,
    isProcessAlive,
    db,
    runningThreads,
  });
  if (!gateRes.ok) {
    return {
      ...gateRes,
      isGitInstall: false,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      releaseUrl: manifest.releasesPageUrl,
    };
  }

  if (persistChannel && normalizeUpdateChannel(channel)) {
    try {
      saveSettings({ updateChannel: effectiveChannel });
    } catch {
      // Ignore non-fatal settings save failure
    }
  }

  const latestCheck = await checkPluginUpdate({
    channel: effectiveChannel,
    force: true,
    persistChannel: false,
    pluginDir: resolvedPluginDir,
    stateDir: resolvedStateDir,
    remoteName,
    httpTimeoutMs,
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    githubApiUrl,
    nowFn,
  });

  if (!latestCheck?.ok) {
    return {
      ok: false,
      statusCode: 502,
      errorCode: latestCheck?.errorCode || 'update_check_failed',
      error: latestCheck?.error || 'Failed to verify latest release metadata before applying bundle.',
      isGitInstall: false,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      releaseUrl: manifest.releasesPageUrl,
    };
  }

  const cleanExpected = stripLeadingV(expectedVersion);
  const cleanActual = stripLeadingV(latestCheck.targetVersion);
  if (cleanExpected && cleanActual && cleanExpected !== cleanActual) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'version_changed',
      expectedVersion: cleanExpected,
      actualVersion: cleanActual,
      isGitInstall: false,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      releaseUrl: latestCheck.releaseUrl || manifest.releasesPageUrl,
      error: `Target release changed from v${cleanExpected} to v${cleanActual}. Please re-check before updating.`,
    };
  }

  if (!latestCheck.hasUpdate) {
    return {
      ok: true,
      updated: false,
      alreadyLatest: true,
      isGitInstall: false,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      targetVersion: cleanActual || manifest.version,
      status: latestCheck,
    };
  }

  if (!hasCompleteBundleAsset(latestCheck)) {
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'bundle_unavailable',
      fallbackManual: true,
      isGitInstall: false,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      targetVersion: cleanActual,
      releaseUrl: latestCheck.releaseUrl || manifest.releasesPageUrl,
      error:
        'Release bundle (.bundle.gz / .sha256) is unavailable for the target release. Please download manually from GitHub.',
    };
  }

  const effectiveBootToken =
    String(bootToken || '').trim() ||
    listSidecarDescriptors(join(resolvedStateDir, 'runtime'), {
      ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
      pruneDead: true,
    }).find(
      (d) =>
        normalizePluginRootPath(d.pluginRootNorm || '') ===
        normalizePluginRootPath(resolvedPluginDir),
    )?.bootToken ||
    '';

  const dispatchRes = await dispatchDetachedUpdateJob(
    {
      kind: 'bundle-update',
      stateDir: resolvedStateDir,
      pluginRoot: resolvedPluginDir,
      geminiDir: gateRes.guard.geminiDir,
      pluginsDir: gateRes.guard.pluginsDir,
      configPath: gateRes.guard.configPath,
      configKey: gateRes.configKey,
      fromVersion: manifest.version,
      expectedVersion: cleanActual,
      repoSlug: manifest.repoSlug,
      bundleAsset: latestCheck.bundleAsset,
      bootTokenBefore: effectiveBootToken,
      installedDevIno: gateRes.installedDevIno,
      pluginsDirDevIno: gateRes.pluginsDirDevIno,
    },
    {
      ...(workerDeps && typeof workerDeps === 'object' ? workerDeps : {}),
      ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
      now: nowFn,
    },
  );

  if (!dispatchRes?.ok) {
    return {
      ok: false,
      statusCode: Number(dispatchRes?.status) || 500,
      errorCode: dispatchRes?.errorCode || 'worker_dispatch_failed',
      error: dispatchRes?.error || 'Failed to launch detached update worker.',
      isGitInstall: false,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      targetVersion: cleanActual,
    };
  }

  return {
    ok: true,
    accepted: true,
    updated: false,
    detached: true,
    jobId: dispatchRes.jobId,
    status: dispatchRes.state?.status || 'preparing',
    job: dispatchRes.state || null,
    strategyUsed: dispatchRes.strategyUsed || 'node-worker',
    fallbackUsed: Boolean(dispatchRes.fallbackUsed),
    isGitInstall: false,
    channel: effectiveChannel,
    previousVersion: manifest.version,
    currentVersion: manifest.version,
    targetVersion: cleanActual,
    bundleAsset: latestCheck.bundleAsset,
    releaseUrl: latestCheck.releaseUrl || manifest.releasesPageUrl,
  };
}

export async function applyPluginUpdate({
  channel = '',
  persistChannel = true,
  pluginDir = '',
  stateDir = '',
  runtimeDir = '',
  geminiDir = '',
  expectedVersion = '',
  bootToken = '',
  remoteName = 'origin',
  timeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  httpTimeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  fetchFn = undefined,
  fetchImpl = undefined,
  githubApiUrl = '',
  isProcessAlive = undefined,
  appliedByPid = process.pid,
  appliedByPpid = process.ppid,
  lsClient = null,
  resolveEndpoint = null,
  endpoint = null,
  hotReloadMcpImpl = null,
  sleepImpl = null,
  staleTtlMs = DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  nowFn = Date.now,
  db = null,
  runningThreads = undefined,
  workerDeps = undefined,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const localGit = await inspectLocalGit(resolvedPluginDir, remoteName);
  const manifest = readPluginManifest(resolvedPluginDir, localGit.remoteUrl);
  const { channel: effectiveChannel } = resolveChannelChoice(channel, localGit);

  if (!localGit.isGitInstall) {
    return await applyArchiveBundleUpdate({
      channel,
      persistChannel,
      resolvedPluginDir,
      resolvedStateDir,
      runtimeDir,
      geminiDir,
      expectedVersion,
      bootToken,
      remoteName,
      httpTimeoutMs,
      fetchFn,
      fetchImpl,
      githubApiUrl,
      isProcessAlive,
      staleTtlMs,
      nowFn,
      db,
      runningThreads,
      workerDeps,
      localGit,
      manifest,
      effectiveChannel,
    });
  }

  if (localGit.isDirty) {
    return {
      ok: false,
      errorCode: 'dirty_worktree',
      error: `Refused to update: local plugin directory has ${localGit.dirtyCount} uncommitted change(s). Please commit, stash, or discard local edits before updating.`,
      isGitInstall: true,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      currentBranch: localGit.branch,
      currentShortSha: localGit.shortSha,
      isDirty: true,
      dirtyCount: localGit.dirtyCount,
      dirtyFiles: localGit.dirtyFiles,
    };
  }

  if (!localGit.hasOrigin) {
    return {
      ok: false,
      errorCode: 'no_remote',
      error: `Git remote "${remoteName}" is not configured.`,
      isGitInstall: true,
      channel: effectiveChannel,
      currentVersion: manifest.version,
    };
  }

  const fetchRes = await runGitResult(
    ['fetch', remoteName, '--tags', '--force'],
    resolvedPluginDir,
    timeoutMs,
  );
  if (!fetchRes.ok) {
    return {
      ok: false,
      errorCode: 'fetch_failed',
      error: fetchRes.error || `git fetch ${remoteName} failed`,
      isGitInstall: true,
      channel: effectiveChannel,
      currentVersion: manifest.version,
    };
  }

  const target = await resolveGitTargetRef(resolvedPluginDir, effectiveChannel, remoteName);
  if (!target.ok || !target.targetBranch) {
    return {
      ok: false,
      errorCode: target.errorCode || 'target_branch_missing',
      error: target.error || `Target branch for channel "${effectiveChannel}" is unavailable.`,
      isGitInstall: true,
      channel: effectiveChannel,
      currentVersion: manifest.version,
    };
  }

  if (persistChannel) {
    try {
      saveSettings({ updateChannel: effectiveChannel });
    } catch {
      // Ignore non-fatal settings save failure
    }
  }

  // Re-verify clean working tree immediately prior to mutating checkout/merge
  const recheckStatus = await runGitResult(['status', '--porcelain'], resolvedPluginDir, 5000);
  const recheckDirty = recheckStatus.ok
    ? recheckStatus.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0)
    : [];
  if (recheckDirty.length > 0) {
    return {
      ok: false,
      errorCode: 'dirty_worktree',
      error: `Refused to update: local plugin directory has ${recheckDirty.length} uncommitted change(s).`,
      isGitInstall: true,
      channel: effectiveChannel,
      isDirty: true,
      dirtyCount: recheckDirty.length,
      dirtyFiles: recheckDirty.slice(0, 20),
    };
  }

  const previousVersion = manifest.version;
  const previousBranch = localGit.branch;
  const previousSha = localGit.headSha;
  const previousShortSha = localGit.shortSha;

  // Fail-closed MCP busy gate immediately prior to mutating checkout/merge
  const inflightRes = readActiveMcpInflightStates(resolvedStateDir, {
    ...(runtimeDir ? { runtimeDir } : {}),
    pluginRoot: resolvedPluginDir,
    nowFn,
    staleTtlMs,
    ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
  });
  if (inflightRes.totalInFlightCount > 0 && inflightRes.activePids.length > 0) {
    const activeTools = [
      ...new Set(
        inflightRes.states
          .flatMap((s) => (Array.isArray(s?.tools) ? s.tools : []))
          .filter(Boolean),
      ),
    ];
    return {
      ok: false,
      statusCode: 409,
      errorCode: 'mcp_busy_inflight',
      busyPids: [...inflightRes.activePids],
      inFlightCount: inflightRes.totalInFlightCount,
      activeTools,
      previousCommitSha: previousSha,
      previousShortSha,
      isGitInstall: true,
      channel: effectiveChannel,
      currentVersion: manifest.version,
      error: `Coordinator MCP is currently executing ${inflightRes.totalInFlightCount} tool call(s) (PID: ${inflightRes.activePids.join(', ')}${activeTools.length ? `; tools: ${activeTools.join(', ')}` : ''}). Please retry once idle.`,
    };
  }

  if (localGit.branch !== target.targetBranch) {
    const localBranchCheck = await runGitResult(
      ['show-ref', '--verify', '--quiet', `refs/heads/${target.targetBranch}`],
      resolvedPluginDir,
      5000,
    );
    if (localBranchCheck.ok) {
      const checkoutRes = await runGitResult(['checkout', target.targetBranch], resolvedPluginDir, timeoutMs);
      if (!checkoutRes.ok) {
        return {
          ok: false,
          errorCode: 'checkout_failed',
          error: checkoutRes.error || `Failed to switch to branch "${target.targetBranch}".`,
          isGitInstall: true,
          channel: effectiveChannel,
        };
      }
      const mergeRes = await runGitResult(
        ['merge', '--ff-only', target.targetRef],
        resolvedPluginDir,
        timeoutMs,
      );
      if (!mergeRes.ok) {
        return {
          ok: false,
          errorCode: 'ff_failed',
          error:
            mergeRes.error ||
            `Fast-forward update failed because local "${target.targetBranch}" has diverged from "${target.targetRef}".`,
          isGitInstall: true,
          channel: effectiveChannel,
        };
      }
    } else {
      const checkoutNewRes = await runGitResult(
        ['checkout', '-b', target.targetBranch, '--track', target.targetRef],
        resolvedPluginDir,
        timeoutMs,
      );
      if (!checkoutNewRes.ok) {
        return {
          ok: false,
          errorCode: 'checkout_failed',
          error: checkoutNewRes.error || `Failed to create tracking branch "${target.targetBranch}".`,
          isGitInstall: true,
          channel: effectiveChannel,
        };
      }
    }
  } else {
    const mergeRes = await runGitResult(
      ['merge', '--ff-only', target.targetRef],
      resolvedPluginDir,
      timeoutMs,
    );
    if (!mergeRes.ok) {
      return {
        ok: false,
        errorCode: 'ff_failed',
        error:
          mergeRes.error ||
          `Fast-forward update failed because local "${target.targetBranch}" has diverged from "${target.targetRef}".`,
        isGitInstall: true,
        channel: effectiveChannel,
      };
    }
  }

  // Persist pending-reload state synchronously immediately after Git writes on disk,
  // before slow checkPluginUpdate() / GitHub fetches that host hot-restart may interrupt.
  const postManifest = readPluginManifest(resolvedPluginDir, localGit.remoteUrl);
  const [postHeadRes, postBranchRes] = await Promise.all([
    runGitResult(['rev-parse', 'HEAD'], resolvedPluginDir, 5000),
    runGitResult(['symbolic-ref', '--short', 'HEAD'], resolvedPluginDir, 5000),
  ]);
  const postSha = postHeadRes.ok ? postHeadRes.stdout.trim() : target.targetSha || '';
  const postBranch = postBranchRes.ok ? postBranchRes.stdout.trim() : target.targetBranch;
  const commitChangedAfterMerge = Boolean(postSha && previousSha && postSha !== previousSha);
  const versionChangedAfterMerge = Boolean(
    postManifest.version && previousVersion && postManifest.version !== previousVersion,
  );
  if (commitChangedAfterMerge || versionChangedAfterMerge) {
    try {
      writePendingReload({
        pluginRoot: resolvedPluginDir,
        stateDir: resolvedStateDir,
        fromVersion: previousVersion,
        toVersion: postManifest.version || previousVersion,
        fromCommit: previousSha,
        toCommit: postSha,
        previousBranch,
        currentBranch: postBranch,
        codeChanged: commitChangedAfterMerge,
        appliedByPid,
        appliedByPpid,
        ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
      });
    } catch {
      // Persistence failure must never abort a completed Git update
    }
  }

  let hotReloadResult = null;
  if (commitChangedAfterMerge || versionChangedAfterMerge) {
    try {
      const hotReloadFn = typeof hotReloadMcpImpl === 'function' ? hotReloadMcpImpl : hotReloadAptMcp;
      hotReloadResult = await hotReloadFn({
        pluginRoot: resolvedPluginDir,
        stateDir: resolvedStateDir,
        maxWaitMs: 1200,
        pollIntervalMs: 100,
        getStatesTimeoutMs: 1500,
        refreshTimeoutMs: 2000,
        sidecarDriftedHint: true,
        preservePendingReload: true,
        ...(lsClient ? { lsClient } : {}),
        ...(resolveEndpoint ? { resolveEndpoint } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(sleepImpl ? { sleepImpl } : {}),
        ...(typeof isProcessAlive === 'function' ? { isProcessAlive } : {}),
      });
      if (hotReloadResult?.ok && hotReloadResult.mcpHotReloaded) {
        markPendingReloadMcpHotReloaded({
          pluginRoot: resolvedPluginDir,
          stateDir: resolvedStateDir,
          staleMcpPids: [],
          mcpHotReloaded: true,
        });
      }
    } catch (err) {
      hotReloadResult = {
        ok: false,
        action: 'hot_reload',
        mcpHotReloaded: false,
        fallbackManual: true,
        errorCode: 'hot_reload_exception',
        message: err?.message || 'Auto MCP hot-reload failed.',
      };
    }
  }

  const freshStatus = await checkPluginUpdate({
    channel: effectiveChannel,
    force: true,
    persistChannel: false,
    pluginDir: resolvedPluginDir,
    stateDir: resolvedStateDir,
    remoteName,
    timeoutMs,
    httpTimeoutMs,
    ...(fetchFn !== undefined ? { fetchFn } : {}),
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    skipFetch: true,
    nowFn,
  });

  const changed =
    freshStatus.currentSha !== previousSha || freshStatus.currentBranch !== previousBranch;

  return {
    ok: true,
    updated: changed,
    needsReload: changed,
    channel: effectiveChannel,
    previousVersion,
    previousBranch,
    previousSha,
    previousShortSha,
    previousCommitSha: previousSha,
    rollbackHint: previousSha
      ? `Previous commit ${previousShortSha || previousSha.slice(0, 7)} (${previousSha}) saved; switch back with git checkout ${previousShortSha || previousSha.slice(0, 7)} if needed.`
      : '',
    currentVersion: freshStatus.currentVersion,
    currentBranch: freshStatus.currentBranch,
    currentSha: freshStatus.currentSha,
    currentShortSha: freshStatus.currentShortSha,
    targetBranch: target.targetBranch,
    status: freshStatus,
    ...(hotReloadResult ? { hotReloadResult } : {}),
  };
}

/**
 * Inspect background update/recovery job status, converging unexpectedly dead
 * worker state (>5s old) to failed using the tail line of update-worker.log.
 */
export function getPluginUpdateJobStatus({
  pluginDir = '',
  stateDir = '',
  runtimeDir = '',
  currentBootToken = '',
  isProcessAlive = defaultIsProcessAlive,
  nowFn = Date.now,
  staleWorkerGraceMs = 5_000,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const paths = resolveUpdatePaths(resolvedStateDir);
  const resolvedRuntimeDir = runtimeDir ? resolve(runtimeDir) : paths.runtimeDir;

  let jobState = readUpdateStateSafe(paths.updateStatePath);
  const recovery = readInstallRecoverySafe(paths.recoveryPath);
  const lockInfo = inspectOperationLockSync(paths.lockPath, {
    isProcessAlive,
    now: nowFn,
  });

  if (jobState && ACTIVE_JOB_STATUSES.has(jobState.status) && Number(jobState.workerPid) > 0) {
    const alive = isProcessAlive(Number(jobState.workerPid));
    if (!alive) {
      const refMs = Date.parse(jobState.updatedAt || jobState.startedAt || '') || 0;
      const elapsedDeadMs = refMs > 0 ? Number(nowFn()) - refMs : staleWorkerGraceMs + 1;
      if (elapsedDeadMs >= Math.max(100, Number(staleWorkerGraceMs) || 5_000)) {
        // Re-read update-state.json right before persisting convergence to prevent TOCTOU overwrite of completed/updated state
        const latestState = readUpdateStateSafe(paths.updateStatePath);
        if (
          latestState &&
          latestState.jobId === jobState.jobId &&
          Number(latestState.workerPid) === Number(jobState.workerPid) &&
          ACTIVE_JOB_STATUSES.has(latestState.status)
        ) {
          const jobPaths = latestState.jobId ? resolveUpdatePaths(resolvedStateDir, latestState.jobId) : null;
          const lastLog = jobPaths ? readLastWorkerLogLine(jobPaths.logPath) : '';
          jobState = {
            ...latestState,
            status: 'failed',
            stage: 'failed',
            errorCode: latestState.errorCode || 'worker_exited_unexpectedly',
            error:
              lastLog ||
              latestState.error ||
              'Detached update worker exited unexpectedly before reporting completion.',
            updatedAt: new Date(Number(nowFn())).toISOString(),
            finishedAt: new Date(Number(nowFn())).toISOString(),
          };
          try {
            atomicWriteJsonSync(paths.updateStatePath, jobState, { mode: 0o600 });
          } catch {
            // ignore state convergence persistence error on read
          }
        } else if (latestState && typeof latestState === 'object') {
          jobState = latestState;
        }
      }
    }
  }

  const targetRootNorm = normalizePluginRootPath(resolvedPluginDir);
  const descriptors = listSidecarDescriptors(resolvedRuntimeDir, {
    isProcessAlive,
    pruneDead: true,
  });
  const matchedSidecar =
    descriptors.find((d) => normalizePluginRootPath(d.pluginRootNorm || '') === targetRootNorm) || null;
  const effectiveBootToken = String(currentBootToken || matchedSidecar?.bootToken || '').trim();

  const normalizedJob =
    jobState && typeof jobState === 'object'
      ? {
          ...jobState,
          isTerminal: TERMINAL_JOB_STATUSES.has(jobState.status),
        }
      : null;

  return {
    ok: true,
    active: Boolean(normalizedJob && ACTIVE_JOB_STATUSES.has(normalizedJob.status)),
    recoveryPending: Boolean(recovery),
    recoveryKind: recovery ? String(recovery.kind || '') : '',
    lockBusy: Boolean(lockInfo.busy),
    currentBootToken: effectiveBootToken,
    liveBootToken: String(matchedSidecar?.bootToken || effectiveBootToken),
    job: normalizedJob,
  };
}

/**
 * Throttled cold-start recovery dispatcher: when install-recovery.json exists and
 * no maintenance lock is active, enforces a 30s cooldown & max 3 retries per markerKey
 * before dispatching a detached recover-install worker.
 */
export async function maybeTriggerStartupRecovery({
  pluginDir = '',
  stateDir = '',
  nowFn = Date.now,
  isProcessAlive = defaultIsProcessAlive,
  dispatchFn = dispatchDetachedUpdateJob,
  workerDeps = undefined,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const paths = resolveUpdatePaths(resolvedStateDir);
  const recovery = readInstallRecoverySafe(paths.recoveryPath);
  if (!recovery) {
    return { triggered: false, reason: 'no_recovery' };
  }

  const lockInfo = inspectOperationLockSync(paths.lockPath, {
    isProcessAlive,
    now: nowFn,
  });
  if (lockInfo.busy) {
    return { triggered: false, reason: 'lock_busy' };
  }

  const markerKey = String(recovery.markerKey || `${recovery.jobId || 'default'}:${recovery.targetVersion || ''}`);
  const throttlePath = join(paths.stateDir, 'recovery-throttle.json');
  const nowMs = Number(nowFn());

  let throttle = null;
  try {
    if (existsSync(throttlePath)) {
      throttle = readUpdateStateSafe(throttlePath);
    }
  } catch {
    throttle = null;
  }

  const sameMarker = throttle && throttle.markerKey === markerKey;
  const attempts = sameMarker ? Number(throttle.attempts || 0) : 0;
  const lastAttemptAtMs = sameMarker ? Number(throttle.lastAttemptAtMs || 0) : 0;

  if (attempts >= RECOVERY_MAX_ATTEMPTS) {
    return {
      triggered: false,
      reason: 'max_retries_exceeded',
      markerKey,
      attempts,
    };
  }
  if (lastAttemptAtMs > 0 && nowMs - lastAttemptAtMs < RECOVERY_COOLDOWN_MS) {
    return {
      triggered: false,
      reason: 'cooldown_active',
      markerKey,
      attempts,
      remainingMs: RECOVERY_COOLDOWN_MS - (nowMs - lastAttemptAtMs),
    };
  }

  atomicWriteJsonSync(
    throttlePath,
    {
      markerKey,
      attempts: attempts + 1,
      lastAttemptAtMs: nowMs,
      updatedAt: new Date(nowMs).toISOString(),
    },
    { mode: 0o600 },
  );

  const dispatchRes = await dispatchFn(
    {
      kind: 'recover-install',
      stateDir: resolvedStateDir,
      pluginRoot: resolvedPluginDir,
      geminiDir: recovery.pluginsDir ? dirname(dirname(recovery.pluginsDir)) : '',
      pluginsDir: recovery.pluginsDir || '',
      configPath: recovery.configPath || '',
      configKey: recovery.configKey || 'apt',
      fromVersion: recovery.fromVersion || '',
      expectedVersion: recovery.targetVersion || '',
    },
    {
      ...(workerDeps && typeof workerDeps === 'object' ? workerDeps : {}),
      isProcessAlive,
      now: nowFn,
    },
  );

  return {
    triggered: Boolean(dispatchRes?.ok),
    reason: dispatchRes?.ok ? 'dispatched' : dispatchRes?.errorCode || 'dispatch_failed',
    markerKey,
    attempts: attempts + 1,
    dispatchResult: dispatchRes,
  };
}

/**
 * Post-startup MCP hot-reload handoff when a detached worker wrote pending-reload.json
 * with autoHotReloadMcp: true (honors test isolation short-circuits).
 */
export async function runStartupAutoHotReloadIfNeeded({
  pluginRoot = '',
  stateDir = '',
  runtimeDir = '',
  driftMonitor = null,
  hotReloadFn = hotReloadAptMcp,
  env = process.env,
  allowInTestIsolation = false,
} = {}) {
  const resolvedRoot = resolve(pluginRoot || resolveDefaultPluginDir());
  let resolvedStateDir = String(stateDir || '').trim();
  if (!resolvedStateDir) {
    try {
      resolvedStateDir = getStateDir();
    } catch (err) {
      if (err?.code === 'FORBIDDEN_HOST_STATE_DIR_IN_TEST') {
        return { triggered: false, reason: 'skipped_in_test_isolation' };
      }
      throw err;
    }
  }

  if (
    !allowInTestIsolation &&
    (String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim() === '127.0.0.1:1' ||
      (isForbiddenHostStateDirGuardActive() && !hotReloadFn))
  ) {
    return { triggered: false, reason: 'skipped_in_test_isolation' };
  }

  const pending = readPendingReload({
    pluginRoot: resolvedRoot,
    stateDir: resolvedStateDir,
    runtimeDir,
  });
  if (!pending || !pending.autoHotReloadMcp || pending.mcpHotReloaded) {
    return { triggered: false, reason: 'not_needed' };
  }

  const res = await hotReloadFn({
    pluginRoot: resolvedRoot,
    stateDir: resolvedStateDir,
    runtimeDir,
    driftMonitor,
  });
  return {
    triggered: true,
    ok: Boolean(res?.ok),
    result: res,
  };
}

/**
 * Controlled detached Sidecar restart for dev Git installs managed under
 * ~/.gemini/config/plugins/, passing all 4 fail-closed gates and touching zero
 * downloads, files, or git state.
 */
export async function triggerControlledSidecarRestart({
  pluginDir = '',
  stateDir = '',
  runtimeDir = '',
  geminiDir = '',
  bootToken = '',
  remoteName = 'origin',
  staleTtlMs = DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  isProcessAlive = defaultIsProcessAlive,
  nowFn = Date.now,
  db = null,
  runningThreads = undefined,
  workerDeps = undefined,
} = {}) {
  const resolvedPluginDir = resolve(pluginDir || resolveDefaultPluginDir());
  const resolvedStateDir = stateDir || getStateDir();
  const localGit = await inspectLocalGit(resolvedPluginDir, remoteName);
  const manifest = readPluginManifest(resolvedPluginDir, localGit.remoteUrl);

  if (!localGit.isGitInstall) {
    return {
      ok: false,
      statusCode: 409,
      action: 'sidecar_restart',
      errorCode: 'not_git_install',
      error: 'Controlled panel restart is only exposed for managed Git installations.',
      isGitInstall: false,
      currentVersion: manifest.version,
    };
  }

  const gateRes = evaluateUpdateExecutionGates({
    resolvedPluginDir,
    resolvedStateDir,
    runtimeDir,
    geminiDir,
    nowFn,
    staleTtlMs,
    isProcessAlive,
    db,
    runningThreads,
  });
  if (!gateRes.ok) {
    return {
      ...gateRes,
      action: 'sidecar_restart',
      isGitInstall: true,
      currentVersion: manifest.version,
    };
  }

  const effectiveBootToken =
    String(bootToken || '').trim() ||
    listSidecarDescriptors(runtimeDir ? resolve(runtimeDir) : join(resolvedStateDir, 'runtime'), {
      isProcessAlive,
      pruneDead: true,
    }).find(
      (d) =>
        normalizePluginRootPath(d.pluginRootNorm || '') ===
        normalizePluginRootPath(resolvedPluginDir),
    )?.bootToken ||
    '';

  const dispatchRes = await dispatchDetachedUpdateJob(
    {
      kind: 'restart-sidecar',
      stateDir: resolvedStateDir,
      pluginRoot: resolvedPluginDir,
      geminiDir: gateRes.guard.geminiDir,
      pluginsDir: gateRes.guard.pluginsDir,
      configPath: gateRes.guard.configPath,
      configKey: gateRes.configKey,
      fromVersion: manifest.version,
      expectedVersion: manifest.version,
      bootTokenBefore: effectiveBootToken,
      installedDevIno: gateRes.installedDevIno,
      pluginsDirDevIno: gateRes.pluginsDirDevIno,
    },
    {
      ...(workerDeps && typeof workerDeps === 'object' ? workerDeps : {}),
      isProcessAlive,
      now: nowFn,
    },
  );

  if (!dispatchRes?.ok) {
    return {
      ok: false,
      statusCode: Number(dispatchRes?.status) || 500,
      action: 'sidecar_restart',
      errorCode: dispatchRes?.errorCode || 'worker_dispatch_failed',
      error: dispatchRes?.error || 'Failed to launch detached restart worker.',
      isGitInstall: true,
      currentVersion: manifest.version,
    };
  }

  return {
    ok: true,
    accepted: true,
    action: 'sidecar_restart',
    jobId: dispatchRes.jobId,
    status: dispatchRes.state?.status || 'restarting',
    job: dispatchRes.state || null,
    strategyUsed: dispatchRes.strategyUsed || 'node-worker',
    fallbackUsed: Boolean(dispatchRes.fallbackUsed),
    isGitInstall: true,
    currentVersion: manifest.version,
  };
}
