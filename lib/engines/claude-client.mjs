import { execFile, execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { isTierAlias, sanitizeModelDisplayText } from '../model-format.mjs';
import { probeClaudeSshEnvironment, resetClaudeSshProbeCache } from './claude-ssh.mjs';
import {
  buildSanitizedSubprocessEnv,
  isDirectory,
  isRegularFile,
  killEngineProcessTree,
  normalizeTargetPath,
  queryPathLookup,
  redactPotentialSecrets,
  resolveNpmCmdShimTarget,
  resolvePreferredNodeExecutable,
  runExecFile,
  scanPathEnvDirectories,
  spawnDetachedRelayTurn,
} from './codex-client.mjs';

export const CLAUDE_INSTALL_COMMANDS = Object.freeze({
  win32: 'irm https://claude.ai/install.ps1 | iex',
  win32Winget: 'winget install Anthropic.ClaudeCode',
  posix: 'curl -fsSL https://claude.ai/install.sh | bash',
  npm: 'npm install -g @anthropic-ai/claude-code',
});
export const CLAUDE_LOGIN_COMMAND = 'claude auth login';
export const CLAUDE_DOCS_URL = 'https://docs.anthropic.com/en/docs/claude-code/overview';

export const CLAUDE_MODEL_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@[\]-]{0,127}$/;
export const CLAUDE_SESSION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
export const CLAUDE_EFFORT_SET = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const CLAUDE_PERMISSION_MODE_SET = new Set([
  'bypassPermissions',
  'acceptEdits',
  'auto',
  'default',
  'dontAsk',
  'plan',
]);
export const CLAUDE_WORKTREE_PERMISSION_MODES = new Set([
  'bypassPermissions',
  'acceptEdits',
  'auto',
]);
export const CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE = 'bypassPermissions';
export const CLAUDE_READONLY_TOOLS = 'Read,Grep,Glob';
export const CLAUDE_READONLY_SETTING_SOURCES = 'user';
export const CLAUDE_READONLY_DISALLOWED_TOOLS = 'mcp__*';

const CANONICAL_PERMISSION_MODE_MAP = new Map(
  [...CLAUDE_PERMISSION_MODE_SET].map((mode) => [mode.toLowerCase(), mode]),
);

const CLAUDE_ALL_EFFORT_LEVELS = Object.freeze(
  ['low', 'medium', 'high', 'xhigh', 'max'].map((effort) => ({ effort, description: '' })),
);

export const CLAUDE_BUILTIN_MODELS = Object.freeze([
  Object.freeze({
    slug: 'sonnet',
    displayName: 'Claude Sonnet',
    description: 'Balanced coding and everyday engineering model',
    defaultReasoningLevel: 'high',
    supportedReasoningLevels: CLAUDE_ALL_EFFORT_LEVELS,
    contextWindow: 200_000,
    autoCompactTokenLimit: 0,
    visibility: 'list',
    priority: 10,
  }),
  Object.freeze({
    slug: 'sonnet[1m]',
    displayName: 'Claude Sonnet (1M)',
    description: 'Balanced coding model with extended 1M context window',
    defaultReasoningLevel: 'high',
    supportedReasoningLevels: CLAUDE_ALL_EFFORT_LEVELS,
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 0,
    visibility: 'list',
    priority: 15,
  }),
  Object.freeze({
    slug: 'opus',
    displayName: 'Claude Opus',
    description: 'Flagship reasoning model for complex architecture and deep debugging',
    defaultReasoningLevel: 'high',
    supportedReasoningLevels: CLAUDE_ALL_EFFORT_LEVELS,
    contextWindow: 200_000,
    autoCompactTokenLimit: 0,
    visibility: 'list',
    priority: 20,
  }),
  Object.freeze({
    slug: 'opus[1m]',
    displayName: 'Claude Opus (1M)',
    description: 'Flagship reasoning model with extended 1M context window',
    defaultReasoningLevel: 'high',
    supportedReasoningLevels: CLAUDE_ALL_EFFORT_LEVELS,
    contextWindow: 1_000_000,
    autoCompactTokenLimit: 0,
    visibility: 'list',
    priority: 25,
  }),
  Object.freeze({
    slug: 'haiku',
    displayName: 'Claude Haiku',
    description: 'Fast, lightweight model for focused edits and quick checks',
    defaultReasoningLevel: 'medium',
    supportedReasoningLevels: Object.freeze(
      ['low', 'medium', 'high'].map((effort) => ({ effort, description: '' })),
    ),
    contextWindow: 200_000,
    autoCompactTokenLimit: 0,
    visibility: 'list',
    priority: 30,
  }),
]);

export const PROBE_CACHE_TTL_MS = 60_000;
let probeCache = { sig: '', expiresAt: 0, value: null };

export function resetClaudeProbeCache() {
  probeCache = { sig: '', expiresAt: 0, value: null };
  resetClaudeSshProbeCache();
}

export function sanitizeClaudeText(raw) {
  return sanitizeModelDisplayText(raw);
}

const CLAUDE_EXTRA_STRIPPED_ENV_KEYS = new Set([
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_CHILD_SESSION',
]);

/**
 * Strips host Antigravity IPC credentials AND Claude nested-session conflict variables
 * (`CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_CHILD_SESSION`), while preserving
 * `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`,
 * `CLAUDE_CODE_GIT_BASH_PATH`, and `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`.
 */
export function buildClaudeSpawnTargetEnv(
  env = process.env,
  _spawnTarget = null,
  _opts = {},
) {
  const sanitized = buildSanitizedSubprocessEnv(env);
  const out = {};
  for (const [k, v] of Object.entries(sanitized)) {
    if (v === undefined) continue;
    if (CLAUDE_EXTRA_STRIPPED_ENV_KEYS.has(String(k || '').toUpperCase())) continue;
    out[k] = v;
  }
  return out;
}

export function getClaudeConfigDir(env = process.env, homeDir = homedir()) {
  const custom = String(env?.CLAUDE_CONFIG_DIR || '').trim();
  if (custom) return resolve(custom);
  return join(homeDir, '.claude');
}

export function validateClaudeModelSlug(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!CLAUDE_MODEL_SLUG_RE.test(s)) {
    throw new Error(`Invalid Claude model slug "${s}".`);
  }
  return s;
}

export function validateClaudeEffort(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (!CLAUDE_EFFORT_SET.has(s)) {
    throw new Error(`Invalid Claude reasoning effort "${raw}".`);
  }
  return s;
}

export function validateClaudePermissionMode(raw, fallback = CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE) {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  const canonical = CANONICAL_PERMISSION_MODE_MAP.get(s.toLowerCase());
  if (!canonical) {
    throw new Error(`Invalid Claude permission mode "${raw}".`);
  }
  return canonical;
}

export function validateClaudeSessionId(raw) {
  const s = String(raw || '').trim();
  if (!CLAUDE_SESSION_ID_RE.test(s)) {
    throw new Error(`Invalid Claude session ID "${s}".`);
  }
  return s;
}

const CLAUDE_EFFORT_DISPLAY = Object.freeze({
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
});

const CLAUDE_ALIAS_DISPLAY = Object.freeze({
  sonnet: 'Claude Sonnet',
  'sonnet[1m]': 'Claude Sonnet (1M)',
  opus: 'Claude Opus',
  'opus[1m]': 'Claude Opus (1M)',
  haiku: 'Claude Haiku',
  opusplan: 'Claude OpusPlan',
});

const NATIVE_1M_CLAUDE_FAMILY_FIRST_RE =
  /(?:^|[./:])claude-(opus|sonnet)-(\d{1,2})(?:[.-](\d{1,2}))?(?=$|[-@:.v])/i;
const NATIVE_1M_CLAUDE_VERSION_FIRST_RE =
  /(?:^|[./:])claude-(\d{1,2})(?:[.-](\d{1,2}))?-(opus|sonnet)(?=$|[-@:.v])/i;

/**
 * Returns true if the given Claude model identifier belongs to a generation that natively
 * provides a 1M token context window even without an explicit `[1m]` suffix
 * (e.g. `claude-opus-4-7`+, `claude-opus-5*`+, `claude-sonnet-5*`+).
 * Haiku models and 4.x Sonnet / <=4.6 Opus models without `[1m]` stay 200k.
 */
export function isNative1MClaudeModelSlug(slug = '') {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug) return false;
  if (/\[1m\]/i.test(cleanSlug)) return true;

  let family = '';
  let major = 0;
  let minor = 0;
  const famFirst = NATIVE_1M_CLAUDE_FAMILY_FIRST_RE.exec(cleanSlug);
  if (famFirst) {
    family = famFirst[1].toLowerCase();
    major = Number(famFirst[2]);
    minor = famFirst[3] !== undefined ? Number(famFirst[3]) : 0;
  } else {
    const verFirst = NATIVE_1M_CLAUDE_VERSION_FIRST_RE.exec(cleanSlug);
    if (!verFirst) return false;
    major = Number(verFirst[1]);
    minor = verFirst[2] !== undefined ? Number(verFirst[2]) : 0;
    family = verFirst[3].toLowerCase();
  }
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  if (family === 'opus') {
    return major > 4 || (major === 4 && minor >= 7);
  }
  if (family === 'sonnet') {
    return major >= 5;
  }
  return false;
}

/**
 * Formats a Claude model slug + effort into a human-readable display label with zero U+00B7.
 */
export function formatClaudeModelDisplay(slug = '', effort = '', catalogModels = []) {
  const cleanSlug = String(slug || '').trim();
  const cleanEffort = String(effort || '').trim().toLowerCase();
  const cleanLower = cleanSlug.toLowerCase();
  const matched = (Array.isArray(catalogModels) ? catalogModels : []).find(
    (m) => m && typeof m.slug === 'string' && m.slug.trim().toLowerCase() === cleanLower,
  );
  let baseName = matched?.displayName ? sanitizeModelDisplayText(matched.displayName) : '';
  if (!baseName) {
    if (!cleanSlug) {
      baseName = 'Claude Code';
    } else if (CLAUDE_ALIAS_DISPLAY[cleanLower]) {
      baseName = CLAUDE_ALIAS_DISPLAY[cleanLower];
    } else {
      const has1m = /\[1m\]$/i.test(cleanSlug);
      const coreSlug = cleanSlug.replace(/\[1m\]$/i, '').replace(/^claude:/i, '').trim();
      const lowCore = coreSlug.toLowerCase();
      if (CLAUDE_ALIAS_DISPLAY[lowCore]) {
        baseName = CLAUDE_ALIAS_DISPLAY[lowCore];
      } else {
        const verMatch = /^claude-(sonnet|opus|haiku)-(\d+)(?:-(\d{1,3}))?(?:-(\d{8}))?$/i.exec(
          coreSlug,
        );
        if (verMatch) {
          const fam = verMatch[1][0].toUpperCase() + verMatch[1].slice(1).toLowerCase();
          baseName = verMatch[3]
            ? `Claude ${fam} ${verMatch[2]}.${verMatch[3]}`
            : `Claude ${fam} ${verMatch[2]}`;
        } else {
          baseName = sanitizeModelDisplayText(cleanSlug);
        }
      }
      if (has1m && !/(?:\[1M\]|\(1M\))/i.test(baseName)) {
        baseName = `${baseName} [1M]`;
      }
    }
  }
  baseName = sanitizeModelDisplayText(baseName) || 'Claude Code';
  if (cleanEffort && CLAUDE_EFFORT_DISPLAY[cleanEffort]) {
    return sanitizeModelDisplayText(`${baseName} (${CLAUDE_EFFORT_DISPLAY[cleanEffort]})`);
  }
  return baseName;
}

function resolveSingleClaudeCompactLimit(slug = '', catalogModels = []) {
  const cleanSlug = String(slug || '').trim();
  if (cleanSlug && Array.isArray(catalogModels)) {
    const cleanLower = cleanSlug.toLowerCase();
    const matched = catalogModels.find(
      (m) => m && typeof m.slug === 'string' && m.slug.trim().toLowerCase() === cleanLower,
    );
    if (matched) {
      const lim = Number(matched.autoCompactTokenLimit) || Number(matched.contextWindow) || 0;
      if (lim > 0) return lim;
    }
  }
  if (/\[1m\]/i.test(cleanSlug) || isNative1MClaudeModelSlug(cleanSlug)) return 1_000_000;
  return 200_000;
}

export function resolveClaudeCompactLimit(slugOrCandidates = '', catalogModels = []) {
  if (Array.isArray(slugOrCandidates)) {
    const candidates = slugOrCandidates.map((s) => String(s || '').trim()).filter(Boolean);
    if (candidates.length === 0) return 200_000;
    let best = 0;
    for (const cand of candidates) {
      const lim = resolveSingleClaudeCompactLimit(cand, catalogModels);
      if (lim > best) best = lim;
    }
    return best > 0 ? best : 200_000;
  }
  return resolveSingleClaudeCompactLimit(slugOrCandidates, catalogModels);
}

/**
 * Parses model / reasoningEffort inputs, supporting `slug`, `slug@effort`, `claude:slug@effort`,
 * while ignoring Antigravity abstract tier aliases (`inherit`, `pro`, `flash`, `flash_lite`).
 */
export function parseClaudeModelAndEffort(rawModel = '', rawEffort = '') {
  let modelStr = String(rawModel || '').trim();
  let effortStr = String(rawEffort || '').trim().toLowerCase();

  if (modelStr.toLowerCase().startsWith('claude:')) {
    modelStr = modelStr.slice('claude:'.length).trim();
  }
  const atIdx = modelStr.lastIndexOf('@');
  if (atIdx > 0) {
    const suffix = modelStr.slice(atIdx + 1).trim().toLowerCase();
    if (CLAUDE_EFFORT_SET.has(suffix)) {
      if (!effortStr) effortStr = suffix;
      modelStr = modelStr.slice(0, atIdx).trim();
    }
  }

  const modelLower = modelStr.toLowerCase();
  if (
    !modelStr ||
    modelLower === 'default' ||
    modelLower === 'auto' ||
    modelLower === '__follow_global__' ||
    modelLower === '__inherit__' ||
    isTierAlias(modelStr) ||
    CLAUDE_EFFORT_SET.has(modelLower) ||
    /^MODEL_/i.test(modelStr) ||
    /^family:/i.test(modelStr)
  ) {
    modelStr = '';
  }

  return {
    model: modelStr ? validateClaudeModelSlug(modelStr) : '',
    effort: effortStr ? validateClaudeEffort(effortStr) : '',
  };
}

/**
 * Resolves a discovered Claude Code CLI path into safe `shell: false` spawn parameters.
 * Statically unwraps Windows `.cmd`/`.bat` npm shims and prefers genuine CUI `node.exe`,
 * refusing `.ps1`/`.sh`, unresolvable `.cmd` shims, and Win32 extensionless POSIX scripts.
 */
export function resolveClaudeSpawnTarget(
  binPath,
  {
    platform = process.platform,
    nodeExe = process.execPath,
    env = process.env,
    versions = process.versions,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
  } = {},
) {
  const clean = String(binPath || '').trim();
  if (!clean || !isRegularFile(clean)) return null;
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(clean)) {
    const resolved = resolveNpmCmdShimTarget(clean, 'claude', { platform });
    if (!resolved) return null;
    if (resolved.type === 'exe') {
      return {
        command: resolved.path,
        prefixArgs: [],
        resolvedType: 'native-shim',
        sourcePath: clean,
      };
    }
    const command = resolvePreferredNodeExecutable({
      preferredNodeExe: resolved.nodeExe || '',
      fallbackNodeExe: nodeExe,
      env,
      platform,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
    return {
      command,
      prefixArgs: [resolved.path],
      resolvedType: 'node-shim',
      sourcePath: clean,
      scriptPath: resolved.path,
    };
  }
  if (/\.(?:ps1|sh)$/i.test(clean)) {
    return null;
  }
  if (/\.(?:mjs|cjs|js)$/i.test(clean)) {
    const command = resolvePreferredNodeExecutable({
      fallbackNodeExe: nodeExe,
      env,
      platform,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
    return {
      command,
      prefixArgs: [clean],
      resolvedType: 'node-script',
      sourcePath: clean,
      scriptPath: clean,
    };
  }
  if (platform === 'win32') {
    const ext = extname(clean).toLowerCase();
    if (ext !== '.exe') {
      return null;
    }
  }
  return {
    command: clean,
    prefixArgs: [],
    resolvedType: 'native',
    sourcePath: clean,
  };
}

/**
 * Multi-tier Claude Code CLI binary discovery across:
 * 1. Explicit user configured path (fail-closed if invalid)
 * 2. System PATH (scanning env PATH + where.exe / which, preferring native exe over .cmd shim)
 * 3. Platform-specific well-known install locations
 */
export function discoverClaudeCandidates({
  configuredPath = '',
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
} = {}) {
  const seen = new Set();
  const candidates = [];
  const push = (p, source) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const resolved = normalizeTargetPath(clean);
    const dedupKey = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupKey)) return;
    if (isRegularFile(resolved)) {
      seen.add(dedupKey);
      candidates.push({ path: resolved, source });
    }
  };

  // 1. User configured path (explicit override: fail closed if user supplied an invalid/missing path)
  const rawCfg = String(configuredPath || '').trim();
  if (rawCfg) {
    if (isRegularFile(rawCfg)) {
      push(rawCfg, 'configured');
    } else if (isDirectory(rawCfg)) {
      const names = platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
      for (const n of names) push(join(rawCfg, n), 'configured');
    }
    return candidates;
  }

  // 2. System PATH
  const pathNames =
    platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude.bat'] : ['claude'];
  const envHits = scanPathEnvDirectories(pathNames, { env, platform });
  const whichHits = skipSystemPathLookup
    ? []
    : queryPathLookup('claude', { platform, env, execFileSyncFn });
  const allPathHits = [...envHits, ...whichHits]
    .filter((hit) => platform !== 'win32' || Boolean(extname(hit)))
    .sort((a, b) => {
      const rank = (x) => (/\.exe$/i.test(x) ? 0 : /\.(?:cmd|bat)$/i.test(x) ? 2 : 1);
      return rank(a) - rank(b);
    });
  for (const hit of allPathHits) {
    push(hit, 'path');
  }

  // 3. Well-known locations
  if (platform === 'win32') {
    const appData = String(env?.APPDATA || join(homeDir, 'AppData', 'Roaming')).trim();
    const localAppData = String(env?.LOCALAPPDATA || join(homeDir, 'AppData', 'Local')).trim();
    push(join(homeDir, '.local', 'bin', 'claude.exe'), 'local-bin');
    push(join(homeDir, '.claude', 'local', 'claude.exe'), 'claude-local');
    push(join(appData, 'npm', 'claude.exe'), 'npm-global');
    push(join(appData, 'npm', 'claude.cmd'), 'npm-global');
    push(join(localAppData, 'pnpm', 'claude.exe'), 'pnpm-global');
    push(join(localAppData, 'pnpm', 'claude.cmd'), 'pnpm-global');
    push(join(localAppData, 'Programs', 'claude', 'claude.exe'), 'local-programs');
    push(join(homeDir, 'scoop', 'shims', 'claude.exe'), 'scoop');
    push(join(homeDir, 'scoop', 'shims', 'claude.cmd'), 'scoop');
  } else {
    push(join(homeDir, '.local', 'bin', 'claude'), 'local-bin');
    push(join(homeDir, '.claude', 'local', 'claude'), 'claude-local');
    push('/opt/homebrew/bin/claude', 'homebrew');
    push('/usr/local/bin/claude', 'usr-local');
    push(join(homeDir, '.npm-global', 'bin', 'claude'), 'npm-global');
  }

  return candidates;
}

export function resolveClaudeExecutable(opts = {}) {
  const candidates = discoverClaudeCandidates(opts);
  const {
    platform = process.platform,
    nodeExe = process.execPath,
    env = process.env,
    versions = process.versions,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
  } = opts;
  const unresolvableShims = [];
  for (const cand of candidates) {
    const spawnTarget = resolveClaudeSpawnTarget(cand.path, {
      platform,
      nodeExe,
      env,
      versions,
      execFileSyncFn,
      skipSystemPathLookup,
    });
    if (spawnTarget) {
      return {
        found: true,
        binaryPath: cand.path,
        source: cand.source,
        spawnTarget,
        candidates,
        unresolvableShims,
      };
    }
    unresolvableShims.push(cand.path);
  }
  return {
    found: false,
    binaryPath: '',
    source: '',
    spawnTarget: null,
    candidates,
    unresolvableShims,
  };
}

/**
 * Reads `$CLAUDE_CONFIG_DIR/settings.json` using a strict non-sensitive key whitelist
 * (`model`, `effortLevel`). Never reads `env`, `apiKeyHelper`, tokens, or headers.
 */
export function readClaudeSettingsSummary({
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const resolvedDir = claudeConfigDir || getClaudeConfigDir(env, homeDir);
  const cfgPath = join(resolvedDir, 'settings.json');
  const out = {
    exists: false,
    model: '',
    effortLevel: '',
  };
  if (!isRegularFile(cfgPath)) return out;
  out.exists = true;

  let parsed = null;
  try {
    parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out;

  const rawModel = String(parsed.model || '').trim();
  if (rawModel && CLAUDE_MODEL_SLUG_RE.test(rawModel)) {
    out.model = sanitizeClaudeText(rawModel);
  }
  const rawEffort = String(parsed.effortLevel || '').trim().toLowerCase();
  if (CLAUDE_EFFORT_SET.has(rawEffort)) {
    out.effortLevel = rawEffort;
  }
  return out;
}

export function resolveClaudeModelsCatalog({
  claudeConfigDir = '',
  env = process.env,
  homeDir = homedir(),
  configSummary = null,
} = {}) {
  const cfg =
    configSummary !== null && configSummary !== undefined
      ? configSummary
      : readClaudeSettingsSummary({ claudeConfigDir, env, homeDir });
  const models = CLAUDE_BUILTIN_MODELS.map((m) => ({
    ...m,
    supportedReasoningLevels: m.supportedReasoningLevels.map((r) => ({ ...r })),
  }));
  const cfgModel = String(cfg?.model || '').trim();
  if (
    cfgModel &&
    CLAUDE_MODEL_SLUG_RE.test(cfgModel) &&
    !models.some((m) => m.slug.toLowerCase() === cfgModel.toLowerCase())
  ) {
    models.unshift({
      slug: cfgModel,
      displayName: sanitizeClaudeText(cfgModel),
      description: 'Configured in ~/.claude/settings.json',
      defaultReasoningLevel: CLAUDE_EFFORT_SET.has(cfg.effortLevel) ? cfg.effortLevel : 'high',
      supportedReasoningLevels: CLAUDE_ALL_EFFORT_LEVELS.map((r) => ({ ...r })),
      contextWindow: resolveClaudeCompactLimit(cfgModel),
      autoCompactTokenLimit: 0,
      visibility: 'list',
      priority: 0,
    });
  }
  return {
    models,
    modelsSource: cfgModel ? 'settings+builtin' : 'builtin',
  };
}

function tryParseAuthStatusJson(rawText = '') {
  const s = String(rawText || '').trim();
  if (!s) return null;
  try {
    const parsed = JSON.parse(s);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(s.slice(start, end + 1));
        return parsed && typeof parsed === 'object' ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function detectClaudeEnvAuth(env = process.env) {
  if (String(env?.ANTHROPIC_API_KEY || '').trim()) {
    return { loggedIn: true, authMode: 'api_key', statusText: 'Authenticated via ANTHROPIC_API_KEY' };
  }
  if (String(env?.ANTHROPIC_AUTH_TOKEN || '').trim()) {
    return { loggedIn: true, authMode: 'auth_token', statusText: 'Authenticated via ANTHROPIC_AUTH_TOKEN' };
  }
  if (String(env?.CLAUDE_CODE_USE_BEDROCK || '').trim() === '1') {
    return { loggedIn: true, authMode: 'bedrock', statusText: 'Configured for Amazon Bedrock' };
  }
  if (String(env?.CLAUDE_CODE_USE_VERTEX || '').trim() === '1') {
    return { loggedIn: true, authMode: 'vertex', statusText: 'Configured for Google Vertex AI' };
  }
  if (String(env?.CLAUDE_CODE_USE_FOUNDRY || '').trim() === '1') {
    return { loggedIn: true, authMode: 'foundry', statusText: 'Configured for Azure Foundry' };
  }
  return null;
}

export function parseClaudeAuthStatusOutput(
  stdout = '',
  stderr = '',
  exitCode = 0,
  env = process.env,
) {
  const combined = `${String(stdout || '')}\n${String(stderr || '')}`.trim();
  const parsedJson = tryParseAuthStatusJson(stdout) || tryParseAuthStatusJson(combined);
  if (parsedJson) {
    const loggedIn = Boolean(parsedJson.loggedIn === true || parsedJson.authenticated === true);
    const authMode = loggedIn
      ? sanitizeClaudeText(
          String(parsedJson.authMethod || parsedJson.apiProvider || 'authenticated').trim(),
        ).slice(0, 64) || 'authenticated'
      : '';
    if (loggedIn) {
      return {
        loggedIn: true,
        authMode,
        statusText: authMode ? `Logged in (${authMode})` : 'Logged in',
      };
    }
    const envFallback = detectClaudeEnvAuth(env);
    if (envFallback) return envFallback;
    return {
      loggedIn: false,
      authMode: '',
      statusText: 'Not logged in',
    };
  }

  const clean = redactPotentialSecrets(combined.replace(/\r?\n+/g, ' ').trim());
  const isExplicitNotLoggedIn =
    /\bnot\s+logged\s+in\b|\bunauthenticated\b|\blogin\s+required\b|\bno\s+auth\b/i.test(clean);
  const isLoggedInMatch = /\blogged\s+in\b|\bauthenticated\b/i.test(clean);
  if (exitCode === 0 && isLoggedInMatch && !isExplicitNotLoggedIn) {
    let authMode = 'authenticated';
    if (/claude\.ai|oauth|subscription|pro|max/i.test(clean)) authMode = 'oauth';
    else if (/api[\s_-]*key/i.test(clean)) authMode = 'api_key';
    else if (/bedrock/i.test(clean)) authMode = 'bedrock';
    else if (/vertex/i.test(clean)) authMode = 'vertex';
    return {
      loggedIn: true,
      authMode,
      statusText: clean.slice(0, 200),
    };
  }

  const envFallback = detectClaudeEnvAuth(env);
  if (envFallback) return envFallback;

  return {
    loggedIn: false,
    authMode: '',
    statusText: clean.slice(0, 200),
  };
}

/**
 * Checks whether Git Bash (`bash.exe`) is available on Windows (required by Claude Code CLI),
 * inspecting `CLAUDE_CODE_GIT_BASH_PATH`, `git.exe` installation layout, PATH `bash.exe`
 * (excluding WSL `System32\bash.exe`), and standard Git for Windows install directories.
 */
export function probeWindowsGitBash({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
} = {}) {
  if (platform !== 'win32') {
    return { required: false, available: true, path: '', source: '' };
  }

  const configuredBash = String(env?.CLAUDE_CODE_GIT_BASH_PATH || '').trim();
  if (configuredBash) {
    const resolved = normalizeTargetPath(configuredBash);
    if (isRegularFile(resolved)) {
      return { required: true, available: true, path: resolved, source: 'env' };
    }
    return {
      required: true,
      available: false,
      path: '',
      configuredPath: configuredBash,
      source: 'env_missing',
    };
  }

  const isValidGitBashExe = (p) => {
    if (!p || !isRegularFile(p)) return false;
    const norm = p.replace(/\//g, '\\').toLowerCase();
    if (norm.endsWith('\\system32\\bash.exe') || norm.endsWith('\\syswow64\\bash.exe')) {
      return false;
    }
    return true;
  };

  const gitHits = [
    ...scanPathEnvDirectories(['git.exe'], { env, platform }),
    ...(skipSystemPathLookup ? [] : queryPathLookup('git', { platform, env, execFileSyncFn })),
  ];
  for (const gitExe of gitHits) {
    const gitDir = resolve(gitExe, '..');
    const gitRoot = resolve(gitDir, '..');
    const candidates = [
      join(gitRoot, 'bin', 'bash.exe'),
      join(gitRoot, 'usr', 'bin', 'bash.exe'),
      join(gitRoot, '..', 'bin', 'bash.exe'),
      join(gitRoot, '..', 'usr', 'bin', 'bash.exe'),
    ];
    for (const cand of candidates) {
      if (isValidGitBashExe(cand)) {
        return { required: true, available: true, path: normalizeTargetPath(cand), source: 'git' };
      }
    }
  }

  const bashHits = [
    ...scanPathEnvDirectories(['bash.exe'], { env, platform }),
    ...(skipSystemPathLookup ? [] : queryPathLookup('bash', { platform, env, execFileSyncFn })),
  ];
  for (const hit of bashHits) {
    if (isValidGitBashExe(hit)) {
      return { required: true, available: true, path: normalizeTargetPath(hit), source: 'path' };
    }
  }

  const pf = String(
    env?.ProgramFiles !== undefined ? env.ProgramFiles : 'C:\\Program Files',
  ).trim();
  const pf86 = String(
    env?.['ProgramFiles(x86)'] !== undefined
      ? env['ProgramFiles(x86)']
      : 'C:\\Program Files (x86)',
  ).trim();
  const localAppData = String(
    env?.LOCALAPPDATA !== undefined
      ? env.LOCALAPPDATA
      : homeDir
        ? join(homeDir, 'AppData', 'Local')
        : '',
  ).trim();
  const stdBashes = [
    pf ? join(pf, 'Git', 'bin', 'bash.exe') : '',
    pf ? join(pf, 'Git', 'usr', 'bin', 'bash.exe') : '',
    pf86 ? join(pf86, 'Git', 'bin', 'bash.exe') : '',
    pf86 ? join(pf86, 'Git', 'usr', 'bin', 'bash.exe') : '',
    localAppData ? join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe') : '',
    localAppData ? join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'bash.exe') : '',
  ].filter(Boolean);
  for (const cand of stdBashes) {
    if (isValidGitBashExe(cand)) {
      return { required: true, available: true, path: normalizeTargetPath(cand), source: 'standard' };
    }
  }

  return { required: true, available: false, path: '', source: '' };
}

/**
 * Zero-token health probe for Claude Code CLI binary, version, auth status (`claude auth status` +
 * `ANTHROPIC_API_KEY` env fallback), Windows Git Bash availability, and non-sensitive `~/.claude/settings.json` model catalog.
 */
export async function probeClaudeEnvironment(opts = {}) {
  const effectiveTransport = String(opts?.transport || opts?.settingsClaude?.transport || 'local')
    .trim()
    .toLowerCase();
  if (effectiveTransport === 'ssh') {
    return probeClaudeSshEnvironment({
      ...opts,
      ssh: opts?.ssh || opts?.settingsClaude?.ssh,
    });
  }

  const {
    configuredPath = '',
    forceRefresh = false,
    cacheOnly = false,
    timeoutMs = 4000,
    env = process.env,
    homeDir = homedir(),
    platform = process.platform,
    nodeExe = process.execPath,
    versions = process.versions,
    execFileFn = execFile,
    execFileSyncFn = execFileSync,
    skipSystemPathLookup = false,
    disableCache = false,
  } = opts || {};

  const claudeConfigDir = opts.claudeConfigDir || getClaudeConfigDir(env, homeDir);
  const hasEnvAuthFlag = Boolean(detectClaudeEnvAuth(env)?.authMode || '');
  const sig = `${configuredPath}|${claudeConfigDir}|${platform}|${hasEnvAuthFlag}|${env?.CLAUDE_CODE_GIT_BASH_PATH || ''}|${env?.PATH || env?.Path || ''}`;
  if ((!forceRefresh || cacheOnly) && !disableCache && probeCache.sig === sig && probeCache.expiresAt > Date.now()) {
    return probeCache.value;
  }

  const childEnv = buildClaudeSpawnTargetEnv(env, null, { platform });
  const config = readClaudeSettingsSummary({ claudeConfigDir, env: childEnv, homeDir });
  const catalog = resolveClaudeModelsCatalog({
    claudeConfigDir,
    env: childEnv,
    homeDir,
    configSummary: config,
  });
  if (cacheOnly) {
    const envAuth = detectClaudeEnvAuth(childEnv);
    return {
      ok: true,
      installed: false,
      binaryPath: '',
      source: '',
      resolvedType: '',
      configuredPath: String(configuredPath || '').trim(),
      version: '',
      loginStatus: envAuth
        ? {
            checked: false,
            loggedIn: true,
            authMode: envAuth.authMode,
            statusText: envAuth.statusText,
            error: '',
          }
        : {
            checked: false,
            loggedIn: false,
            authMode: '',
            statusText: '',
            error: '',
          },
      gitBash:
        platform === 'win32'
          ? { required: true, available: false, path: '', source: '' }
          : { required: false, available: true, path: '', source: '' },
      config,
      models: catalog.models,
      modelsSource: catalog.modelsSource,
      installCommands: CLAUDE_INSTALL_COMMANDS,
      loginCommand: CLAUDE_LOGIN_COMMAND,
      docsUrl: CLAUDE_DOCS_URL,
      checkedAt: '',
      probeError: '',
      cacheOnly: true,
      cached: false,
      probed: false,
    };
  }
  const exeInfo = resolveClaudeExecutable({
    configuredPath,
    platform,
    env: childEnv,
    homeDir,
    nodeExe,
    versions,
    execFileSyncFn,
    skipSystemPathLookup,
  });
  const gitBash = probeWindowsGitBash({
    platform,
    env: childEnv,
    homeDir,
    execFileSyncFn,
    skipSystemPathLookup,
  });

  let version = '';
  let loginStatus = {
    checked: false,
    loggedIn: false,
    authMode: '',
    statusText: '',
    error: '',
  };
  let probeError = '';

  if (exeInfo.found && exeInfo.spawnTarget) {
    const { command, prefixArgs } = exeInfo.spawnTarget;
    const claudeSpawnEnv = buildClaudeSpawnTargetEnv(env, exeInfo.spawnTarget, { platform });
    const [verRes, authRes] = await Promise.all([
      runExecFile(command, [...prefixArgs, '--version'], { env: claudeSpawnEnv, timeoutMs, execFileFn }),
      runExecFile(command, [...prefixArgs, 'auth', 'status'], { env: claudeSpawnEnv, timeoutMs, execFileFn }),
    ]);

    const verCombined = `${verRes.stdout}\n${verRes.stderr}`;
    const verMatch = verCombined.match(/\b(\d+\.\d+\.\d+(?:[-+.][a-zA-Z0-9._-]+)?)\b/);
    if (verMatch) {
      version = verMatch[1];
    } else if (!verRes.ok) {
      probeError = redactPotentialSecrets(verRes.stderr || verRes.error || 'Failed to read claude version');
    }

    const parsedAuth = parseClaudeAuthStatusOutput(
      authRes.stdout,
      authRes.stderr,
      authRes.exitCode,
      claudeSpawnEnv,
    );
    loginStatus = {
      checked: true,
      loggedIn: parsedAuth.loggedIn,
      authMode: parsedAuth.authMode,
      statusText: parsedAuth.statusText,
      error:
        !parsedAuth.loggedIn && !parsedAuth.statusText && authRes.error
          ? redactPotentialSecrets(authRes.error)
          : '',
    };
  } else {
    const envAuth = detectClaudeEnvAuth(childEnv);
    if (envAuth) {
      loginStatus = {
        checked: false,
        loggedIn: true,
        authMode: envAuth.authMode,
        statusText: envAuth.statusText,
        error: '',
      };
    }
    if (exeInfo.unresolvableShims.length > 0) {
      probeError = `Found shim without resolvable entry script (${exeInfo.unresolvableShims[0]})`;
    }
  }

  const result = {
    ok: true,
    installed: Boolean(exeInfo.found && exeInfo.spawnTarget),
    binaryPath: exeInfo.binaryPath,
    source: exeInfo.source,
    resolvedType: exeInfo.spawnTarget?.resolvedType || '',
    configuredPath: String(configuredPath || '').trim(),
    version,
    loginStatus,
    gitBash,
    config,
    models: catalog.models,
    modelsSource: catalog.modelsSource,
    installCommands: CLAUDE_INSTALL_COMMANDS,
    loginCommand: CLAUDE_LOGIN_COMMAND,
    docsUrl: CLAUDE_DOCS_URL,
    checkedAt: new Date().toISOString(),
    probeError,
  };

  if (!disableCache) {
    if (!probeError && !loginStatus.error) {
      probeCache = {
        sig,
        expiresAt: Date.now() + PROBE_CACHE_TTL_MS,
        value: result,
      };
    } else if (probeCache.sig === sig) {
      probeCache = { sig: '', expiresAt: 0, value: null };
    }
  }
  return result;
}

function resolveEffectiveClaudeArgsPermission({
  threadType = 'worktree',
  createWorktree = true,
  isWorktree = false,
  permissionMode = '',
  forceReadOnly: explicitForceReadOnly = false,
} = {}) {
  const effectiveIsWorktree = Boolean(createWorktree) && Boolean(isWorktree);
  const normType = String(threadType || '').trim().toLowerCase();
  const forceReadOnly =
    Boolean(explicitForceReadOnly) ||
    normType === 'readonly' ||
    normType === 'read-only' ||
    normType === 'read_only' ||
    normType === 'review' ||
    !effectiveIsWorktree;
  if (forceReadOnly) {
    return {
      forceReadOnly: true,
      permissionMode: 'dontAsk',
      tools: CLAUDE_READONLY_TOOLS,
      settingSources: CLAUDE_READONLY_SETTING_SOURCES,
      strictMcpConfig: true,
      disallowedTools: CLAUDE_READONLY_DISALLOWED_TOOLS,
    };
  }
  const validated = validateClaudePermissionMode(
    permissionMode,
    CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  );
  if (!CLAUDE_WORKTREE_PERMISSION_MODES.has(validated)) {
    throw new Error(
      `Invalid Claude worktree permission mode "${validated}". Expected one of: ${[...CLAUDE_WORKTREE_PERMISSION_MODES].join(', ')}.`,
    );
  }
  return {
    forceReadOnly: false,
    permissionMode: validated,
    tools: '',
    settingSources: '',
    strictMcpConfig: false,
    disallowedTools: '',
  };
}

export function buildClaudeBaseArgs({
  sessionId = '',
  model = '',
  effort = '',
  reasoningEffort = '',
  threadType = 'worktree',
  createWorktree = true,
  isWorktree = false,
  permissionMode = '',
  forceReadOnly = false,
  hasImageAttachments = false,
  images = [],
  ephemeral = false,
} = {}) {
  const validSessionId = sessionId ? validateClaudeSessionId(sessionId) : '';
  const validModel = validateClaudeModelSlug(model);
  const validEffort = validateClaudeEffort(effort || reasoningEffort);
  const perm = resolveEffectiveClaudeArgsPermission({
    threadType,
    createWorktree,
    isWorktree,
    permissionMode,
    forceReadOnly,
  });
  const withImages = Boolean(hasImageAttachments) || (Array.isArray(images) && images.length > 0);

  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (withImages) {
    args.push('--input-format', 'stream-json');
  }
  if (validSessionId) {
    args.push('--resume', validSessionId);
  }
  args.push('--permission-mode', perm.permissionMode);
  if (perm.forceReadOnly) {
    args.push('--tools', perm.tools);
    args.push('--setting-sources', perm.settingSources);
    args.push('--strict-mcp-config');
    args.push('--disallowedTools', perm.disallowedTools);
  }
  if (validModel) {
    args.push('--model', validModel);
  }
  if (validEffort) {
    args.push('--effort', validEffort);
  }
  if (ephemeral) {
    args.push('--no-session-persistence');
  }
  return args;
}

/**
 * Builds strict non-interactive arguments for initial `claude -p --output-format stream-json --verbose`.
 * Fail-closed: `readonly` / `review` / `!isWorktree` ALWAYS lock `--permission-mode dontAsk --tools Read,Grep,Glob --setting-sources user --strict-mcp-config --disallowedTools mcp__*`.
 */
export function buildClaudeExecArgs(opts = {}) {
  const { sessionId: _ignoredSessionId, ...rest } = opts || {};
  return buildClaudeBaseArgs(rest);
}

/**
 * Builds strict non-interactive arguments for follow-up `claude -p --resume <sessionId> ...`.
 * Fail-closed: `readonly` / `review` / `!isWorktree` ALWAYS lock `--permission-mode dontAsk --tools Read,Grep,Glob --setting-sources user --strict-mcp-config --disallowedTools mcp__*`.
 */
export function buildClaudeResumeArgs(opts = {}) {
  const validSessionId = validateClaudeSessionId(opts?.sessionId);
  return buildClaudeBaseArgs({
    ...(opts || {}),
    sessionId: validSessionId,
  });
}

/**
 * Encodes a prompt + base64 image attachments as a single NDJSON user message line
 * for Claude Code CLI's `--input-format stream-json`.
 */
export function buildClaudeStreamJsonUserMessage({ text = '', images = [] } = {}) {
  const content = [];
  if (Array.isArray(images)) {
    for (const img of images) {
      if (!img || typeof img !== 'object') continue;
      const mimeType = String(img.mimeType || img.mediaType || '').trim().toLowerCase();
      let b64 = String(img.dataBase64 || img.data || '').trim();
      if (!b64 && img.buffer && (Buffer.isBuffer(img.buffer) || img.buffer instanceof Uint8Array)) {
        b64 = Buffer.from(img.buffer).toString('base64');
      }
      if (!mimeType || !b64) continue;
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: mimeType,
          data: b64,
        },
      });
    }
  }
  const cleanText = String(text ?? '');
  if (cleanText) {
    content.push({
      type: 'text',
      text: cleanText,
    });
  } else if (content.length > 0) {
    content.push({
      type: 'text',
      text: 'Please inspect the attached image(s).',
    });
  }
  return `${JSON.stringify({
    type: 'user',
    message: {
      role: 'user',
      content,
    },
  })}\n`;
}

/**
 * Spawns a detached Claude Code CLI background turn (`shell: false`, `windowsHide: true`),
 * strips `CLAUDECODE*` and host IPC secrets, redirects stdout/stderr to files via detached relay
 * injecting `ptTimestamp`, and writes UTF-8 prompt (or single-line `stream-json` multimodal payload) to `stdin`.
 */
export function spawnClaudeTurn({
  spawnTarget,
  args,
  cwd,
  promptText = '',
  images = [],
  inputFormat = '',
  eventsFilePath,
  stderrFilePath,
  env = process.env,
  platform = process.platform,
  nodeExe = process.execPath,
  versions = process.versions,
  execFileSyncFn = execFileSync,
  skipSystemPathLookup = false,
  spawnFn = spawn,
  useRelay = undefined,
  onExit = null,
}) {
  const hasStreamImages = Array.isArray(images) && images.length > 0;
  const stdinText =
    inputFormat === 'stream-json' || hasStreamImages
      ? buildClaudeStreamJsonUserMessage({ text: promptText, images })
      : String(promptText ?? '');
  const childEnv = buildClaudeSpawnTargetEnv(env, spawnTarget, { platform });
  return spawnDetachedRelayTurn({
    spawnTarget,
    args,
    cwd,
    stdinText,
    childEnv,
    eventsFilePath,
    stderrFilePath,
    env,
    platform,
    nodeExe,
    versions,
    execFileSyncFn,
    skipSystemPathLookup,
    spawnFn,
    useRelay,
    onExit,
    missingTargetMessage: 'Claude Code executable spawn target is missing.',
    spawnFailedMessage: 'Failed to spawn Claude Code CLI background process.',
  });
}

export async function killClaudeProcessTree(pid, opts = {}) {
  const platform = opts?.platform || process.platform;
  const spawnBase = basename(String(opts?.spawnCommand || ''));
  const binBase = basename(String(opts?.binaryPath || ''));
  const isSsh = Boolean(
    opts?.isSsh ||
      opts?.transport === 'ssh' ||
      /^ssh(?:\.exe)?$/i.test(spawnBase) ||
      /^ssh(?:\.exe)?$/i.test(binBase),
  );
  const defaultNames = isSsh
    ? [
        platform === 'win32' ? 'ssh.exe' : 'ssh',
        platform === 'win32' ? 'claude.exe' : 'claude',
        platform === 'win32' ? 'node.exe' : 'node',
      ]
    : [
        platform === 'win32' ? 'claude.exe' : 'claude',
        platform === 'win32' ? 'node.exe' : 'node',
      ];
  return killEngineProcessTree(pid, {
    ...opts,
    defaultNames,
    fallbackNameRe: isSsh ? /claude|node|ssh/i : /claude|node/i,
  });
}
