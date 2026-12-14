import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  formatWorkspaceFileAttachmentsBlock,
  getStateDir,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  THREAD_ATTACHMENT_CODEX_IMAGE_MIMES,
  THREAD_ATTACHMENT_IMAGE_MIME_EXT,
  validateThreadAttachments,
} from '../ls-client.mjs';
import { formatModelDisplay, isTierAlias, sanitizeModelDisplayText } from '../model-format.mjs';
import {
  buildCodexExecArgs,
  buildCodexResumeArgs,
  CODEX_EFFORT_SET,
  getCodexHome,
  isPidAlive,
  killCodexProcessTree,
  probeCodexEnvironment,
  readCodexConfigSummary,
  readCodexModelsCatalog,
  resolveCodexModelsCatalog,
  resolveCodexExecutable,
  spawnCodexTurn,
  validateCodexEffort,
  validateCodexModelSlug,
  validateCodexSandboxMode,
  validateCodexSessionId,
} from './codex-client.mjs';
import {
  appendCodexHostEvent,
  extractCodexDuration,
  extractCodexThreadCompletion,
  extractCodexUsage,
  getCodexEventsPath,
  getCodexRunDir,
  getCodexTurnFiles,
  loadCodexEvents,
  parseCodexThreadTimeline,
  peekCodexLiveActivity,
  readCodexTurnStderrTail,
  statCodexEvents,
} from './codex-events.mjs';

function normalizePathCmpForHost(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const norm = resolve(raw);
  return process.platform === 'win32' || /^[a-zA-Z]:[\\/]/.test(norm) ? norm.toLowerCase() : norm;
}

export function isSubpathStrictlyOrEqual(childPath, parentPath) {
  const cmpChild = normalizePathCmpForHost(childPath);
  const cmpParent = normalizePathCmpForHost(parentPath);
  if (!cmpChild || !cmpParent) return false;
  if (cmpChild === cmpParent) return true;
  const rel = relative(cmpParent, cmpChild);
  return Boolean(
    rel &&
      rel !== '.' &&
      rel !== '..' &&
      !rel.startsWith('../') &&
      !rel.startsWith('..\\') &&
      !isAbsolute(rel),
  );
}

export function assertSafeCodexDirectory(dirPath, realParentBoundary, { mode = 0o700 } = {}) {
  mkdirSync(dirPath, { recursive: true, mode });
  try {
    chmodSync(dirPath, mode);
  } catch {
    // Best-effort permission hardening on Windows/restricted filesystems
  }
  const lst = lstatSync(dirPath);
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new Error(`Unsafe Codex directory (symlink or non-directory): "${dirPath}".`);
  }
  const realDir = realpathSync(dirPath);
  if (realParentBoundary && !isSubpathStrictlyOrEqual(realDir, realParentBoundary)) {
    throw new Error(`Codex directory "${dirPath}" escapes allowed codex-runs boundary.`);
  }
  return realDir;
}

export function cleanupStagedCodexFiles(files = []) {
  if (!Array.isArray(files) || files.length === 0) return;
  for (const f of files) {
    if (!f) continue;
    try {
      unlinkSync(f);
    } catch {
      // Best-effort cleanup of partially staged Codex attachments
    }
  }
}

function stageCodexAttachmentsForTurn(
  thread,
  turnSeq,
  rawAttachments = [],
  { baseRunDir = '', writeFileFn = writeFileSync } = {},
) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
    return { stagedPaths: [], stagedFilesCreated: [], attachmentsMeta: [], workspaceFiles: [] };
  }
  const preBinary = [];
  const rawBinaryForValidate = [];
  const workspaceFiles = [];
  const seenWorkspacePaths = new Set();
  for (const att of rawAttachments) {
    if (!att || typeof att !== 'object') continue;
    const kind = String(att.kind || '').trim().toLowerCase();
    if (kind === 'workspace_file') {
      const cleanPath = String(att.path || '').trim().replace(/\\/g, '/');
      if (!cleanPath || seenWorkspacePaths.has(cleanPath)) continue;
      seenWorkspacePaths.add(cleanPath);
      workspaceFiles.push({
        kind: 'workspace_file',
        path: cleanPath,
        name: String(att.name || cleanPath.split('/').pop() || 'file'),
        ...(Number(att.byteSize) > 0 ? { byteSize: Math.round(Number(att.byteSize)) } : {}),
        isImage: false,
      });
      continue;
    }
    if (att.buffer && (Buffer.isBuffer(att.buffer) || att.buffer instanceof Uint8Array)) {
      const mime = String(att.mimeType || '').trim().toLowerCase();
      if (!THREAD_ATTACHMENT_CODEX_IMAGE_MIMES.has(mime)) {
        const err = new Error(`Attachment MIME type "${mime}" is not supported by Codex CLI.`);
        err.code = 'attachment_mime_unsupported';
        err.statusCode = 400;
        throw err;
      }
      preBinary.push({
        kind: 'image',
        name: String(att.name || 'image'),
        mimeType: mime,
        ext: att.ext || THREAD_ATTACHMENT_IMAGE_MIME_EXT[mime] || 'png',
        buffer: Buffer.isBuffer(att.buffer) ? att.buffer : Buffer.from(att.buffer),
        byteSize: Number(att.byteSize) || att.buffer.length,
        isImage: true,
      });
    } else {
      rawBinaryForValidate.push(att);
    }
  }

  let validatedExtraBinary = [];
  if (rawBinaryForValidate.length > 0) {
    validatedExtraBinary = validateThreadAttachments(rawBinaryForValidate, {
      engine: 'codex',
    }).binaryAttachments;
  }
  const allBinary = [...preBinary, ...validatedExtraBinary];
  const stagedPaths = [];
  const stagedFilesCreated = [];
  const attachmentsMeta = [];

  if (allBinary.length > 0) {
    const stateDir = getStateDir();
    const codexRunsRoot = join(stateDir, 'codex-runs');
    const realRunsRoot = assertSafeCodexDirectory(codexRunsRoot, '', { mode: 0o700 });
    const runDir = baseRunDir || getCodexRunDir(thread);
    if (!runDir) {
      throw new Error('Unable to resolve Codex run directory for attachment staging.');
    }
    const realRunDir = assertSafeCodexDirectory(runDir, realRunsRoot, { mode: 0o700 });
    const attachmentsDir = join(realRunDir, 'attachments');
    const realAttDir = assertSafeCodexDirectory(attachmentsDir, realRunDir, { mode: 0o700 });

    try {
      for (let idx = 0; idx < allBinary.length; idx++) {
        const item = allBinary[idx];
        const rand8 = randomBytes(4).toString('hex');
        const ext = THREAD_ATTACHMENT_IMAGE_MIME_EXT[item.mimeType] || item.ext || 'png';
        const mediaName = `turn-${turnSeq}-${idx}-${rand8}.${ext}`;
        const targetPath = join(realAttDir, mediaName);
        writeFileFn(targetPath, item.buffer, { flag: 'wx', mode: 0o600 });
        stagedFilesCreated.push(targetPath);
        try {
          chmodSync(targetPath, 0o600);
        } catch {
          // Best-effort permission hardening
        }
        const lst = lstatSync(targetPath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          throw new Error(`Unsafe staged Codex attachment path "${targetPath}".`);
        }
        const realTarget = realpathSync(targetPath);
        if (!isSubpathStrictlyOrEqual(realTarget, realAttDir)) {
          throw new Error(`Staged Codex attachment path escapes attachments boundary.`);
        }
        stagedPaths.push(realTarget);
        attachmentsMeta.push({
          kind: 'image',
          name: item.name,
          mimeType: item.mimeType,
          mediaName,
          byteSize: item.byteSize,
          isImage: true,
        });
      }
    } catch (stageErr) {
      cleanupStagedCodexFiles(stagedFilesCreated);
      throw stageErr;
    }
  }

  for (const wf of workspaceFiles) {
    attachmentsMeta.push(wf);
  }

  return {
    stagedPaths,
    stagedFilesCreated,
    attachmentsMeta,
    workspaceFiles,
  };
}

function throwWorktreeRemovedError() {
  const err = new Error('该线程的隔离 Worktree 已清理，禁止直接写入主仓，请新建 Worktree 线程');
  err.code = 'worktree_removed';
  throw err;
}

/**
 * Validates that an isolated Worktree thread still has its dedicated real Git worktree directory
 * on disk (blocking symlinks/junctions, fake empty dirs, and paths overlapping or nested inside
 * `repoRoot`) before allowing follow-up execution.
 */
export function assertCodexWorktreeAvailableForFollowUp(thread, fallbackWorkDir = '') {
  if (!thread || typeof thread !== 'object') {
    return { isWorktreeThread: false, workDir: String(fallbackWorkDir || '').trim() };
  }
  const type = String(thread.threadType || '').trim();
  const isWorktreeThread =
    type === 'worktree' ||
    (type !== 'readonly' &&
      type !== 'review' &&
      (Boolean(thread.worktreePath) || Boolean(thread.branch) || thread.createWorktree === true));

  if (!isWorktreeThread) {
    return {
      isWorktreeThread: false,
      workDir:
        String(fallbackWorkDir || '').trim() ||
        String(thread.worktreePath || thread.repoRoot || thread.workspacePath || '').trim(),
    };
  }

  const wt = String(thread.worktreePath || '').trim();
  if (!wt) {
    throwWorktreeRemovedError();
  }

  let realWt = '';
  try {
    const st = lstatSync(wt);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throwWorktreeRemovedError();
    }
    realWt = realpathSync(wt);
  } catch (err) {
    if (err?.code === 'worktree_removed') throw err;
    throwWorktreeRemovedError();
  }

  const repoRoot = String(thread.repoRoot || '').trim();
  if (repoRoot) {
    let realRepo = '';
    try {
      realRepo = existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot);
    } catch {
      realRepo = resolve(repoRoot);
    }
    const cmpWt = normalizePathCmpForHost(realWt);
    const cmpRepo = normalizePathCmpForHost(realRepo);
    const relFromRepo = relative(cmpRepo, cmpWt);
    const insideOrEqualRepo =
      cmpWt === cmpRepo ||
      relFromRepo === '' ||
      relFromRepo === '.' ||
      (relFromRepo !== '..' &&
        !relFromRepo.startsWith('../') &&
        !relFromRepo.startsWith('..\\') &&
        !isAbsolute(relFromRepo));
    if (insideOrEqualRepo) {
      throwWorktreeRemovedError();
    }
  }

  if (!existsSync(join(realWt, '.git'))) {
    throwWorktreeRemovedError();
  }

  return { isWorktreeThread: true, workDir: realWt };
}

const activeCodexChildren = new Map(); // threadId -> { pid, turnSeq, exited, exitCode, exitSignal }

const EFFORT_DISPLAY = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

export function getActiveCodexProcessEntry(threadId) {
  return activeCodexChildren.get(threadId) || null;
}

export function clearActiveCodexProcessEntry(threadId) {
  activeCodexChildren.delete(threadId);
}

/**
 * Formats a Codex model slug + reasoning effort into a clean display label with zero U+00B7.
 */
export function formatCodexModelDisplay(slug = '', effort = '', catalogModels = []) {
  const cleanSlug = String(slug || '').trim();
  const cleanEffort = String(effort || '').trim().toLowerCase();
  const matched = (Array.isArray(catalogModels) ? catalogModels : []).find(
    (m) => m && m.slug === cleanSlug,
  );
  const baseName = sanitizeModelDisplayText(
    matched?.displayName || (cleanSlug ? formatModelDisplay(cleanSlug) : 'Codex CLI'),
  );
  if (cleanEffort && EFFORT_DISPLAY[cleanEffort]) {
    return sanitizeModelDisplayText(`${baseName} (${EFFORT_DISPLAY[cleanEffort]})`);
  }
  return baseName || 'Codex CLI';
}

export function resolveCodexCompactLimit(slug = '', catalogModels = []) {
  const cleanSlug = String(slug || '').trim();
  if (!cleanSlug || !Array.isArray(catalogModels)) return 0;
  const matched = catalogModels.find((m) => m && m.slug === cleanSlug);
  if (!matched) return 0;
  return Number(matched.autoCompactTokenLimit) || Number(matched.contextWindow) || 0;
}

/**
 * Parses model / reasoningEffort inputs, supporting `slug`, `slug@effort`, `codex:slug@effort`,
 * while ignoring Antigravity abstract tier aliases (`inherit`, `pro`, `flash`, `flash_lite`).
 */
export function parseCodexModelAndEffort(rawModel = '', rawEffort = '') {
  let modelStr = String(rawModel || '').trim();
  let effortStr = String(rawEffort || '').trim().toLowerCase();

  if (modelStr.toLowerCase().startsWith('codex:')) {
    modelStr = modelStr.slice('codex:'.length).trim();
  }
  const atIdx = modelStr.lastIndexOf('@');
  if (atIdx > 0) {
    const suffix = modelStr.slice(atIdx + 1).trim().toLowerCase();
    if (CODEX_EFFORT_SET.has(suffix)) {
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
    CODEX_EFFORT_SET.has(modelLower) ||
    /^MODEL_/i.test(modelStr) ||
    /^family:/i.test(modelStr)
  ) {
    modelStr = '';
  }

  return {
    model: modelStr ? validateCodexModelSlug(modelStr) : '',
    reasoningEffort: effortStr ? validateCodexEffort(effortStr) : '',
  };
}

function hasCurrentTurnEndedInEvents(events, expectedTurnSeq = 0) {
  if (!Array.isArray(events) || events.length === 0) return false;
  let lastTurnInputIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev?.type === 'pt.turn_input') {
      lastTurnInputIdx = i;
      break;
    }
  }
  const slice = lastTurnInputIdx >= 0 ? events.slice(lastTurnInputIdx + 1) : events;
  for (let i = slice.length - 1; i >= 0; i--) {
    const t = slice[i]?.type;
    if (t === 'turn.completed' || t === 'turn.failed') return true;
    if (t === 'pt.turn_exit') {
      const turnNum = Number(slice[i]?.turn) || 0;
      if (!expectedTurnSeq || !turnNum || turnNum >= expectedTurnSeq) return true;
    }
  }
  return false;
}

function hasTurnExitRecorded(events, turnSeq) {
  if (!Array.isArray(events)) return false;
  return events.some((ev) => ev?.type === 'pt.turn_exit' && Number(ev.turn) === Number(turnSeq));
}

function clearCodexErrorFields(thread) {
  let changed = false;
  if (thread.codex.abnormalExit) {
    thread.codex.abnormalExit = false;
    changed = true;
  }
  if (thread.codex.lastError) {
    thread.codex.lastError = '';
    changed = true;
  }
  if (thread.waitingReason === 'error') {
    thread.waitingReason = '';
    changed = true;
  }
  if (String(thread.lastSummary || '').startsWith('[Codex 异常退出]')) {
    thread.lastSummary = '';
    changed = true;
  }
  return changed;
}

export function isCodexThreadProcessRunning(
  thread,
  { isPidAliveFn = isPidAlive, skipEventsLoad = false } = {},
) {
  if (!thread || thread.archived) return false;
  const mem = activeCodexChildren.get(thread.threadId);
  if (mem && !mem.exited) {
    return true;
  }
  const pid = Number(thread.codex?.pid);
  const turnSeq = Number(thread.codex?.turnSeq) || 1;
  if (mem && Number(mem.turnSeq) === turnSeq && mem.exited) {
    return false;
  }
  if (thread.codex?.exitedAt && Number(thread.codex?.exitedTurnSeq || turnSeq) === turnSeq) {
    return false;
  }
  if (!skipEventsLoad) {
    const { events } = loadCodexEvents(thread);
    if (hasCurrentTurnEndedInEvents(events, turnSeq)) {
      return false;
    }
  }
  if (Number.isInteger(pid) && pid > 0) {
    return Boolean(isPidAliveFn(pid));
  }
  return false;
}

function resolveEffectiveCodexSandbox({ threadType = 'worktree', createWorktree = true, explicitSandbox = '', settingsCodex = {} } = {}) {
  if (threadType === 'readonly' || threadType === 'review' || !createWorktree) {
    if (explicitSandbox) {
      const val = validateCodexSandboxMode(explicitSandbox, 'read-only');
      // Enforce read-only safety invariant for readonly/review threads unless explicitly read-only
      return val === 'read-only' ? 'read-only' : 'read-only';
    }
    return 'read-only';
  }
  const cand = String(explicitSandbox || settingsCodex?.worktreeSandboxMode || 'workspace-write').trim();
  return validateCodexSandboxMode(cand, 'workspace-write');
}

export function createCodexEngineAdapter(deps = {}) {
  const resolveExeFn = deps.resolveCodexExecutable || resolveCodexExecutable;
  const spawnTurnFn = deps.spawnCodexTurn || spawnCodexTurn;
  const killTreeFn = deps.killCodexProcessTree || killCodexProcessTree;
  const isPidAliveFn = deps.isPidAlive || isPidAlive;
  const execFileFn = deps.execFileFn || deps.execFile || undefined;
  const writeFileFn = typeof deps.writeFile === 'function' ? deps.writeFile : writeFileSync;
  const appendHostEventFn =
    typeof deps.appendCodexHostEvent === 'function' ? deps.appendCodexHostEvent : appendCodexHostEvent;

  return {
    name: 'codex',

    getCapabilities() {
      return {
        openInMain: false,
        inlinePreview: true,
        followUp: true,
        cancel: true,
      };
    },

    async dispatch({
      threadId,
      threadType = 'worktree',
      createWorktree = true,
      workDir = '',
      isGitRepo = true,
      fullPrompt = '',
      model = '',
      reasoningEffort = '',
      sandboxMode = '',
      settingsCodex = {},
      turnSeq: requestedTurnSeq = 1,
      onTurnExit = null,
      env = process.env,
    }) {
      const configuredPath = String(settingsCodex?.binaryPath || '').trim();
      const exeInfo = resolveExeFn({ configuredPath, env });
      if (!exeInfo.found || !exeInfo.spawnTarget) {
        const hint =
          exeInfo.unresolvableShims?.length > 0
            ? `Found Codex shim (${exeInfo.unresolvableShims[0]}), but could not resolve a safe native binary or Node entry script without shell execution.`
            : 'Codex CLI was not found on PATH or standard install locations. Install via Settings -> Codex CLI or configure the binary path.';
        throw new Error(hint);
      }

      const codexHome = getCodexHome(env);
      const configSummary = readCodexConfigSummary({ codexHome });
      const catalog = await resolveCodexModelsCatalog({
        codexHome,
        configSummary,
        spawnTarget: exeInfo.spawnTarget,
        binaryPath: exeInfo.binaryPath || exeInfo.spawnTarget?.sourcePath || exeInfo.spawnTarget?.command || '',
        env,
        ...(execFileFn ? { execFileFn } : {}),
      });

      const modeKey =
        threadType === 'review'
          ? 'review'
          : threadType === 'readonly' || !createWorktree
            ? 'readonly'
            : 'worktree';
      const parsedCaller = parseCodexModelAndEffort(model, reasoningEffort);
      const rawModeModel = settingsCodex?.modeModels?.[modeKey] || {};
      const parsedModeDefault = parseCodexModelAndEffort(
        rawModeModel?.model || '',
        rawModeModel?.reasoningEffort || '',
      );
      const parsedLegacyDefault = parseCodexModelAndEffort(
        settingsCodex?.defaultModel || '',
        settingsCodex?.defaultReasoningEffort || '',
      );
      const configFloorModel = configSummary.model ? validateCodexModelSlug(configSummary.model) : '';
      const projLayerModel = parseCodexModelAndEffort(
        settingsCodex?.project?.modeModels?.[modeKey]?.model ||
          settingsCodex?.project?.defaultModel ||
          '',
        '',
      ).model;
      const globalLayerModel = parseCodexModelAndEffort(
        settingsCodex?.global?.modeModels?.[modeKey]?.model ||
          settingsCodex?.global?.defaultModel ||
          '',
        '',
      ).model;
      const hasExplicitProjectGlobalLayers = Boolean(settingsCodex?.project || settingsCodex?.global);
      const settingsCodexModel = parsedModeDefault.model || parsedLegacyDefault.model || '';
      const settingsCodexModelSource = settingsCodexModel
        ? hasExplicitProjectGlobalLayers
          ? projLayerModel
            ? 'settings_project'
            : globalLayerModel
              ? 'settings_global'
              : 'settings_global'
          : settingsCodex?.hasModeOverride
            ? 'settings_project'
            : 'settings_global'
        : configFloorModel
          ? 'codex_config'
          : 'default_fallback';
      const settingsBaselineModel = settingsCodexModel || configFloorModel || '';
      const effectiveModel =
        parsedCaller.model ||
        settingsCodexModel ||
        configFloorModel;
      const modelSource = parsedCaller.model ? 'caller_override' : settingsCodexModelSource;
      const matchedModelEntry = effectiveModel
        ? catalog.models.find((m) => m.slug === effectiveModel) || null
        : null;
      const inheritedConfigEffort = CODEX_EFFORT_SET.has(configSummary.model_reasoning_effort)
        ? configSummary.model_reasoning_effort
        : '';
      const baseSettingsEffort =
        (parsedModeDefault.model
          ? parsedModeDefault.reasoningEffort
          : parsedModeDefault.reasoningEffort || parsedLegacyDefault.reasoningEffort) ||
        inheritedConfigEffort;
      const baselineModelEntry = settingsBaselineModel
        ? catalog.models.find((m) => m.slug === settingsBaselineModel) || null
        : null;
      const settingsBaselineEffort =
        baseSettingsEffort || baselineModelEntry?.defaultReasoningLevel || '';
      const modeOrLegacyEffort = parsedCaller.model ? '' : baseSettingsEffort;
      const effectiveEffort =
        parsedCaller.reasoningEffort ||
        modeOrLegacyEffort ||
        inheritedConfigEffort ||
        matchedModelEntry?.defaultReasoningLevel ||
        '';
      const effectiveSandbox = resolveEffectiveCodexSandbox({
        threadType,
        createWorktree,
        explicitSandbox: sandboxMode,
        settingsCodex,
      });

      const turnSeq = Math.max(1, Number(requestedTurnSeq) || 1);
      const { runDir, eventsFile, stderrFile, lastMsgFile } = getCodexTurnFiles(threadId, turnSeq);
      const nowIso = new Date().toISOString();

      appendCodexHostEvent(eventsFile, {
        type: 'pt.turn_input',
        turn: turnSeq,
        text: String(fullPrompt || ''),
        isBrief: true,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        sandboxMode: effectiveSandbox,
        createdAt: nowIso,
      });

      const hasGitInWorkDir = Boolean(isGitRepo && workDir && existsSync(join(workDir, '.git')));
      const args = buildCodexExecArgs({
        lastMsgFile,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        sandboxMode: effectiveSandbox,
        skipGitRepoCheck: !hasGitInWorkDir,
      });

      const memTracker = {
        pid: 0,
        turnSeq,
        exited: false,
        exitCode: null,
        exitSignal: '',
      };

      let spawned = null;
      spawned = spawnTurnFn({
        spawnTarget: exeInfo.spawnTarget,
        args,
        cwd: workDir || process.cwd(),
        promptText: fullPrompt,
        eventsFilePath: eventsFile,
        stderrFilePath: stderrFile,
        env,
        onExit: ({ code, signal }) => {
          memTracker.exited = true;
          memTracker.exitCode = code;
          memTracker.exitSignal = signal || '';
          if (activeCodexChildren.get(threadId) === memTracker) {
            activeCodexChildren.delete(threadId);
          }
          const endedAt = new Date().toISOString();
          const curEvents = loadCodexEvents(threadId, { overrideEventsPath: eventsFile }).events;
          if (!hasTurnExitRecorded(curEvents, turnSeq)) {
            appendCodexHostEvent(eventsFile, {
              type: 'pt.turn_exit',
              turn: turnSeq,
              exitCode: code,
              signal: signal || '',
              endedAt,
            });
          }
          if (typeof onTurnExit === 'function') {
            Promise.resolve(
              onTurnExit({
                threadId,
                turnSeq,
                pid: spawned?.pid || memTracker.pid || 0,
                code,
                signal: signal || '',
                endedAt,
              }),
            ).catch(() => {});
          }
        },
      });

      memTracker.pid = spawned.pid;
      activeCodexChildren.set(threadId, memTracker);

      const displayModelSlug = effectiveModel || configSummary.model || '';
      const displayLabel = formatCodexModelDisplay(displayModelSlug, effectiveEffort, catalog.models);

      return {
        engine: 'codex',
        modelSource,
        _modelSourceMeta: {
          callerModel: parsedCaller.model,
          callerEffort: parsedCaller.reasoningEffort,
          baselineModel: settingsBaselineModel,
          baselineSource: settingsCodexModelSource,
          baselineEffort: settingsBaselineEffort,
          catalogModels: catalog.models,
        },
        conversationId: `codex:${threadId}`,
        runState: 'RUN_STATE_RUNNING',
        model: displayModelSlug || 'codex',
        modelDisplayName: displayLabel,
        resolvedModel: displayModelSlug,
        modelEnum: '',
        codex: {
          sessionId: '',
          pid: spawned.pid,
          pidStartedAt: spawned.pidStartedAt,
          spawnCommand: spawned.spawnCommand,
          runDir,
          eventsFile,
          turnSeq,
          binaryPath: exeInfo.binaryPath,
          model: displayModelSlug,
          reasoningEffort: effectiveEffort,
          sandboxMode: effectiveSandbox,
          exitedTurnSeq: 0,
          exitedAt: '',
          exitCode: null,
          exitSignal: '',
          lastError: '',
          abnormalExit: false,
          abnormalAlerted: false,
        },
      };
    },

    syncStatus(thread, { env = process.env } = {}) {
      if (!thread) return { dirty: false };
      let dirty = false;
      const catalog = readCodexModelsCatalog({
        codexHome: getCodexHome(env),
        env,
        binaryPath: thread.codex?.binaryPath || '',
      });
      const compactLimit = resolveCodexCompactLimit(thread.codex?.model || thread.resolvedModel, catalog.models);
      const eventsPath = getCodexEventsPath(thread);
      const { events } = loadCodexEvents(thread, { overrideEventsPath: eventsPath });
      const turnSeq = Number(thread.codex?.turnSeq) || 1;

      const mem = activeCodexChildren.get(thread.threadId);
      const memExited = Boolean(mem && mem.turnSeq === turnSeq && mem.exited);
      const stillRunning = isCodexThreadProcessRunning(thread, { isPidAliveFn });

      const act = peekCodexLiveActivity(thread, {
        overrideEventsPath: eventsPath,
        runState: stillRunning && !thread.canceledAt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
        compactLimit,
      });

      if (!thread.codex || typeof thread.codex !== 'object') {
        thread.codex = { runDir: getCodexRunDir(thread), eventsFile: eventsPath, turnSeq };
        dirty = true;
      }

      if (act.codexSessionId && thread.codex.sessionId !== act.codexSessionId) {
        thread.codex.sessionId = act.codexSessionId;
        dirty = true;
      }

      if (stillRunning && !thread.canceledAt) {
        if (thread.runState !== 'RUN_STATE_RUNNING') {
          thread.runState = 'RUN_STATE_RUNNING';
          dirty = true;
        }
      } else {
        const turnEndedInEvents = hasCurrentTurnEndedInEvents(events, turnSeq);
        const effectiveExitCode = memExited
          ? mem.exitCode
          : thread.codex.exitCode !== null && thread.codex.exitCode !== undefined
            ? thread.codex.exitCode
            : act.turnExitCode;
        const effectiveExitSignal = memExited
          ? mem.exitSignal || ''
          : thread.codex.exitSignal || act.turnExitSignal || '';
        const hasCleanExitCode =
          effectiveExitCode !== null &&
          effectiveExitCode !== undefined &&
          Number(effectiveExitCode) === 0 &&
          !effectiveExitSignal;
        const hasFailedExit = Boolean(
          (effectiveExitCode !== null &&
            effectiveExitCode !== undefined &&
            Number(effectiveExitCode) !== 0) ||
            Boolean(effectiveExitSignal),
        );
        const completedOk =
          !hasFailedExit &&
          !act.hasTurnError &&
          Boolean(act.turnCompletedInCurrentTurn || hasCleanExitCode);
        if (thread.runState === 'RUN_STATE_RUNNING' && !thread.canceledAt) {
          const fallbackNowIso = new Date().toISOString();
          const exitedAt = completedOk
            ? act.turnCompletedAtInCurrentTurn || fallbackNowIso
            : fallbackNowIso;
          if (!turnEndedInEvents && eventsPath && existsSync(dirname(eventsPath))) {
            // Process exited without writing turn.completed / turn.failed / pt.turn_exit -> record synthetic exit
            if (!hasTurnExitRecorded(events, turnSeq)) {
              appendCodexHostEvent(eventsPath, {
                type: 'pt.turn_exit',
                turn: turnSeq,
                exitCode: memExited ? mem.exitCode : null,
                signal: memExited ? mem.exitSignal || '' : '',
                abnormal: !memExited || mem.exitCode !== 0 || Boolean(mem.exitSignal),
                endedAt: exitedAt,
              });
            }
          }
          thread.runState = 'RUN_STATE_IDLE';
          thread.codex.exitedAt = thread.codex.exitedAt || exitedAt;
          thread.codex.exitedTurnSeq = turnSeq;
          if (memExited) {
            thread.codex.exitCode = mem.exitCode;
            thread.codex.exitSignal = mem.exitSignal || '';
          } else if (
            (thread.codex.exitCode === null || thread.codex.exitCode === undefined) &&
            act.turnExitCode !== null &&
            act.turnExitCode !== undefined
          ) {
            thread.codex.exitCode = act.turnExitCode;
            thread.codex.exitSignal = act.turnExitSignal || '';
          }
          if (completedOk) {
            thread.lastCompletedAt = act.turnCompletedAtInCurrentTurn || exitedAt;
            clearCodexErrorFields(thread);
          } else {
            thread.codex.abnormalExit = true;
            const stderrTail = readCodexTurnStderrTail(thread, turnSeq, {
              overrideEventsPath: eventsPath,
            });
            const baseErrMsg =
              act.lastError ||
              thread.codex.lastError ||
              (memExited && mem.exitCode !== 0
                ? `Codex CLI exited with code ${mem.exitCode}`
                : 'Codex CLI process exited unexpectedly without completing the turn.');
            const compactTail =
              stderrTail.length > 480 ? `...${stderrTail.slice(-480)}` : stderrTail;
            thread.codex.lastError =
              compactTail && !baseErrMsg.includes(compactTail.slice(-48))
                ? `${baseErrMsg}: ${compactTail}`.slice(0, 600)
                : baseErrMsg;
          }
          dirty = true;
        } else if (
          !thread.canceledAt &&
          act.turnCompletedInCurrentTurn &&
          !act.hasTurnError &&
          hasCleanExitCode
        ) {
          if (clearCodexErrorFields(thread)) {
            dirty = true;
          }
          if (
            (thread.codex.exitCode === null || thread.codex.exitCode === undefined) &&
            act.turnExitCode === 0
          ) {
            thread.codex.exitCode = 0;
            if (!thread.codex.exitSignal && act.turnExitSignal) {
              thread.codex.exitSignal = act.turnExitSignal;
            }
            dirty = true;
          }
          if (!thread.codex.exitedAt && act.turnCompletedAtInCurrentTurn) {
            thread.codex.exitedAt = act.turnCompletedAtInCurrentTurn;
            dirty = true;
          }
          const completedAtIso = act.turnCompletedAtInCurrentTurn || act.lastCompletedAt;
          if (
            completedAtIso &&
            (!thread.lastCompletedAt || completedAtIso > thread.lastCompletedAt)
          ) {
            thread.lastCompletedAt = completedAtIso;
            dirty = true;
          }
        } else if (
          act.turnCompletedAtInCurrentTurn &&
          !act.hasTurnError &&
          !hasFailedExit &&
          (!thread.lastCompletedAt || act.turnCompletedAtInCurrentTurn > thread.lastCompletedAt)
        ) {
          thread.lastCompletedAt = act.turnCompletedAtInCurrentTurn;
          dirty = true;
        }
      }

      if (act.hasTurnError && act.lastError && thread.codex.lastError !== act.lastError) {
        thread.codex.lastError = act.lastError;
        dirty = true;
      } else if (!stillRunning && !act.hasTurnError && !thread.codex.abnormalExit && thread.codex.lastError) {
        thread.codex.lastError = '';
        dirty = true;
      }

      const nextDisplay = formatCodexModelDisplay(
        thread.codex.model || thread.resolvedModel || '',
        thread.codex.reasoningEffort || '',
        catalog.models,
      );
      if (nextDisplay && thread.modelDisplayName !== nextDisplay) {
        thread.modelDisplayName = nextDisplay;
        dirty = true;
      }

      if (act.usage && JSON.stringify(act.usage) !== JSON.stringify(thread.usage || null)) {
        thread.usage = act.usage;
        dirty = true;
      }

      if (act.lastSummary && !stillRunning) {
        if (
          (!thread.lastSummary || thread.lastSyncedStepIndex !== act.lastStepIndex) &&
          thread.lastSummary !== act.lastSummary
        ) {
          thread.lastSummary = act.lastSummary;
          dirty = true;
        }
      } else if (thread.codex?.abnormalExit && thread.codex?.lastError && !thread.lastSummary) {
        thread.lastSummary = `[Codex 异常退出] ${thread.codex.lastError}`.slice(0, 320);
        dirty = true;
      }

      const st = statCodexEvents(thread, eventsPath);
      if (st.mtimeMs > 0) {
        const mtimeIso = new Date(st.mtimeMs).toISOString();
        if (!thread.updatedAt || mtimeIso > thread.updatedAt) {
          thread.updatedAt = mtimeIso;
          dirty = true;
        }
      }

      return {
        dirty,
        liveAct: act,
        isRunning: stillRunning && !thread.canceledAt,
      };
    },

    getMessages(thread, { pendingUserMessages = [] } = {}) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread.codex?.model || thread.resolvedModel || '',
        catalog.models,
      );
      const eventsPath = getCodexEventsPath(thread);
      const parsed = parseCodexThreadTimeline(thread, pendingUserMessages, {
        overrideEventsPath: eventsPath,
        runState: thread.runState,
        compactLimit,
      });
      return {
        stamp: parsed.stamp,
        stepCount: parsed.stepCount,
        activeActivity: parsed.activeActivity,
        items: parsed.items,
        reduced: parsed.reduced,
      };
    },

    async sendMessage({
      thread,
      deliveredText,
      userDisplayText,
      quotes = [],
      segments = [],
      deliverySegments = null,
      attachments = [],
      model = '',
      reasoningEffort = '',
      workDir = '',
      settingsCodex = {},
      onTurnExit = null,
      env = process.env,
    }) {
      // G4: fail-closed BEFORE process checks/spawn if isolated Worktree directory is gone
      const worktreeCheck = assertCodexWorktreeAvailableForFollowUp(thread, workDir);

      if (isCodexThreadProcessRunning(thread, { isPidAliveFn })) {
        throw new Error('Codex CLI thread is currently running. Stop it or wait for the current turn to finish before sending a follow-up.');
      }

      const eventsPath = getCodexEventsPath(thread);
      let sessionId = String(thread.codex?.sessionId || '').trim();
      if (!sessionId) {
        const act = peekCodexLiveActivity(thread, { overrideEventsPath: eventsPath });
        sessionId = String(act.codexSessionId || '').trim();
      }
      const canResumeSession = Boolean(sessionId);
      if (canResumeSession) {
        validateCodexSessionId(sessionId);
      }

      const configuredPath = String(settingsCodex?.binaryPath || thread.codex?.binaryPath || '').trim();
      const exeInfo = resolveExeFn({ configuredPath, env });
      if (!exeInfo.found || !exeInfo.spawnTarget) {
        throw new Error('Codex CLI executable could not be found to resume this thread.');
      }

      const codexHome = getCodexHome(env);
      const configSummary = readCodexConfigSummary({ codexHome });
      const catalog = await resolveCodexModelsCatalog({
        codexHome,
        configSummary,
        spawnTarget: exeInfo.spawnTarget,
        binaryPath: exeInfo.binaryPath || exeInfo.spawnTarget?.sourcePath || exeInfo.spawnTarget?.command || '',
        env,
        ...(execFileFn ? { execFileFn } : {}),
      });
      const parsedSwitch = parseCodexModelAndEffort(model, reasoningEffort);
      const nextModel = parsedSwitch.model || String(thread.codex?.model || '').trim();
      const matchedModelEntry = nextModel
        ? catalog.models.find((m) => m.slug === nextModel) || null
        : null;
      const nextEffort =
        parsedSwitch.reasoningEffort ||
        (parsedSwitch.model ? matchedModelEntry?.defaultReasoningLevel || '' : '') ||
        String(thread.codex?.reasoningEffort || '').trim();

      const resolvedType = thread.threadType || (thread.worktreePath ? 'worktree' : 'readonly');
      const nextSandbox =
        resolvedType === 'readonly' || resolvedType === 'review' || !thread.worktreePath
          ? 'read-only'
          : validateCodexSandboxMode(thread.codex?.sandboxMode || 'workspace-write', 'workspace-write');

      const nextTurnSeq = Math.max(1, Number(thread.codex?.turnSeq) || 1) + 1;
      const { runDir, eventsFile, stderrFile, lastMsgFile } = getCodexTurnFiles(thread, nextTurnSeq);
      const cwd = worktreeCheck.isWorktreeThread
        ? worktreeCheck.workDir
        : (worktreeCheck.workDir || thread.worktreePath || thread.repoRoot || thread.workspacePath || process.cwd());
      const hasGitInWorkDir = Boolean(cwd && existsSync(join(cwd, '.git')));

      if (!canResumeSession && !thread.worktreePath && worktreeCheck.isWorktreeThread) {
        throw new Error('Missing isolated worktree path for fresh Codex restart.');
      }

      const staged = stageCodexAttachmentsForTurn(thread, nextTurnSeq, attachments, {
        baseRunDir: runDir,
        writeFileFn,
      });
      let persistedAttachmentsMeta = [];
      let spawned;
      const memTracker = {
        pid: 0,
        turnSeq: nextTurnSeq,
        exited: false,
        exitCode: null,
        exitSignal: '',
      };
      try {
        const normalizedSegments = normalizeMessageSegments(segments);
        const hasExplicitSegments = Array.isArray(segments) && segments.length > 0 && normalizedSegments.length > 0;
        const hasSegmentQuotes = normalizedSegments.some((s) => s.type === 'quote');
        const normalizedQuotes = hasExplicitSegments
          ? normalizeMessageQuotes(normalizedSegments.filter((s) => s.type === 'quote'))
          : normalizeMessageQuotes(quotes);
        const rawDelivered = String(deliveredText ?? '');
        const wsBlock =
          staged.workspaceFiles.length > 0 && !rawDelivered.includes('[Attached Workspace File:')
            ? formatWorkspaceFileAttachmentsBlock(staged.workspaceFiles)
            : '';
        const effectiveDelivered = wsBlock
          ? rawDelivered.trim()
            ? `${wsBlock}\n\n${rawDelivered}`
            : wsBlock
          : rawDelivered;
        const derivedSegText = hasExplicitSegments
          ? normalizedSegments
              .filter((s) => s.type === 'text')
              .map((s) => s.text)
              .join('\n')
              .trim()
          : '';
        const eventUserText =
          userDisplayText !== undefined
            ? String(userDisplayText ?? '')
            : hasExplicitSegments
              ? derivedSegText
              : rawDelivered;
        const hasAnyQuotes = normalizedQuotes.length > 0 || hasSegmentQuotes;
        const persistedSegments = hasAnyQuotes
          ? hasExplicitSegments
            ? normalizedSegments
            : [
                ...normalizedQuotes.map((q) => ({ type: 'quote', label: q.label, text: q.text })),
                ...(eventUserText.trim() ? [{ type: 'text', text: eventUserText.trim() }] : []),
              ]
          : [];

        let promptForCodex = '';
        if (hasExplicitSegments && hasSegmentQuotes) {
          const baseCodexSegs =
            Array.isArray(deliverySegments) && deliverySegments.length > 0
              ? normalizeMessageSegments(deliverySegments)
              : normalizedSegments;
          const hasWsInSegs = baseCodexSegs.some(
            (s) => s.type === 'text' && s.text.includes('[Attached Workspace File:'),
          );
          const codexSegs =
            wsBlock && !hasWsInSegs
              ? normalizeMessageSegments([{ type: 'text', text: wsBlock }, ...baseCodexSegs])
              : baseCodexSegs;
          promptForCodex = formatSegmentsAsMarkdown(codexSegs);
        } else {
          promptForCodex =
            normalizedQuotes.length > 0
              ? formatQuotesAsMarkdown(normalizedQuotes, effectiveDelivered)
              : effectiveDelivered;
        }
        if (!promptForCodex.trim() && staged.stagedPaths.length > 0) {
          promptForCodex = 'Please inspect the attached image(s).';
        }
        if (!canResumeSession) {
          // G3: Turn 1 exited/canceled before emitting thread.started -> degrade to fresh `codex exec`
          const priorEvents = loadCodexEvents(thread, { overrideEventsPath: eventsFile }).events;
          const firstInputEv = priorEvents.find(
            (ev) =>
              ev?.type === 'pt.turn_input' &&
              (ev?.text ||
                (Array.isArray(ev?.quotes) && ev.quotes.length > 0) ||
                (Array.isArray(ev?.segments) && ev.segments.some((s) => s?.type === 'quote')) ||
                (Array.isArray(ev?.attachments) && ev.attachments.length > 0)),
          );
          const firstTaskText = firstInputEv
            ? Array.isArray(firstInputEv.segments) &&
              firstInputEv.segments.some((s) => s?.type === 'quote')
              ? formatSegmentsAsMarkdown(firstInputEv.segments).trim()
              : formatQuotesAsMarkdown(firstInputEv.quotes, firstInputEv.text || '').trim()
            : '';
          if (firstTaskText && firstTaskText !== promptForCodex.trim()) {
            const MAX_RETRY_CTX_CHARS = 24000;
            let preservedTask = firstTaskText;
            if (preservedTask.length > MAX_RETRY_CTX_CHARS) {
              const headLen = 8000;
              const tailLen = 15800;
              const omitted = preservedTask.length - headLen - tailLen;
              preservedTask = `${preservedTask.slice(0, headLen).trimEnd()}\n... [omitted ${omitted} chars] ...\n${preservedTask.slice(preservedTask.length - tailLen).trimStart()}`;
            }
            promptForCodex = `${preservedTask}\n\n[Follow-up instruction]\n${promptForCodex}`;
          }
        }

        const args = canResumeSession
          ? buildCodexResumeArgs({
              sessionId,
              lastMsgFile,
              model: nextModel,
              reasoningEffort: nextEffort,
              sandboxMode: nextSandbox,
              skipGitRepoCheck: !hasGitInWorkDir,
              images: staged.stagedPaths,
            })
          : buildCodexExecArgs({
              lastMsgFile,
              model: nextModel,
              reasoningEffort: nextEffort,
              sandboxMode: nextSandbox,
              skipGitRepoCheck: !hasGitInWorkDir,
              images: staged.stagedPaths,
            });

        persistedAttachmentsMeta = normalizeThreadAttachmentMetadata(staged.attachmentsMeta);
        const nowIso = new Date().toISOString();
        appendHostEventFn(eventsFile, {
          type: 'pt.turn_input',
          turn: nextTurnSeq,
          text: eventUserText,
          ...(normalizedQuotes.length > 0 ? { quotes: normalizedQuotes } : {}),
          ...(persistedSegments.length > 0 ? { segments: persistedSegments } : {}),
          ...(persistedAttachmentsMeta.length > 0 ? { attachments: persistedAttachmentsMeta } : {}),
          isBrief: false,
          model: nextModel,
          reasoningEffort: nextEffort,
          sandboxMode: nextSandbox,
          createdAt: nowIso,
        });

        spawned = spawnTurnFn({
          spawnTarget: exeInfo.spawnTarget,
          args,
          cwd,
          promptText: promptForCodex,
          eventsFilePath: eventsFile,
          stderrFilePath: stderrFile,
          env,
          onExit: ({ code, signal }) => {
            memTracker.exited = true;
            memTracker.exitCode = code;
            memTracker.exitSignal = signal || '';
            if (activeCodexChildren.get(thread.threadId) === memTracker) {
              activeCodexChildren.delete(thread.threadId);
            }
            const endedAt = new Date().toISOString();
            const curEvents = loadCodexEvents(thread, { overrideEventsPath: eventsFile }).events;
            if (!hasTurnExitRecorded(curEvents, nextTurnSeq)) {
              appendHostEventFn(eventsFile, {
                type: 'pt.turn_exit',
                turn: nextTurnSeq,
                exitCode: code,
                signal: signal || '',
                endedAt,
              });
            }
            if (typeof onTurnExit === 'function') {
              Promise.resolve(
                onTurnExit({
                  threadId: thread.threadId,
                  turnSeq: nextTurnSeq,
                  pid: spawned?.pid || memTracker.pid || 0,
                  code,
                  signal: signal || '',
                  endedAt,
                }),
              ).catch(() => {});
            }
          },
        });
      } catch (sendStageErr) {
        cleanupStagedCodexFiles(staged.stagedFilesCreated);
        throw sendStageErr;
      }

      memTracker.pid = spawned.pid;
      activeCodexChildren.set(thread.threadId, memTracker);

      const displayLabel = formatCodexModelDisplay(nextModel, nextEffort, catalog.models);

      return {
        sessionId,
        pid: spawned.pid,
        pidStartedAt: spawned.pidStartedAt,
        spawnCommand: spawned.spawnCommand,
        turnSeq: nextTurnSeq,
        binaryPath: exeInfo.binaryPath,
        model: nextModel,
        modelDisplayName: displayLabel,
        resolvedModel: nextModel,
        reasoningEffort: nextEffort,
        sandboxMode: nextSandbox,
        ...(persistedAttachmentsMeta.length > 0 ? { attachments: persistedAttachmentsMeta } : {}),
      };
    },

    async cancel(thread, { killTreeFn: customKillFn = null } = {}) {
      if (!thread) return { canceled: false, alreadyIdle: true, suppressedStepIndex: -1 };
      const pid = Number(thread.codex?.pid);
      const mem = activeCodexChildren.get(thread.threadId);
      const isTrackedLive = Boolean(mem && mem.pid === pid && !mem.exited);
      const runningNow = isCodexThreadProcessRunning(thread, { isPidAliveFn });

      let killRes = { killed: false, alreadyExited: true };
      if (Number.isInteger(pid) && pid > 0 && (runningNow || isTrackedLive)) {
        const killer = customKillFn || killTreeFn;
        killRes = await killer(pid, {
          spawnCommand: thread.codex?.spawnCommand || '',
          binaryPath: thread.codex?.binaryPath || '',
          isTrackedLive,
        });
      }

      if (mem && (!pid || mem.pid === pid)) {
        mem.exited = true;
        mem.exitSignal = 'SIGTERM';
        if (activeCodexChildren.get(thread.threadId) === mem) {
          activeCodexChildren.delete(thread.threadId);
        }
      }

      const eventsPath = getCodexEventsPath(thread);
      const comp = extractCodexThreadCompletion(thread, { overrideEventsPath: eventsPath });
      const suppressedStepIndex = Math.max(
        Number.isInteger(comp.stepIndex) ? comp.stepIndex : -1,
        Number.isInteger(comp.latestUserStepIndex) ? comp.latestUserStepIndex : -1,
        Number.isInteger(comp.maxStepIndex) ? comp.maxStepIndex : -1,
      );

      return {
        canceled: Boolean(killRes.killed),
        alreadyIdle: !killRes.killed,
        suppressedStepIndex,
      };
    },

    extractCompletion(thread) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread?.codex?.model || thread?.resolvedModel || '',
        catalog.models,
      );
      return extractCodexThreadCompletion(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        compactLimit,
      });
    },

    peekActivity(thread, opts = {}) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread?.codex?.model || thread?.resolvedModel || '',
        catalog.models,
      );
      return peekCodexLiveActivity(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        runState: opts.runState || thread?.runState || '',
        compactLimit,
      });
    },

    extractUsage(thread) {
      const catalog = readCodexModelsCatalog({ binaryPath: thread?.codex?.binaryPath || '' });
      const compactLimit = resolveCodexCompactLimit(
        thread?.codex?.model || thread?.resolvedModel || '',
        catalog.models,
      );
      return extractCodexUsage(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        compactLimit,
      });
    },

    extractDuration(thread, opts = {}) {
      const fallbackCompletedAt =
        opts.fallbackCompletedAt ||
        thread?.lastCompletedAt ||
        thread?.codex?.exitedAt ||
        thread?.updatedAt ||
        '';
      return extractCodexDuration(thread, {
        overrideEventsPath: getCodexEventsPath(thread),
        fallbackCreatedAt: opts.fallbackCreatedAt ?? thread?.createdAt ?? '',
        fallbackCompletedAt,
        isRunning: Boolean(opts.isRunning),
        nowMs: opts.nowMs ?? Date.now(),
        pendingTurnStartedAt: opts.pendingTurnStartedAt ?? '',
      });
    },

    async archiveCleanup(thread) {
      if (!thread) return { ok: true, killed: false };
      const pid = Number(thread.codex?.pid);
      const mem = activeCodexChildren.get(thread.threadId);
      const isTrackedLive = Boolean(mem && mem.pid === pid && !mem.exited);
      if (Number.isInteger(pid) && pid > 0 && (isTrackedLive || isCodexThreadProcessRunning(thread, { isPidAliveFn }))) {
        const res = await killTreeFn(pid, {
          spawnCommand: thread.codex?.spawnCommand || '',
          binaryPath: thread.codex?.binaryPath || '',
          isTrackedLive,
        });
        if (mem) {
          mem.exited = true;
          activeCodexChildren.delete(thread.threadId);
        }
        return { ok: true, killed: Boolean(res.killed) };
      }
      return { ok: true, killed: false };
    },
  };
}

export {
  probeCodexEnvironment,
  installCodexCli,
  resetCodexProbeCache,
  CODEX_INSTALL_COMMAND,
  CODEX_LOGIN_COMMAND,
} from './codex-client.mjs';
