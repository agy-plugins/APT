import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  formatQuotesAsMarkdown,
  formatSegmentsAsMarkdown,
  formatWorkspaceFileAttachmentsBlock,
  getStateDir,
  normalizeMessageQuotes,
  normalizeMessageSegments,
  normalizeThreadAttachmentMetadata,
  THREAD_ATTACHMENT_CLAUDE_IMAGE_MIMES,
  THREAD_ATTACHMENT_IMAGE_MIME_EXT,
  validateThreadAttachments,
} from '../ls-client.mjs';
import {
  buildClaudeExecArgs,
  buildClaudeResumeArgs,
  CLAUDE_BUILTIN_MODELS,
  CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  CLAUDE_DOCS_URL,
  CLAUDE_EFFORT_SET,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  CLAUDE_WORKTREE_PERMISSION_MODES,
  formatClaudeModelDisplay,
  getClaudeConfigDir,
  killClaudeProcessTree,
  parseClaudeModelAndEffort,
  probeClaudeEnvironment,
  readClaudeSettingsSummary,
  resetClaudeProbeCache,
  resolveClaudeCompactLimit,
  resolveClaudeExecutable,
  resolveClaudeModelsCatalog,
  spawnClaudeTurn,
  validateClaudeModelSlug,
  validateClaudePermissionMode,
  validateClaudeSessionId,
} from './claude-client.mjs';
import {
  appendClaudeHostEvent,
  extractClaudeDuration,
  extractClaudeThreadCompletion,
  extractClaudeUsage,
  getClaudeEventsPath,
  getClaudeRunDir,
  getClaudeTurnFiles,
  loadClaudeEvents,
  parseClaudeThreadTimeline,
  peekClaudeLiveActivity,
  readClaudeTurnStderrTail,
  statClaudeEvents,
} from './claude-events.mjs';
import { isPidAlive } from './codex-client.mjs';
import {
  assertCodexWorktreeAvailableForFollowUp,
  assertSafeCodexDirectory,
  cleanupStagedCodexFiles,
  isSubpathStrictlyOrEqual,
} from './codex-engine.mjs';

const activeClaudeChildren = new Map(); // threadId -> { pid, turnSeq, exited, exitCode, exitSignal }

export function getActiveClaudeProcessEntry(threadId) {
  return activeClaudeChildren.get(threadId) || null;
}

export function clearActiveClaudeProcessEntry(threadId) {
  activeClaudeChildren.delete(threadId);
}

/**
 * Validates that an isolated Worktree thread still has its dedicated real Git worktree directory
 * on disk before allowing follow-up execution (fail-closed against main checkout fallback).
 */
export function assertClaudeWorktreeAvailableForFollowUp(thread, fallbackWorkDir = '') {
  return assertCodexWorktreeAvailableForFollowUp(thread, fallbackWorkDir);
}

function stageClaudeAttachmentsForTurn(
  thread,
  turnSeq,
  rawAttachments = [],
  { baseRunDir = '', writeFileFn = writeFileSync } = {},
) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) {
    return {
      stagedPaths: [],
      stagedFilesCreated: [],
      imagesForStream: [],
      attachmentsMeta: [],
      workspaceFiles: [],
    };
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
      if (!THREAD_ATTACHMENT_CLAUDE_IMAGE_MIMES.has(mime)) {
        const err = new Error(`Attachment MIME type "${mime}" is not supported by Claude Code.`);
        err.code = 'attachment_mime_unsupported';
        err.statusCode = 400;
        throw err;
      }
      const buf = Buffer.isBuffer(att.buffer) ? att.buffer : Buffer.from(att.buffer);
      preBinary.push({
        kind: 'image',
        name: String(att.name || 'image'),
        mimeType: mime,
        ext: att.ext || THREAD_ATTACHMENT_IMAGE_MIME_EXT[mime] || 'png',
        buffer: buf,
        dataBase64: String(att.dataBase64 || '').trim() || buf.toString('base64'),
        byteSize: Number(att.byteSize) || buf.length,
        isImage: true,
      });
    } else {
      rawBinaryForValidate.push(att);
    }
  }

  let validatedExtraBinary = [];
  if (rawBinaryForValidate.length > 0) {
    validatedExtraBinary = validateThreadAttachments(rawBinaryForValidate, {
      engine: 'claude',
    }).binaryAttachments;
  }
  const allBinary = [...preBinary, ...validatedExtraBinary];
  const stagedPaths = [];
  const stagedFilesCreated = [];
  const imagesForStream = [];
  const attachmentsMeta = [];

  if (allBinary.length > 0) {
    const stateDir = getStateDir();
    const claudeRunsRoot = join(stateDir, 'claude-runs');
    const realRunsRoot = assertSafeCodexDirectory(claudeRunsRoot, '', { mode: 0o700 });
    const runDir = baseRunDir || getClaudeRunDir(thread);
    if (!runDir) {
      throw new Error('Unable to resolve Claude run directory for attachment staging.');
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
          throw new Error(`Unsafe staged Claude attachment path "${targetPath}".`);
        }
        const realTarget = realpathSync(targetPath);
        if (!isSubpathStrictlyOrEqual(realTarget, realAttDir)) {
          throw new Error('Staged Claude attachment path escapes attachments boundary.');
        }
        stagedPaths.push(realTarget);
        const dataBase64 =
          String(item.dataBase64 || '').trim() ||
          (item.buffer ? Buffer.from(item.buffer).toString('base64') : '');
        imagesForStream.push({
          mimeType: item.mimeType,
          dataBase64,
        });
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
    imagesForStream,
    attachmentsMeta,
    workspaceFiles,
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
    if (t === 'result') return true;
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

function clearClaudeErrorFields(thread) {
  let changed = false;
  if (thread.claude.abnormalExit) {
    thread.claude.abnormalExit = false;
    changed = true;
  }
  if (thread.claude.lastError) {
    thread.claude.lastError = '';
    changed = true;
  }
  if (thread.waitingReason === 'error') {
    thread.waitingReason = '';
    changed = true;
  }
  if (String(thread.lastSummary || '').startsWith('[Claude 异常退出]')) {
    thread.lastSummary = '';
    changed = true;
  }
  return changed;
}

export function isClaudeThreadProcessRunning(thread, { isPidAliveFn = isPidAlive } = {}) {
  if (!thread || thread.archived) return false;
  const mem = activeClaudeChildren.get(thread.threadId);
  if (mem && !mem.exited) {
    return true;
  }
  const pid = Number(thread.claude?.pid);
  const turnSeq = Number(thread.claude?.turnSeq) || 1;
  if (mem && Number(mem.turnSeq) === turnSeq && mem.exited) {
    return false;
  }
  if (thread.claude?.exitedAt && Number(thread.claude?.exitedTurnSeq || turnSeq) === turnSeq) {
    return false;
  }
  const { events } = loadClaudeEvents(thread);
  if (hasCurrentTurnEndedInEvents(events, turnSeq)) {
    return false;
  }
  if (Number.isInteger(pid) && pid > 0) {
    return Boolean(isPidAliveFn(pid));
  }
  return false;
}

function resolveEffectiveClaudePermission({
  threadType = 'worktree',
  createWorktree = true,
  isWorktree = undefined,
  explicitPermissionMode = '',
  settingsClaude = {},
} = {}) {
  const effectiveIsWorktree =
    Boolean(createWorktree) && (isWorktree !== undefined ? Boolean(isWorktree) : true);
  if (threadType === 'readonly' || threadType === 'review' || !effectiveIsWorktree) {
    return 'dontAsk';
  }
  const cand = String(
    explicitPermissionMode ||
      settingsClaude?.worktreePermissionMode ||
      CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE,
  ).trim();
  const validated = validateClaudePermissionMode(cand, CLAUDE_DEFAULT_WORKTREE_PERMISSION_MODE);
  if (!CLAUDE_WORKTREE_PERMISSION_MODES.has(validated)) {
    throw new Error(
      `Invalid Claude worktree permission mode "${validated}". Expected one of: ${[...CLAUDE_WORKTREE_PERMISSION_MODES].join(', ')}.`,
    );
  }
  return validated;
}

export function createClaudeEngineAdapter(deps = {}) {
  const resolveExeFn = deps.resolveClaudeExecutable || resolveClaudeExecutable;
  const spawnTurnFn = deps.spawnClaudeTurn || spawnClaudeTurn;
  const killTreeFn = deps.killClaudeProcessTree || killClaudeProcessTree;
  const isPidAliveFn = deps.isPidAlive || isPidAlive;
  const writeFileFn = typeof deps.writeFile === 'function' ? deps.writeFile : writeFileSync;
  const appendHostEventFn =
    typeof deps.appendClaudeHostEvent === 'function' ? deps.appendClaudeHostEvent : appendClaudeHostEvent;

  return {
    name: 'claude',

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
      isWorktree = undefined,
      workDir = '',
      fullPrompt = '',
      model = '',
      reasoningEffort = '',
      effort = '',
      permissionMode = '',
      ephemeral = false,
      settingsClaude = {},
      onTurnExit = null,
      env = process.env,
    }) {
      const configuredPath = String(settingsClaude?.binaryPath || '').trim();
      const exeInfo = resolveExeFn({ configuredPath, env });
      if (!exeInfo.found || !exeInfo.spawnTarget) {
        const hint =
          exeInfo.unresolvableShims?.length > 0
            ? `Found Claude Code shim (${exeInfo.unresolvableShims[0]}), but could not resolve a safe native binary or Node entry script without shell execution.`
            : 'Claude Code CLI was not found on PATH or standard install locations. Install Claude Code or configure the binary path in Settings.';
        throw new Error(hint);
      }

      const claudeConfigDir = getClaudeConfigDir(env);
      const configSummary = readClaudeSettingsSummary({ claudeConfigDir, env });
      const catalog = resolveClaudeModelsCatalog({ claudeConfigDir, env, configSummary });

      const modeKey =
        threadType === 'review'
          ? 'review'
          : threadType === 'readonly' || !createWorktree
            ? 'readonly'
            : 'worktree';
      const parsedCaller = parseClaudeModelAndEffort(model, effort || reasoningEffort);
      const rawModeModel = settingsClaude?.modeModels?.[modeKey] || {};
      const parsedModeDefault = parseClaudeModelAndEffort(
        rawModeModel?.model || '',
        rawModeModel?.effort || rawModeModel?.reasoningEffort || '',
      );
      const parsedLegacyDefault = parseClaudeModelAndEffort(
        settingsClaude?.defaultModel || '',
        settingsClaude?.defaultEffort || settingsClaude?.defaultReasoningEffort || '',
      );
      const configFloorModel = configSummary.model ? validateClaudeModelSlug(configSummary.model) : '';
      const projLayerModel = parseClaudeModelAndEffort(
        settingsClaude?.project?.modeModels?.[modeKey]?.model ||
          settingsClaude?.project?.defaultModel ||
          '',
        '',
      ).model;
      const globalLayerModel = parseClaudeModelAndEffort(
        settingsClaude?.global?.modeModels?.[modeKey]?.model ||
          settingsClaude?.global?.defaultModel ||
          '',
        '',
      ).model;
      const hasExplicitProjectGlobalLayers = Boolean(settingsClaude?.project || settingsClaude?.global);
      const settingsClaudeModel = parsedModeDefault.model || parsedLegacyDefault.model || '';
      const settingsClaudeModelSource = settingsClaudeModel
        ? hasExplicitProjectGlobalLayers
          ? projLayerModel
            ? 'settings_project'
            : globalLayerModel
              ? 'settings_global'
              : 'settings_global'
          : settingsClaude?.hasModeOverride
            ? 'settings_project'
            : 'settings_global'
        : configFloorModel
          ? 'claude_settings'
          : 'default_fallback';
      const settingsBaselineModel = settingsClaudeModel || configFloorModel || '';
      const effectiveModel = parsedCaller.model || settingsClaudeModel || configFloorModel;
      const modelSource = parsedCaller.model ? 'caller_override' : settingsClaudeModelSource;
      const matchedModelEntry = effectiveModel
        ? catalog.models.find((m) => m.slug === effectiveModel) || null
        : null;
      const hasRealWorkDir = Boolean(workDir && existsSync(workDir));
      const effectiveIsWorktree =
        threadType === 'worktree' &&
        Boolean(createWorktree) &&
        (isWorktree !== undefined ? Boolean(isWorktree) && hasRealWorkDir : hasRealWorkDir);

      const baseSettingsEffort = parsedModeDefault.model
        ? parsedModeDefault.effort
        : parsedModeDefault.effort || parsedLegacyDefault.effort;
      const settingsBaselineEffort = baseSettingsEffort || '';
      const modeOrLegacyEffort = parsedCaller.model ? '' : baseSettingsEffort;
      // Only emit --effort when explicitly requested or configured in APT Settings (old Claude CLI versions reject --effort).
      const effectiveEffort = parsedCaller.effort || modeOrLegacyEffort || '';
      const effectivePermission = resolveEffectiveClaudePermission({
        threadType,
        createWorktree: effectiveIsWorktree,
        isWorktree: effectiveIsWorktree,
        explicitPermissionMode: permissionMode,
        settingsClaude,
      });

      const turnSeq = 1;
      const { runDir, eventsFile, stderrFile } = getClaudeTurnFiles(threadId, turnSeq);
      const nowIso = new Date().toISOString();

      appendHostEventFn(eventsFile, {
        type: 'pt.turn_input',
        turn: turnSeq,
        text: String(fullPrompt || ''),
        isBrief: true,
        model: effectiveModel,
        effort: effectiveEffort,
        permissionMode: effectivePermission,
        isWorktree: effectiveIsWorktree,
        ...(ephemeral ? { ephemeral: true } : {}),
        createdAt: nowIso,
      });

      const args = buildClaudeExecArgs({
        model: effectiveModel,
        effort: effectiveEffort,
        threadType,
        createWorktree: effectiveIsWorktree,
        isWorktree: effectiveIsWorktree,
        permissionMode: effectivePermission,
        ephemeral: Boolean(ephemeral),
      });

      const memTracker = {
        pid: 0,
        turnSeq,
        exited: false,
        exitCode: null,
        exitSignal: '',
      };

      const spawned = spawnTurnFn({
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
          if (activeClaudeChildren.get(threadId) === memTracker) {
            activeClaudeChildren.delete(threadId);
          }
          const endedAt = new Date().toISOString();
          const curEvents = loadClaudeEvents(threadId, { overrideEventsPath: eventsFile }).events;
          if (!hasTurnExitRecorded(curEvents, turnSeq)) {
            appendHostEventFn(eventsFile, {
              type: 'pt.turn_exit',
              turn: turnSeq,
              exitCode: code,
              signal: signal || '',
              endedAt,
            });
          }
          if (typeof onTurnExit === 'function') {
            Promise.resolve(onTurnExit({ threadId, turnSeq, code, signal: signal || '', endedAt })).catch(
              () => {},
            );
          }
        },
      });

      memTracker.pid = spawned.pid;
      activeClaudeChildren.set(threadId, memTracker);

      const displayModelSlug = effectiveModel || configSummary.model || '';
      const displayLabel = formatClaudeModelDisplay(displayModelSlug, effectiveEffort, catalog.models);

      return {
        engine: 'claude',
        modelSource,
        _modelSourceMeta: {
          callerModel: parsedCaller.model,
          callerEffort: parsedCaller.effort,
          baselineModel: settingsBaselineModel,
          baselineSource: settingsClaudeModelSource,
          baselineEffort: settingsBaselineEffort,
          catalogModels: catalog.models,
        },
        conversationId: `claude:${threadId}`,
        runState: 'RUN_STATE_RUNNING',
        model: displayModelSlug || 'claude',
        modelDisplayName: displayLabel,
        resolvedModel: displayModelSlug,
        modelEnum: '',
        claude: {
          sessionId: '',
          pid: spawned.pid,
          pidStartedAt: spawned.pidStartedAt,
          spawnCommand: spawned.spawnCommand,
          runDir,
          eventsFile,
          turnSeq,
          binaryPath: exeInfo.binaryPath,
          model: displayModelSlug,
          effort: effectiveEffort,
          permissionMode: effectivePermission,
          isWorktree: effectiveIsWorktree,
          ...(ephemeral ? { ephemeral: true } : {}),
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
      const claudeConfigDir = getClaudeConfigDir(env);
      const catalog = resolveClaudeModelsCatalog({ claudeConfigDir, env });
      const eventsPath = getClaudeEventsPath(thread);
      const { events } = loadClaudeEvents(thread, { overrideEventsPath: eventsPath });
      const turnSeq = Number(thread.claude?.turnSeq) || 1;

      const mem = activeClaudeChildren.get(thread.threadId);
      const memExited = Boolean(mem && mem.turnSeq === turnSeq && mem.exited);
      const stillRunning = isClaudeThreadProcessRunning(thread, { isPidAliveFn });

      const modelSlug = thread.claude?.model || thread.resolvedModel || '';
      const compactLimit = resolveClaudeCompactLimit(modelSlug, catalog.models);

      const act = peekClaudeLiveActivity(thread, {
        overrideEventsPath: eventsPath,
        runState: stillRunning && !thread.canceledAt ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE',
        compactLimit,
      });

      if (!thread.claude || typeof thread.claude !== 'object') {
        thread.claude = { runDir: getClaudeRunDir(thread), eventsFile: eventsPath, turnSeq };
        dirty = true;
      }

      if (act.claudeSessionId && thread.claude.sessionId !== act.claudeSessionId) {
        thread.claude.sessionId = act.claudeSessionId;
        dirty = true;
      }

      if (act.resolvedModel && thread.resolvedModel !== act.resolvedModel) {
        thread.resolvedModel = act.resolvedModel;
        if (!thread.claude.model) {
          thread.claude.model = act.resolvedModel;
        }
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
          : thread.claude.exitCode !== null && thread.claude.exitCode !== undefined
            ? thread.claude.exitCode
            : act.turnExitCode;
        const effectiveExitSignal = memExited
          ? mem.exitSignal || ''
          : thread.claude.exitSignal || act.turnExitSignal || '';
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
            if (!hasTurnExitRecorded(events, turnSeq)) {
              appendHostEventFn(eventsPath, {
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
          thread.claude.exitedAt = thread.claude.exitedAt || exitedAt;
          thread.claude.exitedTurnSeq = turnSeq;
          if (memExited) {
            thread.claude.exitCode = mem.exitCode;
            thread.claude.exitSignal = mem.exitSignal || '';
          } else if (
            (thread.claude.exitCode === null || thread.claude.exitCode === undefined) &&
            act.turnExitCode !== null &&
            act.turnExitCode !== undefined
          ) {
            thread.claude.exitCode = act.turnExitCode;
            thread.claude.exitSignal = act.turnExitSignal || '';
          }
          if (completedOk) {
            thread.lastCompletedAt = act.turnCompletedAtInCurrentTurn || exitedAt;
            clearClaudeErrorFields(thread);
          } else {
            thread.claude.abnormalExit = true;
            const stderrTail = readClaudeTurnStderrTail(thread, turnSeq, {
              overrideEventsPath: eventsPath,
            });
            const baseErrMsg =
              act.lastError ||
              thread.claude.lastError ||
              (memExited && mem.exitCode !== 0
                ? `Claude Code exited with code ${mem.exitCode}`
                : 'Claude Code process exited unexpectedly without completing the turn.');
            const compactTail =
              stderrTail.length > 480 ? `...${stderrTail.slice(-480)}` : stderrTail;
            thread.claude.lastError =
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
          if (clearClaudeErrorFields(thread)) {
            dirty = true;
          }
          if (
            (thread.claude.exitCode === null || thread.claude.exitCode === undefined) &&
            act.turnExitCode === 0
          ) {
            thread.claude.exitCode = 0;
            if (!thread.claude.exitSignal && act.turnExitSignal) {
              thread.claude.exitSignal = act.turnExitSignal;
            }
            dirty = true;
          }
          if (!thread.claude.exitedAt && act.turnCompletedAtInCurrentTurn) {
            thread.claude.exitedAt = act.turnCompletedAtInCurrentTurn;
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

      if (act.hasTurnError && act.lastError && thread.claude.lastError !== act.lastError) {
        thread.claude.lastError = act.lastError;
        dirty = true;
      } else if (!stillRunning && !act.hasTurnError && !thread.claude.abnormalExit && thread.claude.lastError) {
        thread.claude.lastError = '';
        dirty = true;
      }

      const nextDisplay = formatClaudeModelDisplay(
        act.resolvedModel || thread.resolvedModel || thread.claude.model || '',
        thread.claude.effort || '',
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
      } else if (thread.claude?.abnormalExit && thread.claude?.lastError && !thread.lastSummary) {
        thread.lastSummary = `[Claude 异常退出] ${thread.claude.lastError}`.slice(0, 320);
        dirty = true;
      }

      const st = statClaudeEvents(thread, eventsPath);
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
      const catalog = resolveClaudeModelsCatalog();
      const compactLimit = resolveClaudeCompactLimit(
        thread?.resolvedModel || thread?.claude?.model || '',
        catalog.models,
      );
      const eventsPath = getClaudeEventsPath(thread);
      const parsed = parseClaudeThreadTimeline(thread, pendingUserMessages, {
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
      effort = '',
      workDir = '',
      settingsClaude = {},
      onTurnExit = null,
      env = process.env,
    }) {
      const worktreeCheck = assertClaudeWorktreeAvailableForFollowUp(thread, workDir);

      if (isClaudeThreadProcessRunning(thread, { isPidAliveFn })) {
        throw new Error(
          'Claude Code thread is currently running. Stop it or wait for the current turn to finish before sending a follow-up.',
        );
      }

      const isEphemeral = Boolean(thread.claude?.ephemeral);
      const eventsPath = getClaudeEventsPath(thread);
      let sessionId = '';
      if (!isEphemeral) {
        sessionId = String(thread.claude?.sessionId || '').trim();
        if (!sessionId) {
          const act = peekClaudeLiveActivity(thread, { overrideEventsPath: eventsPath });
          sessionId = String(act.claudeSessionId || '').trim();
        }
      }
      const canResumeSession = Boolean(sessionId) && !isEphemeral;
      if (canResumeSession) {
        validateClaudeSessionId(sessionId);
      }

      const configuredPath = String(settingsClaude?.binaryPath || thread.claude?.binaryPath || '').trim();
      const exeInfo = resolveExeFn({ configuredPath, env });
      if (!exeInfo.found || !exeInfo.spawnTarget) {
        throw new Error('Claude Code CLI executable could not be found to resume this thread.');
      }

      const parsedSwitch = parseClaudeModelAndEffort(model, effort || reasoningEffort);
      const nextModel = parsedSwitch.model || String(thread.claude?.model || '').trim();
      const claudeConfigDir = getClaudeConfigDir(env);
      const configSummary = readClaudeSettingsSummary({ claudeConfigDir, env });
      const catalog = resolveClaudeModelsCatalog({ claudeConfigDir, env, configSummary });
      const nextEffort =
        parsedSwitch.effort ||
        (parsedSwitch.model ? '' : String(thread.claude?.effort || '').trim());

      const resolvedType = thread.threadType || (thread.worktreePath ? 'worktree' : 'readonly');
      const hasLiveWorktree = Boolean(
        resolvedType === 'worktree' &&
          thread.worktreePath &&
          worktreeCheck.isWorktreeThread &&
          existsSync(thread.worktreePath) &&
          thread.claude?.isWorktree !== false,
      );
      const nextPermissionMode =
        resolvedType === 'readonly' || resolvedType === 'review' || !hasLiveWorktree
          ? 'dontAsk'
          : resolveEffectiveClaudePermission({
              threadType: resolvedType,
              createWorktree: true,
              isWorktree: true,
              explicitPermissionMode: thread.claude?.permissionMode || '',
              settingsClaude,
            });

      const nextTurnSeq = Math.max(1, Number(thread.claude?.turnSeq) || 1) + 1;
      const { runDir, eventsFile, stderrFile } = getClaudeTurnFiles(thread, nextTurnSeq);
      const cwd = worktreeCheck.isWorktreeThread
        ? worktreeCheck.workDir
        : (worktreeCheck.workDir || thread.worktreePath || thread.repoRoot || thread.workspacePath || process.cwd());

      if (!canResumeSession && !thread.worktreePath && worktreeCheck.isWorktreeThread) {
        throw new Error('Missing isolated worktree path for fresh Claude Code restart.');
      }

      const staged = stageClaudeAttachmentsForTurn(thread, nextTurnSeq, attachments, {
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

        let promptForClaude = '';
        if (hasExplicitSegments && hasSegmentQuotes) {
          const baseSegs =
            Array.isArray(deliverySegments) && deliverySegments.length > 0
              ? normalizeMessageSegments(deliverySegments)
              : normalizedSegments;
          const hasWsInSegs = baseSegs.some(
            (s) => s.type === 'text' && s.text.includes('[Attached Workspace File:'),
          );
          const mergedSegs =
            wsBlock && !hasWsInSegs
              ? normalizeMessageSegments([{ type: 'text', text: wsBlock }, ...baseSegs])
              : baseSegs;
          promptForClaude = formatSegmentsAsMarkdown(mergedSegs);
        } else {
          promptForClaude =
            normalizedQuotes.length > 0
              ? formatQuotesAsMarkdown(normalizedQuotes, effectiveDelivered)
              : effectiveDelivered;
        }
        if (!promptForClaude.trim() && staged.imagesForStream.length > 0) {
          promptForClaude = 'Please inspect the attached image(s).';
        }
        if (!canResumeSession) {
          // Turn 1 exited/canceled before emitting system/init session_id -> degrade to fresh -p run with Turn 1 context
          const priorEvents = loadClaudeEvents(thread, { overrideEventsPath: eventsFile }).events;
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
          if (firstTaskText && firstTaskText !== promptForClaude.trim()) {
            const MAX_RETRY_CTX_CHARS = 24000;
            let preservedTask = firstTaskText;
            if (preservedTask.length > MAX_RETRY_CTX_CHARS) {
              const headLen = 8000;
              const tailLen = 15800;
              const omitted = preservedTask.length - headLen - tailLen;
              preservedTask = `${preservedTask.slice(0, headLen).trimEnd()}\n... [omitted ${omitted} chars] ...\n${preservedTask.slice(preservedTask.length - tailLen).trimStart()}`;
            }
            promptForClaude = `${preservedTask}\n\n[Follow-up instruction]\n${promptForClaude}`;
          }
        }

        const hasImageAttachments = staged.imagesForStream.length > 0;
        const args = canResumeSession
          ? buildClaudeResumeArgs({
              sessionId,
              model: nextModel,
              effort: nextEffort,
              threadType: resolvedType,
              createWorktree: hasLiveWorktree,
              isWorktree: hasLiveWorktree,
              permissionMode: nextPermissionMode,
              hasImageAttachments,
              ephemeral: isEphemeral,
            })
          : buildClaudeExecArgs({
              model: nextModel,
              effort: nextEffort,
              threadType: resolvedType,
              createWorktree: hasLiveWorktree,
              isWorktree: hasLiveWorktree,
              permissionMode: nextPermissionMode,
              hasImageAttachments,
              ephemeral: isEphemeral,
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
          effort: nextEffort,
          permissionMode: nextPermissionMode,
          ...(isEphemeral ? { ephemeral: true } : {}),
          createdAt: nowIso,
        });

        spawned = spawnTurnFn({
          spawnTarget: exeInfo.spawnTarget,
          args,
          cwd,
          promptText: promptForClaude,
          images: staged.imagesForStream,
          inputFormat: hasImageAttachments ? 'stream-json' : '',
          eventsFilePath: eventsFile,
          stderrFilePath: stderrFile,
          env,
          onExit: ({ code, signal }) => {
            memTracker.exited = true;
            memTracker.exitCode = code;
            memTracker.exitSignal = signal || '';
            if (activeClaudeChildren.get(thread.threadId) === memTracker) {
              activeClaudeChildren.delete(thread.threadId);
            }
            const endedAt = new Date().toISOString();
            const curEvents = loadClaudeEvents(thread, { overrideEventsPath: eventsFile }).events;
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
                onTurnExit({ threadId: thread.threadId, turnSeq: nextTurnSeq, code, signal: signal || '', endedAt }),
              ).catch(() => {});
            }
          },
        });
      } catch (sendStageErr) {
        cleanupStagedCodexFiles(staged.stagedFilesCreated);
        throw sendStageErr;
      }

      memTracker.pid = spawned.pid;
      activeClaudeChildren.set(thread.threadId, memTracker);

      const displayLabel = formatClaudeModelDisplay(
        nextModel || thread.resolvedModel || '',
        nextEffort,
        catalog.models,
      );

      return {
        sessionId,
        pid: spawned.pid,
        pidStartedAt: spawned.pidStartedAt,
        spawnCommand: spawned.spawnCommand,
        turnSeq: nextTurnSeq,
        binaryPath: exeInfo.binaryPath,
        model: nextModel,
        modelDisplayName: displayLabel,
        resolvedModel: nextModel || thread.resolvedModel || '',
        effort: nextEffort,
        permissionMode: nextPermissionMode,
        ...(persistedAttachmentsMeta.length > 0 ? { attachments: persistedAttachmentsMeta } : {}),
      };
    },

    async cancel(thread, { killTreeFn: customKillFn = null } = {}) {
      if (!thread) return { canceled: false, alreadyIdle: true, suppressedStepIndex: -1 };
      const pid = Number(thread.claude?.pid);
      const mem = activeClaudeChildren.get(thread.threadId);
      const isTrackedLive = Boolean(mem && mem.pid === pid && !mem.exited);
      const runningNow = isClaudeThreadProcessRunning(thread, { isPidAliveFn });

      let killRes = { killed: false, alreadyExited: true };
      if (Number.isInteger(pid) && pid > 0 && (runningNow || isTrackedLive)) {
        const killer = customKillFn || killTreeFn;
        killRes = await killer(pid, {
          spawnCommand: thread.claude?.spawnCommand || '',
          binaryPath: thread.claude?.binaryPath || '',
          isTrackedLive,
        });
      }

      if (mem) {
        mem.exited = true;
        mem.exitSignal = 'SIGTERM';
        activeClaudeChildren.delete(thread.threadId);
      }

      const eventsPath = getClaudeEventsPath(thread);
      const comp = extractClaudeThreadCompletion(thread, { overrideEventsPath: eventsPath });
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
      const catalog = resolveClaudeModelsCatalog();
      const compactLimit = resolveClaudeCompactLimit(
        thread?.resolvedModel || thread?.claude?.model || '',
        catalog.models,
      );
      return extractClaudeThreadCompletion(thread, {
        overrideEventsPath: getClaudeEventsPath(thread),
        compactLimit,
      });
    },

    peekActivity(thread, opts = {}) {
      const catalog = resolveClaudeModelsCatalog();
      const compactLimit = resolveClaudeCompactLimit(
        thread?.resolvedModel || thread?.claude?.model || '',
        catalog.models,
      );
      return peekClaudeLiveActivity(thread, {
        overrideEventsPath: getClaudeEventsPath(thread),
        runState: opts.runState || thread?.runState || '',
        compactLimit,
      });
    },

    extractUsage(thread) {
      const catalog = resolveClaudeModelsCatalog();
      const compactLimit = resolveClaudeCompactLimit(
        thread?.resolvedModel || thread?.claude?.model || '',
        catalog.models,
      );
      return extractClaudeUsage(thread, {
        overrideEventsPath: getClaudeEventsPath(thread),
        compactLimit,
      });
    },

    extractDuration(thread, opts = {}) {
      const fallbackCompletedAt =
        opts.fallbackCompletedAt ||
        thread?.lastCompletedAt ||
        thread?.claude?.exitedAt ||
        thread?.updatedAt ||
        '';
      return extractClaudeDuration(thread, {
        overrideEventsPath: getClaudeEventsPath(thread),
        fallbackCreatedAt: opts.fallbackCreatedAt ?? thread?.createdAt ?? '',
        fallbackCompletedAt,
        isRunning: Boolean(opts.isRunning),
        nowMs: opts.nowMs ?? Date.now(),
        pendingTurnStartedAt: opts.pendingTurnStartedAt ?? '',
      });
    },

    async archiveCleanup(thread) {
      if (!thread) return { ok: true, killed: false };
      const pid = Number(thread.claude?.pid);
      const mem = activeClaudeChildren.get(thread.threadId);
      const isTrackedLive = Boolean(mem && mem.pid === pid && !mem.exited);
      if (Number.isInteger(pid) && pid > 0 && (isTrackedLive || isClaudeThreadProcessRunning(thread, { isPidAliveFn }))) {
        const res = await killTreeFn(pid, {
          spawnCommand: thread.claude?.spawnCommand || '',
          binaryPath: thread.claude?.binaryPath || '',
          isTrackedLive,
        });
        if (mem) {
          mem.exited = true;
          activeClaudeChildren.delete(thread.threadId);
        }
        return { ok: true, killed: Boolean(res.killed) };
      }
      return { ok: true, killed: false };
    },
  };
}

export {
  CLAUDE_BUILTIN_MODELS,
  CLAUDE_DOCS_URL,
  CLAUDE_INSTALL_COMMANDS,
  CLAUDE_LOGIN_COMMAND,
  formatClaudeModelDisplay,
  parseClaudeModelAndEffort,
  probeClaudeEnvironment,
  resetClaudeProbeCache,
  resolveClaudeCompactLimit,
};
