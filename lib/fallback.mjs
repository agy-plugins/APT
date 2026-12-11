import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLAUDE_EFFORT_SET,
  CLAUDE_MODEL_SLUG_RE,
} from './engines/claude-client.mjs';
import {
  CODEX_EFFORT_SET,
  CODEX_MODEL_SLUG_RE,
} from './engines/codex-client.mjs';
import { isTierAlias } from './model-format.mjs';

export const VALID_FALLBACK_MODES = Object.freeze(['worktree', 'readonly', 'review']);
export const VALID_FALLBACK_ENGINES = Object.freeze(['antigravity', 'codex', 'claude']);
export const FALLBACK_FAST_FAIL_WINDOW_MS = 90_000;
export const FALLBACK_MAX_HOPS = 3;

const VALID_FALLBACK_MODE_SET = new Set(VALID_FALLBACK_MODES);
const VALID_SLOT_KEYS = new Set(['engine', 'model', 'effort', 'reasoningEffort']);
const VALID_FALLBACKS_TOP_KEYS = new Set(['modes', 'global']);
const NONE_TOKENS = new Set(['none', 'off', 'disabled']);

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function normalizeEngineToken(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'antigravity' || s === 'agy') return 'antigravity';
  if (s === 'codex' || s === 'codex-cli' || s === 'codex_cli') return 'codex';
  if (s === 'claude' || s === 'claude-code' || s === 'claude_code' || s === 'claude-cli') {
    return 'claude';
  }
  return '';
}

function canonicalizeTier(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'default' || s === 'auto' || s === 'inherit') return '';
  if (s === 'pro' || s === 'gemini pro' || s === 'gemini-pro') return 'pro';
  if (s === 'flash' || s === 'gemini flash' || s === 'gemini-flash') return 'flash';
  if (
    s === 'flash_lite' ||
    s === 'flash-lite' ||
    s === 'lite' ||
    s === 'gemini flash lite' ||
    s === 'gemini-flash-lite'
  ) {
    return 'flash_lite';
  }
  return '';
}

function isInheritOrBlankModel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return !s || s === 'default' || s === 'auto' || s === '__follow_global__' || s === 'inherit' || s === '__inherit__';
}

function isInvalidAgyFallbackModelToken(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/[\r\n\u0000]/.test(s) || s.length > 160) return true;
  const low = s.toLowerCase();
  if (CODEX_EFFORT_SET.has(low) || CLAUDE_EFFORT_SET.has(low)) return true;
  if (/^family:/i.test(s)) return true;
  return false;
}

export function normAgyFallbackModel(raw) {
  const s = String(raw || '').trim();
  if (isInheritOrBlankModel(s)) return 'inherit';
  if (isInvalidAgyFallbackModelToken(s)) return '';
  const tier = canonicalizeTier(s);
  if (tier) return tier;
  return s;
}

export function normCodexSlug(raw) {
  const s = String(raw || '').trim();
  if (!s || !CODEX_MODEL_SLUG_RE.test(s)) return '';
  const low = s.toLowerCase();
  if (
    s === '__follow_global__' ||
    s === '__inherit__' ||
    low === 'inherit' ||
    low === 'default' ||
    low === 'auto' ||
    isTierAlias(s) ||
    CODEX_EFFORT_SET.has(low) ||
    CLAUDE_EFFORT_SET.has(low) ||
    /^MODEL_/i.test(s) ||
    /^family:/i.test(s)
  ) {
    return '';
  }
  return s;
}

export function normClaudeSlug(raw) {
  const s = String(raw || '').trim();
  if (!s || !CLAUDE_MODEL_SLUG_RE.test(s)) return '';
  const low = s.toLowerCase();
  if (
    s === '__follow_global__' ||
    s === '__inherit__' ||
    low === 'inherit' ||
    low === 'default' ||
    low === 'auto' ||
    isTierAlias(s) ||
    CODEX_EFFORT_SET.has(low) ||
    CLAUDE_EFFORT_SET.has(low) ||
    /^MODEL_/i.test(s) ||
    /^family:/i.test(s)
  ) {
    return '';
  }
  return s;
}

function validateAndNormalizeSlotInput(rawSlot, { isProjectOverride = false, pathLabel = 'fallbacks' } = {}) {
  if (rawSlot === undefined) {
    return { ok: true, clearOverride: isProjectOverride, value: isProjectOverride ? undefined : null };
  }
  if (rawSlot === null) {
    return { ok: true, clearOverride: isProjectOverride, value: isProjectOverride ? undefined : null };
  }
  if (typeof rawSlot === 'string') {
    const low = rawSlot.trim().toLowerCase();
    if (!low) {
      return { ok: true, clearOverride: isProjectOverride, value: isProjectOverride ? undefined : null };
    }
    if (low === 'inherit') {
      if (isProjectOverride) {
        return { ok: true, clearOverride: true, value: undefined };
      }
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid ${pathLabel}: global fallback slot cannot use "inherit".`,
      };
    }
    if (NONE_TOKENS.has(low)) {
      if (isProjectOverride) {
        return { ok: true, clearOverride: false, value: { engine: 'none' } };
      }
      if (low === 'disabled') {
        return { ok: true, clearOverride: false, value: null };
      }
      return { ok: true, clearOverride: false, value: null };
    }
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid ${pathLabel}: expected a fallback slot object or null.`,
    };
  }
  if (!isPlainObject(rawSlot)) {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid ${pathLabel}: expected a fallback slot object or null.`,
    };
  }
  for (const key of Object.keys(rawSlot)) {
    if (!VALID_SLOT_KEYS.has(key)) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid key "${key}" in ${pathLabel}. Expected engine, model, or effort.`,
      };
    }
  }
  if (!('engine' in rawSlot) || rawSlot.engine === undefined) {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Missing "engine" in ${pathLabel}.`,
    };
  }
  if (rawSlot.engine === null) {
    return { ok: true, clearOverride: isProjectOverride, value: isProjectOverride ? undefined : null };
  }
  if (typeof rawSlot.engine !== 'string') {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid engine in ${pathLabel}: expected a string.`,
    };
  }

  const rawEngLow = rawSlot.engine.trim().toLowerCase();
  if (!rawEngLow) {
    return { ok: true, clearOverride: isProjectOverride, value: isProjectOverride ? undefined : null };
  }
  if (rawEngLow === 'inherit') {
    if (!isProjectOverride) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid ${pathLabel}: global fallback slot cannot use "inherit".`,
      };
    }
    return { ok: true, clearOverride: true, value: undefined };
  }
  if (NONE_TOKENS.has(rawEngLow)) {
    return isProjectOverride
      ? { ok: true, clearOverride: false, value: { engine: 'none' } }
      : { ok: true, clearOverride: false, value: null };
  }

  const engine = normalizeEngineToken(rawEngLow);
  if (!engine) {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid engine "${rawSlot.engine}" in ${pathLabel}. Expected antigravity, codex, claude, or none.`,
    };
  }

  if ('model' in rawSlot && rawSlot.model !== undefined && rawSlot.model !== null && typeof rawSlot.model !== 'string') {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid model in ${pathLabel}: expected a string.`,
    };
  }
  const hasEffort = 'effort' in rawSlot && rawSlot.effort !== undefined && rawSlot.effort !== null;
  const hasReasoningEffort =
    'reasoningEffort' in rawSlot && rawSlot.reasoningEffort !== undefined && rawSlot.reasoningEffort !== null;
  if (hasEffort && typeof rawSlot.effort !== 'string') {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid effort in ${pathLabel}: expected a string.`,
    };
  }
  if (hasReasoningEffort && typeof rawSlot.reasoningEffort !== 'string') {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid reasoningEffort in ${pathLabel}: expected a string.`,
    };
  }

  const rawModel = typeof rawSlot.model === 'string' ? rawSlot.model.trim() : '';
  const effortStr = typeof rawSlot.effort === 'string' ? rawSlot.effort.trim().toLowerCase() : '';
  const reasoningEffortStr =
    typeof rawSlot.reasoningEffort === 'string' ? rawSlot.reasoningEffort.trim().toLowerCase() : '';
  if (effortStr && reasoningEffortStr && effortStr !== reasoningEffortStr) {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Conflicting effort ("${effortStr}") and reasoningEffort ("${reasoningEffortStr}") in ${pathLabel}.`,
    };
  }
  const rawEffort = effortStr || reasoningEffortStr;

  if (engine === 'antigravity') {
    if (rawModel && !isInheritOrBlankModel(rawModel) && isInvalidAgyFallbackModelToken(rawModel)) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid Antigravity fallback model "${rawModel}" in ${pathLabel}.`,
      };
    }
    if (
      rawModel &&
      (/^(?:sonnet|opus|haiku)(?:\[1m\])?$|^opusplan$/i.test(rawModel) ||
        /^codex(?:[-_]|$)/i.test(rawModel) ||
        /-codex$/i.test(rawModel))
    ) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Cross-engine model "${rawModel}" is not valid for Antigravity in ${pathLabel}.`,
      };
    }
    const model = normAgyFallbackModel(rawModel) || 'inherit';
    return {
      ok: true,
      clearOverride: false,
      value: { engine: 'antigravity', model, effort: '' },
    };
  }

  if (engine === 'codex') {
    let model = '';
    if (rawModel) {
      model = normCodexSlug(rawModel);
      if (!model) {
        return {
          ok: false,
          errorCode: 'invalid_request',
          error: `Invalid Codex fallback model slug "${rawModel}" in ${pathLabel}.`,
        };
      }
    }
    if (rawEffort && !CODEX_EFFORT_SET.has(rawEffort)) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid Codex reasoning effort "${rawEffort}" in ${pathLabel}.`,
      };
    }
    return {
      ok: true,
      clearOverride: false,
      value: { engine: 'codex', model, effort: rawEffort },
    };
  }

  // Claude
  let model = '';
  if (rawModel) {
    model = normClaudeSlug(rawModel);
    if (!model) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid Claude fallback model slug "${rawModel}" in ${pathLabel}.`,
      };
    }
  }
  if (rawEffort && !CLAUDE_EFFORT_SET.has(rawEffort)) {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: `Invalid Claude reasoning effort "${rawEffort}" in ${pathLabel}. Expected low, medium, high, xhigh, or max.`,
    };
  }
  return {
    ok: true,
    clearOverride: false,
    value: { engine: 'claude', model, effort: rawEffort },
  };
}

export function normalizeFallbackSlot(rawSlot, { isProjectOverride = false } = {}) {
  const res = validateAndNormalizeSlotInput(rawSlot, { isProjectOverride });
  if (res.ok) return res.value;
  return isProjectOverride ? undefined : null;
}

export function normalizeFallbacksConfig(raw, { isProjectOverride = false } = {}) {
  const src = isPlainObject(raw) ? raw : {};
  const rawModes = isPlainObject(src.modes) ? src.modes : {};
  if (isProjectOverride) {
    const modes = {};
    for (const mode of VALID_FALLBACK_MODES) {
      if (mode in rawModes) {
        const slot = normalizeFallbackSlot(rawModes[mode], { isProjectOverride: true });
        if (slot !== undefined) {
          modes[mode] = slot;
        }
      }
    }
    const out = {};
    if (Object.keys(modes).length > 0) {
      out.modes = modes;
    }
    if ('global' in src) {
      const globalSlot = normalizeFallbackSlot(src.global, { isProjectOverride: true });
      if (globalSlot !== undefined) {
        out.global = globalSlot;
      }
    }
    return out;
  }

  return {
    modes: {
      worktree: normalizeFallbackSlot(rawModes.worktree, { isProjectOverride: false }),
      readonly: normalizeFallbackSlot(rawModes.readonly, { isProjectOverride: false }),
      review: normalizeFallbackSlot(rawModes.review, { isProjectOverride: false }),
    },
    global: normalizeFallbackSlot(src.global, { isProjectOverride: false }),
  };
}

export function hasFallbacksOverrides(normFallbacks) {
  if (!isPlainObject(normFallbacks)) return false;
  if ('global' in normFallbacks && normFallbacks.global !== undefined) return true;
  if (isPlainObject(normFallbacks.modes) && Object.keys(normFallbacks.modes).length > 0) return true;
  return false;
}

export function isEmptyFallbacksConfig(normFallbacks) {
  if (!isPlainObject(normFallbacks)) return true;
  if (normFallbacks.global) return false;
  const modes = isPlainObject(normFallbacks.modes) ? normFallbacks.modes : {};
  return !VALID_FALLBACK_MODES.some((m) => Boolean(modes[m]));
}

export function validateFallbacksPatchInput(rawPatch, { isProjectOverride = false } = {}) {
  if (rawPatch === undefined) {
    return { ok: true, value: undefined };
  }
  if (rawPatch === null) {
    return isProjectOverride
      ? { ok: true, value: null }
      : { ok: false, errorCode: 'invalid_request', error: 'Invalid fallbacks payload: expected an object.' };
  }
  if (!isPlainObject(rawPatch)) {
    return {
      ok: false,
      errorCode: 'invalid_request',
      error: 'Invalid fallbacks payload: expected an object.',
    };
  }

  for (const key of Object.keys(rawPatch)) {
    if (!VALID_FALLBACKS_TOP_KEYS.has(key)) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: `Invalid fallbacks key "${key}". Expected "modes" or "global".`,
      };
    }
  }

  const normalizedPatch = {};
  if ('modes' in rawPatch && rawPatch.modes !== undefined) {
    if (!isPlainObject(rawPatch.modes)) {
      return {
        ok: false,
        errorCode: 'invalid_request',
        error: 'Invalid fallbacks.modes: expected an object.',
      };
    }
    const modesOut = {};
    for (const [mKey, mVal] of Object.entries(rawPatch.modes)) {
      if (!VALID_FALLBACK_MODE_SET.has(mKey)) {
        return {
          ok: false,
          errorCode: 'invalid_request',
          error: `Invalid fallbacks.modes key "${mKey}". Expected worktree, readonly, or review.`,
        };
      }
      const check = validateAndNormalizeSlotInput(mVal, {
        isProjectOverride,
        pathLabel: `fallbacks.modes.${mKey}`,
      });
      if (!check.ok) return check;
      if (isProjectOverride) {
        modesOut[mKey] = check.clearOverride ? undefined : check.value;
      } else if (mVal !== undefined) {
        modesOut[mKey] = check.value;
      }
    }
    normalizedPatch.modes = modesOut;
  }

  if ('global' in rawPatch) {
    const gCheck = validateAndNormalizeSlotInput(rawPatch.global, {
      isProjectOverride,
      pathLabel: 'fallbacks.global',
    });
    if (!gCheck.ok) return gCheck;
    if (isProjectOverride) {
      normalizedPatch.global = gCheck.clearOverride ? undefined : gCheck.value;
    } else if (rawPatch.global !== undefined) {
      normalizedPatch.global = gCheck.value;
    }
  }

  return { ok: true, value: normalizedPatch };
}

export function mergeFallbacksPatch(existingFallbacks, patchFallbacks, { isProjectOverride = false } = {}) {
  if (patchFallbacks === null) {
    return isProjectOverride
      ? {}
      : normalizeFallbacksConfig({}, { isProjectOverride: false });
  }
  const base = normalizeFallbacksConfig(existingFallbacks, { isProjectOverride });
  if (!isPlainObject(patchFallbacks)) {
    return base;
  }

  if (isProjectOverride) {
    const nextModes = { ...(base.modes || {}) };
    if (isPlainObject(patchFallbacks.modes)) {
      for (const mode of VALID_FALLBACK_MODES) {
        if (!(mode in patchFallbacks.modes)) continue;
        const norm = normalizeFallbackSlot(patchFallbacks.modes[mode], { isProjectOverride: true });
        if (norm === undefined) {
          delete nextModes[mode];
        } else {
          // Whole-slot replacement prevents half-inheritance across engines.
          nextModes[mode] = { ...norm };
        }
      }
    }
    const out = {};
    if (Object.keys(nextModes).length > 0) {
      out.modes = nextModes;
    }
    if ('global' in patchFallbacks) {
      const normGlobal = normalizeFallbackSlot(patchFallbacks.global, { isProjectOverride: true });
      if (normGlobal !== undefined) {
        out.global = { ...normGlobal };
      }
    } else if (base.global) {
      out.global = { ...base.global };
    }
    return out;
  }

  const next = {
    modes: { ...(base.modes || {}) },
    global: base.global ? { ...base.global } : null,
  };
  if (isPlainObject(patchFallbacks.modes)) {
    for (const mode of VALID_FALLBACK_MODES) {
      if (!(mode in patchFallbacks.modes) || patchFallbacks.modes[mode] === undefined) continue;
      const norm = normalizeFallbackSlot(patchFallbacks.modes[mode], { isProjectOverride: false });
      next.modes[mode] = norm ? { ...norm } : null;
    }
  }
  if ('global' in patchFallbacks && patchFallbacks.global !== undefined) {
    const normGlobal = normalizeFallbackSlot(patchFallbacks.global, { isProjectOverride: false });
    next.global = normGlobal ? { ...normGlobal } : null;
  }
  return next;
}

function isFsPathKey(rawKey) {
  const s = String(rawKey || '').trim();
  if (!s) return false;
  return (
    s.startsWith('/') ||
    s.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(s) ||
    s.toLowerCase().startsWith('file://')
  );
}

function normalizeScopeLookupKey(rawKey) {
  let s = String(rawKey || '').trim();
  if (!s) return '';
  if (!isFsPathKey(s)) return s;
  if (s.toLowerCase().startsWith('file://')) {
    try {
      s = fileURLToPath(s);
    } catch {
      s = s.replace(/^file:\/\/\/([A-Za-z]:)/i, '$1').replace(/^file:\/\//i, '/');
    }
  }
  if (/^\\\\\?\\UNC\\/i.test(s)) {
    s = `\\\\${s.slice(8)}`;
  } else if (/^\\\\\?\\[A-Za-z]:/.test(s)) {
    s = s.slice(4);
  }
  const resolved = resolve(s).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function findProjectEntryForScope(projectsMap, scopeKey = '', workspacePath = '') {
  if (!isPlainObject(projectsMap)) return null;
  const candidates = [scopeKey, workspacePath].filter(Boolean);
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(projectsMap, c) && isPlainObject(projectsMap[c])) {
      return projectsMap[c];
    }
  }
  const normalizedTargets = new Set(candidates.map((c) => normalizeScopeLookupKey(c)).filter(Boolean));
  if (normalizedTargets.size === 0) return null;
  for (const [k, v] of Object.entries(projectsMap)) {
    if (!isPlainObject(v)) continue;
    if (normalizedTargets.has(normalizeScopeLookupKey(k))) {
      return v;
    }
  }
  return null;
}

function resolveSingleEffectiveSlot(globalSlot, hasProjectSlot, projSlot) {
  if (hasProjectSlot) {
    if (projSlot?.engine === 'none') {
      return { effective: null, source: 'project_disabled' };
    }
    return { effective: projSlot ? { ...projSlot } : null, source: 'project' };
  }
  if (globalSlot) {
    return { effective: { ...globalSlot }, source: 'global' };
  }
  return { effective: null, source: 'none' };
}

export function resolveEffectiveFallbacks(settingsDoc, scopeKey = '', workspacePath = '', opts = {}) {
  const globalLayer = normalizeFallbacksConfig(settingsDoc?.fallbacks, { isProjectOverride: false });
  const projEntry =
    opts && isPlainObject(opts.projectEntry)
      ? opts.projectEntry
      : findProjectEntryForScope(settingsDoc?.projects, scopeKey, workspacePath);
  const projectLayer = normalizeFallbacksConfig(projEntry?.fallbacks, { isProjectOverride: true });

  const modes = {};
  const modeSources = {};
  for (const mode of VALID_FALLBACK_MODES) {
    const hasProj = Boolean(projectLayer.modes && mode in projectLayer.modes);
    const resolved = resolveSingleEffectiveSlot(
      globalLayer.modes[mode],
      hasProj,
      hasProj ? projectLayer.modes[mode] : null,
    );
    modes[mode] = resolved.effective;
    modeSources[mode] = resolved.source;
  }
  const hasProjGlobal = 'global' in projectLayer;
  const resolvedGlobal = resolveSingleEffectiveSlot(
    globalLayer.global,
    hasProjGlobal,
    hasProjGlobal ? projectLayer.global : null,
  );

  return {
    modes,
    global: resolvedGlobal.effective,
    sources: {
      modes: modeSources,
      global: resolvedGlobal.source,
    },
    globalLayer,
    projectLayer,
    hasProjectOverride: hasFallbacksOverrides(projectLayer),
  };
}

export function computeFallbackCandidateKey(
  candidate,
  {
    claudeTransport = 'local',
    claudeSshMode = 'stdin_review',
    resolveAgyCanonicalModelFn = null,
    codexBaseline = null,
    claudeBaseline = null,
  } = {},
) {
  const engine = normalizeEngineToken(candidate?.engine) || 'antigravity';
  if (engine === 'antigravity') {
    let modelPart = String(candidate?.canonicalKeyOverride || '').trim();
    if (!modelPart) {
      const rawModel = String(candidate?.model || '').trim() || 'inherit';
      modelPart =
        typeof resolveAgyCanonicalModelFn === 'function'
          ? String(resolveAgyCanonicalModelFn(rawModel) || '').trim()
          : '';
      if (!modelPart) {
        modelPart = normAgyFallbackModel(rawModel) || rawModel || 'inherit';
      }
    }
    return `antigravity:${modelPart.toLowerCase()}`;
  }
  if (engine === 'codex') {
    const baseSlug = String(codexBaseline?.model || '').trim().toLowerCase();
    const baseEff = String(codexBaseline?.effort ?? codexBaseline?.reasoningEffort ?? '').trim().toLowerCase();
    const rawSlug = String(candidate?.model || '').trim().toLowerCase();
    const rawEff = String(candidate?.effort ?? candidate?.reasoningEffort ?? '').trim().toLowerCase();
    const slug = rawSlug || baseSlug;
    const eff = rawEff || (!rawSlug ? baseEff : '');
    return `codex:${slug}@${eff}`;
  }
  const tr = String(claudeTransport || 'local').trim().toLowerCase() === 'ssh' ? 'ssh' : 'local';
  const sshMode = tr === 'ssh' ? String(claudeSshMode || 'stdin_review').trim().toLowerCase() : 'local';
  const baseSlug = String(claudeBaseline?.model || '').trim().toLowerCase();
  const baseEff = String(claudeBaseline?.effort ?? claudeBaseline?.reasoningEffort ?? '').trim().toLowerCase();
  const rawSlug = String(candidate?.model || '').trim().toLowerCase();
  const rawEff = String(candidate?.effort ?? candidate?.reasoningEffort ?? '').trim().toLowerCase();
  const slug = rawSlug || baseSlug;
  const eff = rawEff || (!rawSlug ? baseEff : '');
  return `claude:${tr}:${sshMode}:${slug}@${eff}`;
}

function normalizeAllowFallbackFlag(raw) {
  if (raw === false || raw === 'false' || raw === 0 || raw === '0') return false;
  if (raw === true || raw === 'true' || raw === 1 || raw === '1') return true;
  return 'auto';
}

export function buildDispatchFallbackChain({
  threadType = 'worktree',
  primary = {},
  effectiveFallbacks = null,
  requestedEngine = '',
  requestedModel = '',
  settingsDefaultEngine = 'antigravity',
  matchesSettingsDefaultModel = true,
  allowFallback = 'auto',
  fromSettingsDefault = false,
  purpose = '',
  claudeTransport = 'local',
  claudeSshMode = 'stdin_review',
  resolveAgyCanonicalModelFn = null,
  codexBaseline = null,
  claudeBaseline = null,
} = {}) {
  const cleanType = VALID_FALLBACK_MODE_SET.has(threadType) ? threadType : 'worktree';
  const allowFlag = normalizeAllowFallbackFlag(allowFallback);
  const cleanPurpose = String(purpose || '').trim();
  const normReqEngine = requestedEngine ? normalizeEngineToken(requestedEngine) : '';
  const cleanReqModel = String(requestedModel || '').trim();
  const normSettingsEng = normalizeEngineToken(settingsDefaultEngine) || 'antigravity';

  let enabled = false;
  let disabledReason = '';
  if (cleanPurpose === 'task_dossier_refresh') {
    enabled = false;
    disabledReason = 'purpose_disabled';
  } else if (allowFlag === false) {
    enabled = false;
    disabledReason = 'caller_disabled';
  } else if (allowFlag === true) {
    enabled = true;
  } else {
    // 'auto' boundary: only pure MCP omission of engine+model OR Sidecar fromSettingsDefault without deviation
    const callerOmittedEngineAndModel = !normReqEngine && isInheritOrBlankModel(cleanReqModel) && cleanReqModel.toLowerCase() !== 'inherit';
    const matchesDrawerDefault =
      Boolean(fromSettingsDefault) &&
      (!normReqEngine || normReqEngine === normSettingsEng) &&
      Boolean(matchesSettingsDefaultModel);
    if (callerOmittedEngineAndModel || matchesDrawerDefault) {
      enabled = true;
    } else {
      enabled = false;
      disabledReason = 'explicit_override';
    }
  }

  const hop0 = {
    hopIndex: 0,
    role: 'primary',
    engine: normalizeEngineToken(primary?.engine) || normSettingsEng,
    model: String(primary?.model || '').trim(),
    effort: String(primary?.effort ?? primary?.reasoningEffort ?? '').trim().toLowerCase(),
    engineSource: primary?.engineSource || 'default_fallback',
    modelSource: primary?.modelSource || 'default_fallback',
  };
  hop0.key = computeFallbackCandidateKey(
    {
      ...hop0,
      canonicalKeyOverride: primary?.canonicalKeyOverride || '',
    },
    { claudeTransport, claudeSshMode, resolveAgyCanonicalModelFn, codexBaseline, claudeBaseline },
  );

  const chain = [hop0];
  if (!enabled || !effectiveFallbacks) {
    return {
      enabled: false,
      disabledReason: disabledReason || (!effectiveFallbacks ? 'no_fallbacks' : ''),
      resolvedThreadType: cleanType,
      chain,
    };
  }

  const seenKeys = new Set([hop0.key]);
  const modeSlot = effectiveFallbacks?.modes?.[cleanType] || null;
  if (modeSlot && modeSlot.engine && modeSlot.engine !== 'none' && chain.length < FALLBACK_MAX_HOPS) {
    const key1 = computeFallbackCandidateKey(modeSlot, {
      claudeTransport,
      claudeSshMode,
      resolveAgyCanonicalModelFn,
      codexBaseline,
      claudeBaseline,
    });
    if (!seenKeys.has(key1)) {
      seenKeys.add(key1);
      chain.push({
        hopIndex: chain.length,
        role: 'mode_fallback',
        engine: modeSlot.engine,
        model: String(modeSlot.model || '').trim(),
        effort: String(modeSlot.effort || '').trim().toLowerCase(),
        engineSource: 'fallback_mode',
        modelSource: 'fallback_mode',
        key: key1,
      });
    }
  }

  const globalSlot = effectiveFallbacks?.global || null;
  if (globalSlot && globalSlot.engine && globalSlot.engine !== 'none' && chain.length < FALLBACK_MAX_HOPS) {
    const key2 = computeFallbackCandidateKey(globalSlot, {
      claudeTransport,
      claudeSshMode,
      resolveAgyCanonicalModelFn,
      codexBaseline,
      claudeBaseline,
    });
    if (!seenKeys.has(key2)) {
      seenKeys.add(key2);
      chain.push({
        hopIndex: chain.length,
        role: 'global_fallback',
        engine: globalSlot.engine,
        model: String(globalSlot.model || '').trim(),
        effort: String(globalSlot.effort || '').trim().toLowerCase(),
        engineSource: 'fallback_global',
        modelSource: 'fallback_global',
        key: key2,
      });
    }
  }

  return {
    enabled: chain.length > 1,
    disabledReason: chain.length > 1 ? '' : 'no_distinct_candidates',
    resolvedThreadType: cleanType,
    chain,
  };
}

export function classifyFallbackError({
  phase = 1,
  engine = '',
  error = '',
  errorCode = '',
  statusCode = null,
  rateLimitRejected = false,
  assistantErrorType = '',
  canceled = false,
  archived = false,
  hasSubstantiveOutput = false,
  isModelRejection = false,
} = {}) {
  if (canceled) {
    return { fallbackable: false, reason: 'canceled' };
  }
  if (archived) {
    return { fallbackable: false, reason: 'archived' };
  }
  if (phase === 2 && hasSubstantiveOutput) {
    return { fallbackable: false, reason: 'substantive_output' };
  }

  const errObj = error && typeof error === 'object' ? error : null;
  const code = String(errorCode || errObj?.code || '').trim();
  const status = Number(statusCode ?? errObj?.httpStatus ?? errObj?.statusCode ?? errObj?.status ?? 0) || 0;
  const message = String(errObj ? errObj.message || '' : error || '').trim();
  const lowMsg = message.toLowerCase();
  const assistErr = String(assistantErrorType || '').trim().toLowerCase();

  // Fail-closed NON-fallbackable conditions MUST take absolute priority.
  if (code === 'claude_ssh_secret_detected' || /secret.*detected|hardcoded secret/i.test(lowMsg)) {
    return { fallbackable: false, reason: 'claude_ssh_secret_detected' };
  }
  if (
    code === 'scope_conflict' ||
    code === 'claude_ssh_auto_refresh_forbidden' ||
    code === 'task_dossier_refresh_forbidden' ||
    code === 'invalid_request' ||
    code === 'attachment_limit_exceeded' ||
    /scope.*conflict|cross-project|workspace.*mismatch|retired coordinator|archived task|worktreePath must point to|both `title` and `taskPrompt` are required|invalid workspacePath|invalid workspaceKey|invalid reviewContext/i.test(
      message,
    )
  ) {
    return { fallbackable: false, reason: code || 'fail_closed_validation' };
  }

  // Phase 1 & Phase 2 classification
  if (
    phase === 1 &&
    (code === 'claude_ssh_stdin_review_worktree_forbidden' ||
      code === 'claude_ssh_remote_mirror_worktree_forbidden' ||
      code === 'claude_ssh_remote_mirror_worktree_required' ||
      code === 'capability_incompatible' ||
      /stdin_review.*forbids.*worktree|mirrorWriteMode.*off.*forbids.*worktree|requires an isolated linked git worktree/i.test(
        lowMsg,
      ))
  ) {
    return { fallbackable: true, reason: 'capability_incompatible' };
  }

  if (
    code === 'claude_ssh_serial_busy' ||
    code === 'claude_ssh_busy' ||
    code === 'engine_busy' ||
    status === 409 ||
    /serial lock|concurrent.*ssh|another.*ssh.*in flight|engine_busy/i.test(lowMsg)
  ) {
    return { fallbackable: true, reason: 'engine_busy' };
  }

  if (
    Boolean(rateLimitRejected) ||
    assistErr === 'rate_limit' ||
    assistErr === 'billing_error' ||
    code === 'quota_exhausted' ||
    code === 'rate_limit_exceeded' ||
    status === 429 ||
    /quota.*exhausted|remainingfraction\s*(?:===|=|:)\s*0|insufficient_quota|out of quota|rate[_\s-]*limit|hit your limit|too many requests|usage[_\s-]*limit|credit balance is too low|resource_exhausted|\b(?:http(?:\s+status)?|status(?:\s+code)?|err(?:or)?)\s*[:=#]?\s*429\b|\b429\s+too many requests\b/i.test(
      lowMsg,
    )
  ) {
    return { fallbackable: true, reason: 'quota_exhausted' };
  }

  if (
    Boolean(isModelRejection) ||
    code === 'model_unavailable' ||
    code === 'model_not_found' ||
    code === 'unsupported_model' ||
    /model[_\s-]*(?:not[_\s-]*found|unavailable|unsupported|does not exist|deprecated|not enabled|rejected)|unsupported[_\s-]*model|unknown model|no capacity for model/i.test(
      lowMsg,
    )
  ) {
    return { fallbackable: true, reason: 'model_unavailable' };
  }

  if (
    assistErr === 'authentication_failed' ||
    code === 'auth_failed' ||
    status === 401 ||
    /authentication[_\s-]*failed|invalid[_\s-]*api[_\s-]*key|\bunauthorized\b|not logged in|please login|auth.*expired|token.*expired|\b(?:http(?:\s+status)?|status(?:\s+code)?|err(?:or)?)\s*[:=#]?\s*401\b|\b401\s+unauthorized\b|\b(?:http(?:\s+status)?|status(?:\s+code)?|err(?:or)?)\s*[:=#]?\s*403\b.*forbidden|claude auth login|codex login/i.test(
      lowMsg,
    )
  ) {
    return { fallbackable: true, reason: 'auth_failed' };
  }

  if (
    assistErr === 'server_error' ||
    code === 'service_unavailable' ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    /overloaded_error|service unavailable|bad gateway|internal server error|temporarily unavailable|server_error|\boverloaded\b|\b(?:http(?:\s+status)?|status(?:\s+code)?|err(?:or)?)\s*[:=#]?\s*(?:502|503|504|529)\b|\b(?:502|503|504|529)\s+(?:bad gateway|service unavailable|gateway timeout|overloaded)\b/i.test(
      lowMsg,
    )
  ) {
    return { fallbackable: true, reason: 'service_unavailable' };
  }

  if (
    code === 'claude_ssh_unreachable' ||
    code === 'claude_ssh_timeout' ||
    code === 'claude_ssh_host_invalid' ||
    code === 'transport_unreachable' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET' ||
    /ssh.*(?:unreachable|timed?\s*out|connection refused|connection reset|broken pipe|closed by remote|handshake|host.*(?:required|missing|not configured)|could not resolve hostname|permission denied \(publickey\))|stream disconnected|network error|econnrefused|etimedout|ehostunreach|enetunreach|econnreset|fetch failed/i.test(
      lowMsg,
    )
  ) {
    return { fallbackable: true, reason: 'transport_unreachable' };
  }

  if (
    phase === 1 &&
    (code === 'ENOENT' ||
      code === 'engine_unavailable' ||
      code === 'codex_not_installed' ||
      code === 'claude_not_installed' ||
      code === 'claude_ssh_not_installed' ||
      code === 'ls_unavailable' ||
      /was not found on path|not installed|executable could not be resolved|binary.*not found|\benoent\b|no active antigravity language server|language server.*unavailable|ls.*unreachable|endpoint.*unavailable/i.test(
        lowMsg,
      ))
  ) {
    return { fallbackable: true, reason: 'engine_unavailable' };
  }

  void engine;
  return { fallbackable: false, reason: 'non_fallbackable_error' };
}

function formatHopDescriptor(hop) {
  if (!hop || !hop.engine) return '';
  const eng = String(hop.engine).trim();
  const model = String(hop.model || '').trim();
  const eff = String(hop.effort || '').trim();
  if (!model) return eff ? `${eng} (@${eff})` : eng;
  return eff ? `${eng} (${model}@${eff})` : `${eng} (${model})`;
}

export function formatFallbackSummary(fallbackInfo, locale = 'en') {
  if (!fallbackInfo || typeof fallbackInfo !== 'object') return '';
  const fromText = formatHopDescriptor(fallbackInfo.from) || String(fallbackInfo.fromEngine || '').trim();
  const toText = formatHopDescriptor(fallbackInfo.to) || String(fallbackInfo.toEngine || '').trim();
  const reason = String(fallbackInfo.reason || '').trim();
  const phase = Number(fallbackInfo.phase) || 1;
  const hopIdx = Number(fallbackInfo.hopIndex) || 0;
  const totalHops = Number(fallbackInfo.totalHops) || 0;
  const hopsLabel = totalHops > 0 ? `${hopIdx}/${Math.max(1, totalHops - 1)}` : `#${hopIdx}`;
  const isZh = String(locale || '').toLowerCase().startsWith('zh');
  if (fallbackInfo.exhausted) {
    return isZh
      ? `自动回退已耗尽 (${fromText} -> ${toText || '-'}, 原因: ${reason || 'unknown'})`
      : `Auto-fallback exhausted (${fromText} -> ${toText || '-'}, reason: ${reason || 'unknown'})`;
  }
  const route = fromText && toText ? `${fromText} -> ${toText}` : toText || fromText;
  return isZh
    ? `自动回退 [${hopsLabel}]: ${route}${reason ? ` (原因: ${reason}, 阶段 ${phase})` : ''}`
    : `Auto-fallback [${hopsLabel}]: ${route}${reason ? ` (reason: ${reason}, phase ${phase})` : ''}`;
}
