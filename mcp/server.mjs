import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNodeSqliteRuntime, closeStoreDb, openStoreDb, queryTasksByKeys } from '../lib/db.mjs';
import { inspectPluginInstallGuard } from '../lib/install-guard.mjs';
import { getStateDir, resolveLsEndpoint } from '../lib/ls-client.mjs';
import {
  addDecision,
  archiveThread,
  buildBoardDecisions,
  dismissDecision,
  dispatchThread,
  formatFallbackSummary,
  getTaskDisplayId,
  getThreadDetail,
  getThreadDisplayId,
  initCoordinator,
  listDecisions,
  manageTasks,
  manageTaskTodos,
  resolveDecision,
  resolveFastKnownDecisionScopeSync,
  resolveProjectScope,
  sendThreadMessage,
  syncThreads,
  updateProjectMemory,
} from '../lib/store.mjs';
import {
  createDriftMonitor,
  DEFAULT_MCP_INFLIGHT_STALE_TTL_MS,
  formatChangedFilesPreview,
  removeMcpInflightState,
  removeMcpRuntimeSnapshot,
  writeMcpInflightState,
  writeMcpRuntimeSnapshot,
} from '../lib/version-drift.mjs';

try {
  assertNodeSqliteRuntime('mcp');
} catch (err) {
  process.stderr.write(`[apt mcp] FATAL: ${err?.message || err}\n`);
  process.exit(1);
}

// Warm endpoint cache if env vars are present
resolveLsEndpoint();

const THIS_FILE = fileURLToPath(import.meta.url);
const PLUGIN_ROOT =
  String(process.env.APT_PLUGIN_ROOT || process.env.PROJECT_THREADS_PLUGIN_ROOT || '').trim() ||
  resolve(dirname(THIS_FILE), '..');
const driftMonitor = createDriftMonitor({ pluginRoot: PLUGIN_ROOT, throttleMs: 0 });
let mcpRuntimeStateDir = '';
let mcpRuntimeSnapshotCleaned = false;
try {
  mcpRuntimeStateDir = getStateDir();
  writeMcpRuntimeSnapshot({
    pluginRoot: PLUGIN_ROOT,
    stateDir: mcpRuntimeStateDir,
    driftMonitor,
  });
} catch {
  // Never block MCP startup on runtime snapshot persistence
}

function cleanupMcpRuntimeSnapshot() {
  if (mcpRuntimeSnapshotCleaned) return;
  mcpRuntimeSnapshotCleaned = true;
  stopMcpInflightHeartbeat();
  try {
    closeStoreDb('', { checkpoint: 'TRUNCATE' });
  } catch {
    // Never throw or block shutdown during SQLite WAL close
  }
  try {
    if (mcpRuntimeStateDir) {
      removeMcpInflightState(mcpRuntimeStateDir, process.pid);
    }
  } catch {
    // Never throw or block shutdown during inflight cleanup
  }
  try {
    if (mcpRuntimeStateDir) {
      removeMcpRuntimeSnapshot({
        stateDir: mcpRuntimeStateDir,
        pid: process.pid,
      });
    }
  } catch {
    // Never throw or block shutdown during snapshot cleanup
  }
}

const MAX_INFLIGHT_HEARTBEAT_MS = Math.max(
  25,
  Math.floor(DEFAULT_MCP_INFLIGHT_STALE_TTL_MS / 2),
);
const rawInflightHeartbeatMs = Number(process.env.APT_MCP_INFLIGHT_HEARTBEAT_MS);
const INFLIGHT_HEARTBEAT_MS =
  Number.isFinite(rawInflightHeartbeatMs) && rawInflightHeartbeatMs > 0
    ? Math.min(MAX_INFLIGHT_HEARTBEAT_MS, Math.max(25, Math.floor(rawInflightHeartbeatMs)))
    : 30_000;

let inFlightToolCalls = 0;
const inFlightToolNames = [];
let inFlightStartedAt = '';
let inFlightHeartbeatTimer = null;

function stopMcpInflightHeartbeat() {
  if (!inFlightHeartbeatTimer) return;
  clearInterval(inFlightHeartbeatTimer);
  inFlightHeartbeatTimer = null;
}

function startMcpInflightHeartbeat() {
  if (inFlightHeartbeatTimer || INFLIGHT_HEARTBEAT_MS <= 0) return;
  inFlightHeartbeatTimer = setInterval(() => {
    if (inFlightToolCalls <= 0 || mcpRuntimeSnapshotCleaned) {
      stopMcpInflightHeartbeat();
      return;
    }
    syncMcpInflightStateFile();
  }, INFLIGHT_HEARTBEAT_MS);
  if (typeof inFlightHeartbeatTimer?.unref === 'function') {
    inFlightHeartbeatTimer.unref();
  }
}

function syncMcpInflightStateFile() {
  if (!mcpRuntimeStateDir) return;
  try {
    if (inFlightToolCalls <= 0) {
      inFlightStartedAt = '';
      removeMcpInflightState(mcpRuntimeStateDir, process.pid);
      return;
    }
    const nowIso = new Date().toISOString();
    if (!inFlightStartedAt) inFlightStartedAt = nowIso;
    writeMcpInflightState(mcpRuntimeStateDir, process.pid, {
      inFlightCount: inFlightToolCalls,
      startedAt: inFlightStartedAt,
      updatedAt: nowIso,
      tools: inFlightToolNames,
      pluginRoot: PLUGIN_ROOT,
    });
  } catch {
    // Never fail MCP tool execution on inflight state persistence errors
  }
}

async function executeTrackedToolCall(toolName, args) {
  const label = String(toolName || '').trim();
  const prevCount = inFlightToolCalls;
  inFlightToolCalls = prevCount + 1;
  if (label) inFlightToolNames.push(label);
  syncMcpInflightStateFile();
  if (prevCount === 0) {
    startMcpInflightHeartbeat();
  }
  try {
    return await handleToolCall(toolName, args);
  } finally {
    if (label) {
      const idx = inFlightToolNames.lastIndexOf(label);
      if (idx !== -1) inFlightToolNames.splice(idx, 1);
    }
    inFlightToolCalls = Math.max(0, inFlightToolCalls - 1);
    if (inFlightToolCalls === 0) {
      stopMcpInflightHeartbeat();
    }
    syncMcpInflightStateFile();
  }
}

process.once('exit', cleanupMcpRuntimeSnapshot);
process.once('SIGINT', () => {
  cleanupMcpRuntimeSnapshot();
  process.exit(process.exitCode ?? 130);
});
process.once('SIGTERM', () => {
  cleanupMcpRuntimeSnapshot();
  process.exit(process.exitCode ?? 143);
});
let lastNotifiedDriftFingerprint = '';
let lastNotifiedConflictFingerprint = '';

function readInstalledPluginMeta() {
  const fallback = { name: 'apt', displayName: 'APT', dirName: basename(PLUGIN_ROOT) };
  try {
    const manifestPath = join(PLUGIN_ROOT, 'plugin.json');
    if (!existsSync(manifestPath)) return fallback;
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return {
      name: String(parsed?.name || 'apt').trim() || 'apt',
      displayName: String(parsed?.displayName || 'APT').trim() || 'APT',
      dirName: basename(PLUGIN_ROOT),
    };
  } catch {
    return fallback;
  }
}

try {
  const startupInstallGuard = inspectPluginInstallGuard({ pluginRoot: PLUGIN_ROOT });
  if (startupInstallGuard.hasConflict) {
    const conflictSummary = (startupInstallGuard.conflicts || [])
      .map((c) => `${c.dirPath} (enabled=${c.enabled})`)
      .join(', ');
    process.stderr.write(
      `[apt mcp] WARNING: Duplicate APT / project-threads plugin install detected (${startupInstallGuard.severity}): ${conflictSummary}\n`,
    );
  }
} catch {
  // Never block MCP startup on install guard inspection
}

const DRIFT_NOTICE_TOOLS = new Set([
  'init_project_coordinator',
  'dispatch_thread',
  'list_threads',
  'send_thread_message',
  'archive_thread',
  'manage_decisions',
  'manage_tasks',
  'manage_task_todos',
  'update_project_memory',
]);

const SERVER_INFO = {
  name: 'apt-coordinator',
  version: '3.1.0',
};

const TOOLS = [
  {
    name: 'init_project_coordinator',
    description:
      'Initialize and pin the current conversation as the ongoing Project Coordinator for this attention-first parallel engineering workspace, ensure isolated project memory exists (including default Worktree merge & archive conventions), and return the project coordination summary.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to the target project/repository root (leave empty for workspace-less Antigravity Projects).',
        },
        conversationId: {
          type: 'string',
          description: 'Current Conversation ID (from <user_information> Conversation ID) to register as Coordinator so PreInvocation/PreToolUse/Stop hooks bind to this session.',
        },
        coordinatorId: {
          type: 'string',
          description: 'Alias for conversationId when registering or refreshing a Coordinator.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID for strict project isolation.',
        },
        title: {
          type: 'string',
          description: 'Optional custom title for the Coordinator conversation.',
        },
        injectMergeConventions: {
          type: 'boolean',
          description: 'Whether to idempotently inject default Worktree merge & archive conventions into project-memory.md if not already present (default: true).',
        },
      },
      required: ['conversationId'],
    },
  },
  {
    name: 'dispatch_thread',
    description:
      'Spawn an asynchronous, isolated Worker Thread as a background Antigravity conversation (or Codex CLI / Claude Code CLI thread) via ConversationService inside the same Project. Automatically creates an isolated Git worktree & branch for bound-repo code/doc/version edits when a Git repository is present (unless createWorktree=false — use createWorktree=false for read-only investigations, test/build/regression runs, and main-repo integration/release execution such as git merge/tag/push, gh pr/release, or local plugin sync, and threadType="review" for code reviews; note Codex enforces read-only sandbox on createWorktree=false/readonly/review threads and Claude Code enforces --permission-mode dontAsk --tools Read,Grep,Glob --setting-sources user --strict-mcp-config --disallowedTools mcp__* (dontAsk + Read,Grep,Glob + isolated project settings/MCP), so write-needing integration/release/test runs require the Antigravity engine — ask the user before overriding engine if readonly defaults to codex or claude; when Claude Code SSH transport is active in stdin_review mode, createWorktree=true/worktreePath is forbidden (400), image attachments are forbidden (400), serial host lock enforces 409 on concurrent turns, and optional reviewContext packs diff/files securely; in remote_mirror mode, sanitized repo snapshots sync via one-way git bundle (without .git) to the remote mirror: when local settings mirrorWriteMode="off" (default), createWorktree=true and edits are forbidden (400) with Read,Grep,Glob only (supporting main repo or existing worktreePath / reviewContext.targetWorktreePath), whereas enabling local settings mirrorWriteMode="review_patch" or "auto_apply" unlocks createWorktree=true with locked Edit/Write (no Bash) and acceptEdits plus controlled PT_PULL_V1 diff pullback into the local worktree (image attachments remain 400)) and injects Shared Project Memory.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short, descriptive task title for the thread in the user\'s active language (e.g., "Fix OAuth token refresh race" or "修复 OAuth 令牌刷新竞态").',
        },
        taskPrompt: {
          type: 'string',
          description: 'Complete self-contained instructions, context, reproduction steps, and acceptance criteria for the Worker Thread, written in the user\'s active language.',
        },
        workspacePath: {
          type: 'string',
          description: 'Absolute path of the main project repository (optional if coordinatorId/conversationId/projectId is provided).',
        },
        coordinatorId: {
          type: 'string',
          description: 'Conversation ID of the bound Project Coordinator (ensures strict project isolation).',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID when dispatching from an unbound or workspace-less Project session.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID to spawn the Worker Thread into.',
        },
        branch: {
          type: 'string',
          description: 'Optional Git branch name (defaults to thread/<id>-<slug>, or auto-detected when registering an existing worktreePath).',
        },
        baseRef: {
          type: 'string',
          description: 'Optional Git base branch or commit ref to branch from (defaults to current branch / HEAD).',
        },
        worktreePath: {
          type: 'string',
          description: 'Optional existing Git worktree directory path to register on this thread when createWorktree=false (enables Git status tracking and archive cleanup).',
        },
        model: {
          type: 'string',
          description:
            'Optional model override: tier alias ("pro", "flash", "flash_lite") or concrete model ID / enum. MUST be omitted by default so the user\'s configured per-mode Settings apply automatically (worktree vs readonly vs review based on threadType / createWorktree); pass ONLY when the user explicitly requests a model override in chat.',
        },
        threadType: {
          type: 'string',
          enum: ['worktree', 'readonly', 'review'],
          description:
            'Optional thread type / purpose: "worktree" (code/doc/version editing in isolated Git worktree), "readonly" (shared-workspace execution without creating a new worktree — for fast read-only investigation, test/build/regression runs, and main-repo integration/release tasks), or "review" (code review / cross-review; uses the user\'s configured Review default engine & model in Settings and defaults createWorktree to false when omitted). If omitted, inferred from createWorktree (true -> "worktree", false -> "readonly").',
        },
        createWorktree: {
          type: 'boolean',
          description:
            'Whether to create an isolated Git worktree for this thread (defaults to false when threadType is "review" or "readonly", otherwise true; use true for bound-repo file/version/doc edits and false for read-only investigations, test/regression runs, or main-repo integration/release tasks).',
        },
        engine: {
          type: 'string',
          enum: ['antigravity', 'codex', 'claude'],
          description:
            'Optional execution engine override: "antigravity", "codex", or "claude". MUST be omitted by default so the user\'s configured per-mode Settings apply automatically (defaults to "antigravity"); pass ONLY when the user explicitly requests an engine override in chat (note: "codex" enforces read-only sandbox on all createWorktree=false/readonly/review threads and "claude" enforces dontAsk with Read,Grep,Glob and isolated project settings/MCP (--setting-sources user --strict-mcp-config --disallowedTools mcp__*), so write-needing main-repo integration/release or test threads require "antigravity" — ask the user first if readonly Settings default to "codex" or "claude").',
        },
        reasoningEffort: {
          type: 'string',
          enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description:
            'Optional reasoning/effort override when engine resolves to "codex" (minimal/low/medium/high/xhigh/max/ultra) or "claude" (--effort: low/medium/high/xhigh/max). MUST be omitted by default; pass ONLY when the user explicitly requests an effort override in chat.',
        },
        sandboxMode: {
          type: 'string',
          enum: ['read-only', 'workspace-write', 'danger-full-access'],
          description:
            'Optional Codex CLI sandbox mode override for worktree threads (readonly/review threads always run read-only). MUST be omitted by default; pass ONLY when the user explicitly requests a sandbox mode override in chat.',
        },
        permissionMode: {
          type: 'string',
          enum: ['bypassPermissions', 'acceptEdits', 'auto'],
          description:
            'Optional Claude Code permission mode override for worktree threads (readonly/review/non-worktree threads always force --permission-mode dontAsk --tools Read,Grep,Glob --setting-sources user --strict-mcp-config --disallowedTools mcp__*). Note: Worktree default bypassPermissions relies on isolated Worktree cwd rather than Codex OS-level workspace-write sandbox; switch to acceptEdits or auto in Settings for conservative scenarios. MUST be omitted by default; pass ONLY when the user explicitly requests a permission mode override in chat.',
        },
        reviewContext: {
          type: 'object',
          description:
            'Optional structured review payload context for Claude Code SSH stdin_review mode (defaults to "prompt_only" with zero repository scan). Modes: "prompt_only", "unstaged", "staged", "head", "range" (with gitRange not starting with "-"), or "files" (relative repo paths in files). Protected/lock/binary files are excluded and hardcoded secrets/oversized payloads fail closed (400).',
          properties: {
            mode: {
              type: 'string',
              enum: ['prompt_only', 'unstaged', 'staged', 'head', 'range', 'files'],
            },
            gitRange: {
              type: 'string',
            },
            files: {
              type: 'array',
              items: { type: 'string' },
            },
            targetWorktreePath: {
              type: 'string',
              description:
                'Optional isolated worktree directory path inside the bound repository or its sibling .worktrees directory (also supported as read-only inspection target in remote_mirror mode).',
            },
          },
          additionalProperties: false,
        },
        taskId: {
          type: 'string',
          description:
            'Optional parent Coordinator task ID (e.g., "tsk-001" or internal taskKey) in the same project scope to validate pre-dispatch and atomically link the new thread to.',
        },
      },
      required: ['title', 'taskPrompt'],
    },
  },
  {
    name: 'list_threads',
    description:
      'Sync and list Worker Threads strictly isolated to the specified project/workspace/coordinator, including live ConversationService runState (RUNNING / IDLE), Git worktree branch, dirty file count, commits ahead, conversation:// link, and latest summary.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path of the project repository to filter by.',
        },
        coordinatorId: {
          type: 'string',
          description: 'Coordinator conversation ID to resolve project scope when workspacePath is empty.',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID to resolve project scope.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID to filter by.',
        },
        taskId: {
          type: 'string',
          description:
            'Optional parent task ID filter (e.g., "tsk-001", internal taskKey, or "ungrouped" for threads without a parent task).',
        },
        includeArchived: {
          type: 'boolean',
          description: 'Whether to include archived threads (default: false).',
        },
        includeInternal: {
          type: 'boolean',
          description: 'Whether to include internal background dossier-refresh side threads (default: false).',
        },
        allWorkspaces: {
          type: 'boolean',
          description: 'List threads across all workspaces/projects on this machine (default: false).',
        },
      },
    },
  },
  {
    name: 'get_thread_detail',
    description:
      'Inspect full metadata, Git status, and latest completion summary of a specific Worker Thread by project-local ID (e.g. "thr-001"), legacy sequence (e.g. "#1"), internal threadId, or conversationId. Enforces strict fail-closed cross-project isolation: callers must pass project scope parameters (workspacePath / coordinatorId / conversationId / projectId), or explicitly pass scope="*" for unscoped global threadId access. Refreshes only the target thread.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: {
          type: 'string',
          description:
            'Project-local Thread ID (e.g., "thr-001"), legacy project-local sequence (e.g., "#1" — must include leading "#"), internal/global threadId, or Antigravity conversation UUID.',
        },
        workspacePath: {
          type: 'string',
          description:
            'Absolute path of the project repository (required with or instead of coordinatorId/projectId for fail-closed project isolation and "#N" lookup).',
        },
        coordinatorId: {
          type: 'string',
          description:
            'Coordinator conversation ID (required with or instead of workspacePath/projectId for fail-closed project isolation and "#N" lookup).',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID to resolve project scope.',
        },
        projectId: {
          type: 'string',
          description: 'Antigravity Project ID for strict project isolation.',
        },
        scope: {
          type: 'string',
          enum: ['*'],
          description:
            'Explicit opt-out ("*") to allow unscoped global threadId/conversationId lookup when no project scope parameters are provided (never permits "#N" local lookup).',
        },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'update_project_memory',
    description:
      'Read, list, update, or delete two-tier isolated Shared Project Memory: a concise thin index (.agents/rules/project-memory.md, target <= 60 lines / ~4KB) plus on-demand topic knowledge files (.agents/memory/<topic>.md), automatically keeping the thin-index topic table in sync and broadcasting updates to all active Worker Thread worktrees. Anti-bloat discipline: when existing conventions change, conflict, or memory grows beyond budget, call mode="read" first and consolidate/deduplicate using mode="replace" (or move domain details into a topic file via `topic`) rather than endlessly appending. Omitting `topic` remains 100% backward-compatible with legacy single-file usage.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path of the project repository.',
        },
        coordinatorId: {
          type: 'string',
          description: 'Coordinator conversation ID to resolve project memory scope when workspacePath is empty.',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID to resolve project memory scope.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID to resolve project memory scope.',
        },
        mode: {
          type: 'string',
          enum: ['read', 'append', 'replace', 'list', 'delete'],
          description:
            'Operation mode: "read" (inspect thin index or specified topic), "list" (list thin index budget + all topic files), "append" (add a concise bullet), "replace" (rewrite/consolidate thin index or create/overwrite a topic file), or "delete" (remove a topic file and update the thin index table).',
        },
        topic: {
          type: 'string',
          description:
            'Optional lowercase kebab-case topic ID (e.g. "ls-rpc", "sidecar-ui") targeting .agents/memory/<topic>.md. Omit to read/update the thin index (.agents/rules/project-memory.md).',
        },
        createOnly: {
          type: 'boolean',
          description:
            'When true with `topic`, reject with a conflict error if `.agents/memory/<topic>.md` already exists instead of overwriting it.',
        },
        title: {
          type: 'string',
          description: 'Optional human-readable topic title stored in topic metadata and the thin index table.',
        },
        summary: {
          type: 'string',
          description: 'Optional concise one-line summary for the thin index table when creating/updating a topic.',
        },
        keywords: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional trigger keywords or module paths (e.g. ["sidecars/threads/", "app.js", "DOM"]) used by dispatch_thread to recommend this topic on demand.',
        },
        section: {
          type: 'string',
          description: 'Markdown H2 section heading when mode="append" (default: "Active Decisions & Constraints" for thin index).',
        },
        content: {
          type: 'string',
          description: 'Note or markdown content to append or replace.',
        },
      },
    },
  },
  {
    name: 'send_thread_message',
    description:
      'Send a follow-up instruction or question to an existing Worker Thread in the background without navigating away from the center Coordinator session. Enforces strict fail-closed cross-project isolation: callers must pass project scope parameters (workspacePath / coordinatorId / conversationId / projectId), or explicitly pass scope="*" for unscoped global threadId access.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: {
          type: 'string',
          description:
            'Target project-local Thread ID (e.g., "thr-001"), legacy sequence (e.g., "#1" — must include leading "#"), internal/global threadId, or conversation UUID.',
        },
        message: {
          type: 'string',
          description: 'Follow-up instruction, clarification, or feedback to send to the Worker Thread.',
        },
        reasoningEffort: {
          type: 'string',
          enum: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          description:
            'Optional reasoning/effort override when continuing a Codex CLI or Claude Code thread (Claude Code maps low/medium/high/xhigh/max to --effort).',
        },
        workspacePath: {
          type: 'string',
          description:
            'Absolute path of the project repository (required with or instead of coordinatorId/projectId for fail-closed project isolation and "#N" lookup).',
        },
        coordinatorId: {
          type: 'string',
          description:
            'Coordinator conversation ID (required with or instead of workspacePath/projectId for fail-closed project isolation and "#N" lookup).',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID to resolve project scope.',
        },
        projectId: {
          type: 'string',
          description: 'Antigravity Project ID for strict project isolation.',
        },
        scope: {
          type: 'string',
          enum: ['*'],
          description:
            'Explicit opt-out ("*") to allow unscoped global threadId/conversationId messaging when no project scope parameters are provided.',
        },
      },
      required: ['threadId', 'message'],
    },
  },
  {
    name: 'archive_thread',
    description:
      'Archive a completed or obsolete Worker Thread conversation (hides it from active lists while preserving its transcript) and safely remove its clean, merged Git worktree & branch (unless dirty or unmerged). Enforces strict fail-closed cross-project isolation: callers must pass project scope parameters (workspacePath / coordinatorId / conversationId / projectId), or explicitly pass scope="*" for unscoped global threadId access.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: {
          type: 'string',
          description:
            'Project-local Thread ID (e.g., "thr-001"), legacy sequence (e.g., "#1" — must include leading "#"), internal/global threadId, or conversation UUID.',
        },
        workspacePath: {
          type: 'string',
          description:
            'Absolute path of the project repository (required with or instead of coordinatorId/projectId for fail-closed project isolation and "#N" lookup).',
        },
        coordinatorId: {
          type: 'string',
          description:
            'Coordinator conversation ID (required with or instead of workspacePath/projectId for fail-closed project isolation and "#N" lookup).',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID to resolve project scope.',
        },
        projectId: {
          type: 'string',
          description: 'Antigravity Project ID for strict project isolation.',
        },
        scope: {
          type: 'string',
          enum: ['*'],
          description:
            'Explicit opt-out ("*") to allow unscoped global threadId/conversationId archiving when no project scope parameters are provided.',
        },
        removeWorktree: {
          type: 'boolean',
          description: 'Whether to remove the thread Git worktree when clean and merged (default: true).',
        },
        forceWorktree: {
          type: 'boolean',
          description: 'Force removal even when uncommitted changes or unmerged commits exist (default: false).',
        },
        deleteBranch: {
          type: 'boolean',
          description: 'Also delete the thread Git branch after worktree removal (default: true).',
        },
      },
      required: ['threadId'],
    },
  },
  {
    name: 'manage_decisions',
    description:
      'Register, list, resolve, or dismiss Pending Decisions pinned at the top of the right-hand APT board. Not limited to Worker Thread callbacks — use action="add" whenever ANY Coordinator reply asks the user to make a call (everyday planning discussions, architecture/design trade-offs, open Issue vs. implement directly, scheduling, branch merge, release, or cleanup) with 1–3 quick-action buttons, and promptly call action="resolve" once the user decides directly in chat.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'resolve', 'dismiss'],
          description: 'Operation to perform: "add", "list", "resolve", or "dismiss".',
        },
        coordinatorId: {
          type: 'string',
          description: 'Coordinator conversation ID to scope decisions to the active project.',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID when resolving project scope.',
        },
        workspacePath: {
          type: 'string',
          description: 'Absolute path of the project repository.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID for strict project isolation.',
        },
        threadId: {
          type: 'string',
          description: 'Optional associated Worker Thread ID (e.g. "thr-044") to badge and link on the board.',
        },
        title: {
          type: 'string',
          description: 'Concise one-line decision title in the user\'s active language (required when action="add").',
        },
        summary: {
          type: 'string',
          description: 'Optional brief context or trade-off summary (1–2 sentences).',
        },
        options: {
          type: 'array',
          description: '1–3 quick-action buttons displayed on the decision card (when action="add").',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Optional option identifier (e.g. "opt-merge").' },
              label: { type: 'string', description: 'Short button label in the user\'s active language.' },
              action: {
                type: 'string',
                enum: ['send_coordinator', 'archive_thread', 'dismiss'],
                description: 'Action executed when clicked (default: "send_coordinator").',
              },
              message: {
                type: 'string',
                description: 'Instruction text sent back to the Coordinator when action="send_coordinator".',
              },
              style: {
                type: 'string',
                enum: ['primary', 'secondary', 'danger'],
                description: 'Visual emphasis of the button.',
              },
            },
            required: ['label'],
          },
        },
        decisionId: {
          type: 'string',
          description: 'Decision ID (e.g. "dec-001") or auto-decision key (required for "resolve" / "dismiss").',
        },
        optionId: {
          type: 'string',
          description: 'Optional chosen option ID when action="resolve".',
        },
        optionLabel: {
          type: 'string',
          description: 'Optional chosen option label when action="resolve".',
        },
        includeResolved: {
          type: 'boolean',
          description: 'When action="list", include resolved/dismissed explicit decisions (default: false).',
        },
        includeAuto: {
          type: 'boolean',
          description: 'When action="list", include automatic Worktree merge/archive hints (default: true).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'manage_tasks',
    description:
      'Create, update, list, link/unlink threads, complete, archive, or manage task dossiers & linked docs for project-scoped Coordinator tasks (tsk-NNN). Enforces strict fail-closed project isolation and retired-coordinator rejection; archiving a task never deletes unmerged or dirty Worktrees.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'create',
            'update',
            'list',
            'link_thread',
            'unlink_thread',
            'complete',
            'archive',
            'get_dossier',
            'update_dossier',
            'attach_doc',
            'detach_doc',
          ],
          description:
            'Operation to perform: "create", "update", "list", "link_thread", "unlink_thread", "complete", "archive", "get_dossier", "update_dossier", "attach_doc", or "detach_doc".',
        },
        coordinatorId: {
          type: 'string',
          description: 'Coordinator conversation ID to scope tasks to the active project.',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID when resolving project scope.',
        },
        workspacePath: {
          type: 'string',
          description: 'Absolute path of the project repository.',
        },
        workspaceKey: {
          type: 'string',
          description: 'Normalized project workspaceKey when workspacePath is omitted.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID for strict project isolation.',
        },
        taskId: {
          type: 'string',
          description:
            'Project-local task ID (e.g. "tsk-001") or internal taskKey (required for update, link_thread, complete, archive; optional check for unlink_thread; optional filter for list).',
        },
        title: {
          type: 'string',
          description: 'Concise task title (<= 140 chars; required for create, optional for update).',
        },
        summary: {
          type: 'string',
          description: 'Optional progress note or completion summary (<= 400 chars).',
        },
        issueRef: {
          type: 'string',
          description: 'Optional issue reference (#N, owner/repo#N, short ID, or https:// URL; <= 200 chars).',
        },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional task labels for create or update (max 12 labels, each <= 32 chars; pass [] in update to clear, omit to keep existing).',
        },
        status: {
          type: 'string',
          enum: ['active', 'blocked', 'completed', 'archived'],
          description:
            'Task status (for create: "active" or "blocked"; for update: any status including explicit reopen to "active"; for list: status filter).',
        },
        threadId: {
          type: 'string',
          description:
            'Single thread reference (thr-NNN, legacy #N, internal threadId, or conversation UUID) for link_thread / unlink_thread.',
        },
        threadIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Array of thread references (thr-NNN, legacy #N, internal threadId, or conversation UUID) for create, link_thread, or unlink_thread.',
        },
        forceReassign: {
          type: 'boolean',
          description:
            'For link_thread: atomically reassign threads already linked to another task (default: true).',
        },
        includeArchived: {
          type: 'boolean',
          description: 'For list: include archived tasks (default: false).',
        },
        includeThreads: {
          type: 'boolean',
          description: 'For list: include compact thread summaries per task (default: false).',
        },
        briefPath: {
          type: 'string',
          description:
            'Optional workspace-relative path for the task dossier Markdown file (default: .agents/tasks/<localId>.md).',
        },
        section: {
          type: 'string',
          enum: ['background', 'solution', 'timeline', 'todos', 'docs', 'full'],
          description:
            'Target section for update_dossier or get_dossier: "background", "solution", "timeline", "todos", "docs", or "full".',
        },
        mode: {
          type: 'string',
          enum: ['append', 'replace'],
          description:
            'Write mode for update_dossier ("append" or "replace"; timeline defaults to "append").',
        },
        content: {
          type: 'string',
          description: 'Markdown content to write or append for update_dossier (max 256 KB total file).',
        },
        expectedBaseSha256: {
          type: 'string',
          description:
            'Optional 64-char SHA-256 base checksum for optimistic CAS concurrency control on update_dossier (returns 409 dossier_conflict on mismatch).',
        },
        includeContent: {
          type: 'boolean',
          description:
            'For get_dossier: include full/section Markdown content (default: true; set false for metadata, roadmap counts, section directory, and timeline only).',
        },
        timelineLimit: {
          type: 'integer',
          minimum: 0,
          maximum: 200,
          description:
            'For get_dossier: limit the number of recent linked-thread timeline items returned (0-200).',
        },
        docId: {
          type: 'string',
          description: 'Document ID for detach_doc or optional custom ID for attach_doc.',
        },
        docKind: {
          type: 'string',
          enum: ['file', 'doc', 'plan', 'spec', 'reference', 'memory', 'dossier', 'url'],
          description: 'Document kind for attach_doc (defaults to "url" for https:// targets, otherwise "file").',
        },
        label: {
          type: 'string',
          description: 'Optional display label for attach_doc (<= 120 chars).',
        },
        target: {
          type: 'string',
          description: 'Workspace-relative file path or https:// URL for attach_doc / detach_doc.',
        },
        createIfMissing: {
          type: 'boolean',
          description:
            'For get_dossier / update_dossier: scaffold the 5-section template if missing (default: false for get_dossier, true for update_dossier).',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'manage_task_todos',
    description:
      'Lossless line-level Markdown todo CRUD (`list`, `insert`, `update`, `delete`, `batch`) across task dossier checklists (`taskId`) and authorized external `.md` checklists (`docId`). Addresses items by deterministic anchor `todoId` (`<lineHash16>#<occurrence>`) without writing HTML comments, supports atomic `batch` transactions, safe subtree deletion (`cascade`), and optional optimistic CAS (`expectedBaseSha256`). Preferred over full/section `update_dossier` for managing task todos; never blocked by running background refreshes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'insert', 'update', 'delete', 'batch'],
          description: 'CRUD operation: "list", "insert", "update", "delete", or "batch".',
        },
        coordinatorId: {
          type: 'string',
          description: 'Coordinator conversation ID to scope to the active project.',
        },
        conversationId: {
          type: 'string',
          description: 'Current conversation ID when resolving project scope.',
        },
        workspacePath: {
          type: 'string',
          description: 'Absolute path of the project repository.',
        },
        workspaceKey: {
          type: 'string',
          description: 'Normalized project workspaceKey when workspacePath is omitted.',
        },
        projectId: {
          type: 'string',
          description: 'Optional Antigravity Project ID for strict project isolation.',
        },
        taskId: {
          type: 'string',
          description:
            'Target task dossier (`tsk-NNN` or internal taskKey). Omit both `taskId` and `docId` on `list` to aggregate project active tasks and external checklists.',
        },
        briefPath: {
          type: 'string',
          description: 'Optional workspace-relative path override when targeting `taskId`.',
        },
        docId: {
          type: 'string',
          description: 'Target authorized mounted or linked `.md` checklist ID (`tdoc-...`).',
        },
        expectedBaseSha256: {
          type: 'string',
          description:
            'Optional full-file SHA-256 checksum for strict optimistic CAS on write actions (omit to still enforce exact `todoId` matching).',
        },
        status: {
          type: 'string',
          enum: ['all', 'open', 'done'],
          description: 'For `list`: filter by completion status ("all", "open", or "done"; default: "all").',
        },
        section: {
          type: 'string',
          description: 'For `list`: filter todos matching section group/subheading.',
        },
        query: {
          type: 'string',
          description: 'For `list`: case-insensitive keyword filter across todo text, notes, priority, and thread refs.',
        },
        includeNotes: {
          type: 'boolean',
          description: 'For `list`: include indented `noteLines` per todo (default: false).',
        },
        includeAllSections: {
          type: 'boolean',
          description: 'Include checkboxes outside the primary todos heading (default: false for tasks, true for external checklists).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: 'For `list`: max items returned (default: 50, max: 200).',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'For `list`: pagination offset (default: 0).',
        },
        todoId: {
          type: 'string',
          description: 'Stable line anchor `<lineHash16>#<occurrence>` for `update` or single `delete`.',
        },
        todoIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Array of `todoId` anchors for batch deletion in `delete` (max 20).',
        },
        text: {
          type: 'string',
          description: 'Single-line todo text for `insert` or `update` (max 500 chars).',
        },
        checked: {
          type: 'boolean',
          description: 'Completion checkbox state for `insert` or `update`.',
        },
        notes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Indented note lines (`insert` creates them; `update` replaces direct notes; pass [] to clear notes).',
        },
        appendNote: {
          type: 'string',
          description: 'For `update`: append one indented note line without replacing existing notes.',
        },
        items: {
          type: 'array',
          description: 'For `insert`: batch array of `{ text, checked?, notes? }` items (max 50).',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              checked: { type: 'boolean' },
              notes: { type: 'array', items: { type: 'string' } },
            },
            required: ['text'],
          },
        },
        position: {
          type: 'string',
          enum: ['top', 'bottom'],
          description: 'Placement within target section or parent (`top` or `bottom`; default: `bottom`).',
        },
        sectionHeading: {
          type: 'string',
          description: 'Target subheading/section for `insert` (e.g. `Phase 2`).',
        },
        sectionGroup: {
          type: 'string',
          description: 'Target H2 section group for `insert`.',
        },
        createSectionIfMissing: {
          type: 'boolean',
          description: 'For `insert`: create missing heading automatically when `sectionHeading`/`sectionGroup` is absent (default: false).',
        },
        afterTodoId: {
          type: 'string',
          description: 'For `insert`: place right after the anchor todo subtree inheriting indent/marker.',
        },
        beforeTodoId: {
          type: 'string',
          description: 'For `insert`: place right before the anchor todo inheriting indent/marker.',
        },
        parentTodoId: {
          type: 'string',
          description: 'For `insert`: nest as indented sub-todo under this parent (+2 spaces).',
        },
        moveTo: {
          type: 'object',
          description: 'For `update`: move item and its entire subtree (`position`, `sectionHeading`, `sectionGroup`, `createSectionIfMissing`, `afterTodoId`, `beforeTodoId`, `parentTodoId`).',
        },
        cascade: {
          type: 'boolean',
          description: 'For `delete`: set true to atomically delete a parent todo and its nested children (default: false rejects non-leaf items).',
        },
        ops: {
          type: 'array',
          description: 'For `batch`: ordered list (<= 50) of `{ op: "insert"|"update"|"delete", ... }` executed atomically.',
          items: { type: 'object' },
        },
      },
      required: ['action'],
    },
  },
];

function formatThreadIdLabel(t) {
  if (!t) return '';
  const displayId = getThreadDisplayId(t);
  return displayId ? `\`${displayId}\`` : '';
}

function formatThreadsMarkdown(snapshot) {
  const lines = [];
  if (snapshot.coordinator) {
    const c = snapshot.coordinator;
    lines.push(
      `**Coordinator**: ${c.title}` +
        (c.conversationId ? ` ([Open](conversation://${c.conversationId}))` : '') +
        (c.repoRoot ? ` | Repo: \`${c.repoRoot}\`` : ''),
    );
  }
  if (!snapshot.threads.length) {
    lines.push('No active worker threads found.');
    return lines.join('\n');
  }

  const showTaskCol = snapshot.threads.some((t) => Boolean(t?.taskLocalId || t?.taskId));
  if (showTaskCol) {
    lines.push(
      '',
      '| ID | Task | Engine | Status | Thread | Branch / Worktree | Git | Summary |',
      '|---|---|---|---|---|---|---|---|',
    );
  } else {
    lines.push(
      '',
      '| ID | Engine | Status | Thread | Branch / Worktree | Git | Summary |',
      '|---|---|---|---|---|---|---|',
    );
  }
  for (const t of snapshot.threads) {
    const convStr = String(t.conversationId || '');
    const isClaude = t.engine === 'claude' || convStr.startsWith('claude:');
    const isCodex = !isClaude && (t.engine === 'codex' || convStr.startsWith('codex:'));
    const isExternalCli = isCodex || isClaude;
    const engineCell = isClaude ? '`claude`' : isCodex ? '`codex`' : '`agy`';
    const state = t.archived
      ? 'ARCHIVED'
      : t.runState === 'RUN_STATE_RUNNING'
        ? 'RUNNING'
        : t.runState === 'RUN_STATE_IDLE'
          ? 'IDLE'
          : t.runState;
    const idCell = formatThreadIdLabel(t) || '-';
    const taskLabel = t.taskLocalId || t.taskId;
    const taskCell = taskLabel ? `\`${taskLabel}\`` : '-';
    const link = isExternalCli ? `${t.title}` : `[${t.title}](conversation://${t.conversationId})`;
    const br = t.branch ? `\`${t.branch}\`` : '-';
    const git = t.git
      ? `+${t.git.aheadCount || 0} commits${t.git.merged && t.git.aheadCount > 0 ? ` (${t.git.mergeMethod || 'merged'})` : ''}, ${t.git.dirtyCount || 0} dirty`
      : '-';
    const pbStatus = String(t.mirrorPullback?.status || '').trim();
    const pbTag =
      pbStatus && pbStatus !== 'idle' && pbStatus !== 'clean' && pbStatus !== 'applied' && pbStatus !== 'discarded'
        ? `[pullback:${pbStatus}] `
        : '';
    const sum = `${pbTag}${(t.lastSummary || '').replace(/\r?\n+/g, ' ')}`.slice(0, 90);
    if (showTaskCol) {
      lines.push(`| ${idCell} | ${taskCell} | ${engineCell} | **${state}** | ${link} | ${br} | ${git} | ${sum || '-'} |`);
    } else {
      lines.push(`| ${idCell} | ${engineCell} | **${state}** | ${link} | ${br} | ${git} | ${sum || '-'} |`);
    }
  }
  return lines.join('\n');
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'init_project_coordinator': {
      const coord = await initCoordinator(args);
      const scopeLine = coord.repoRoot
        ? `- Git Repository Root: \`${coord.repoRoot}\` (branch: \`${coord.defaultBranch}\`)`
        : coord.workspacePath
          ? `- Workspace: \`${coord.workspacePath}\``
          : `- Project Scope: \`${coord.key}\``;
      const pluginMeta = readInstalledPluginMeta();
      const inplaceDirHint =
        pluginMeta.dirName && pluginMeta.dirName.toLowerCase() !== pluginMeta.name.toLowerCase()
          ? ` (in-place directory \`${pluginMeta.dirName}/\`)`
          : '';
      const text = [
        `Initialized Project Coordinator: **${coord.title}**`,
        coord.conversationId ? `- Coordinator Session: [${coord.title}](conversation://${coord.conversationId})` : '',
        scopeLine,
        coord.projectId ? `- Antigravity Project ID: \`${coord.projectId}\`` : '',
        `- Group ID: \`${coord.groupId}\``,
        `- Shared Project Memory: \`${coord.memoryPath}\``,
        `- Side Panel Shortcut: [APT](sidecar://${pluginMeta.name}/threads/)${inplaceDirHint}`,
      ]
        .filter(Boolean)
        .join('\n');
      return { content: [{ type: 'text', text }], structuredContent: coord };
    }

    case 'dispatch_thread': {
      const dispatchArgs = {
        title: args.title,
        taskPrompt: args.taskPrompt,
        ...(args.workspacePath !== undefined ? { workspacePath: args.workspacePath } : {}),
        ...(args.coordinatorId !== undefined ? { coordinatorId: args.coordinatorId } : {}),
        ...(args.conversationId !== undefined ? { conversationId: args.conversationId } : {}),
        ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
        ...(args.branch !== undefined ? { branch: args.branch } : {}),
        ...(args.baseRef !== undefined ? { baseRef: args.baseRef } : {}),
        ...(args.worktreePath !== undefined ? { worktreePath: args.worktreePath } : {}),
        ...(args.model ? { model: args.model } : {}),
        ...(args.threadType !== undefined ? { threadType: args.threadType } : {}),
        ...(args.createWorktree !== undefined ? { createWorktree: args.createWorktree } : {}),
        ...(args.engine !== undefined ? { engine: args.engine } : {}),
        ...(args.reasoningEffort !== undefined ? { reasoningEffort: args.reasoningEffort } : {}),
        ...(args.sandboxMode !== undefined ? { sandboxMode: args.sandboxMode } : {}),
        ...(args.permissionMode !== undefined ? { permissionMode: args.permissionMode } : {}),
        ...(args.reviewContext !== undefined ? { reviewContext: args.reviewContext } : {}),
        ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
      };
      const t = await dispatchThread(dispatchArgs);
      const displayId = getThreadDisplayId(t) || t.threadId;
      const idHeading = `**\`${displayId}\`**`;
      const threadTypeLabel = t.threadType || (t.worktreePath ? 'worktree' : 'readonly');
      const isClaude = t.engine === 'claude';
      const isCodex = t.engine === 'codex';
      const titlePart = isClaude
        ? `${t.title} (\`Claude Code\`)`
        : isCodex
          ? `${t.title} (\`Codex CLI\`)`
          : `[${t.title}](conversation://${t.conversationId})`;
      const linkedTask = t.taskId
        ? queryTasksByKeys(openStoreDb(), [t.taskId])[t.taskId] || null
        : null;
      const linkedTaskLabel = linkedTask
        ? `${getTaskDisplayId(linkedTask) || t.taskLocalId || t.taskId} (${linkedTask.title})`
        : t.taskLocalId || t.taskId || '';
      const engineSourceLabel = t.engineSource || 'default_fallback';
      const modelSourceLabel = t.modelSource || 'default_fallback';
      const overrideInfo =
        t.settingsOverride && typeof t.settingsOverride === 'object' ? t.settingsOverride : null;
      const overrideWarningLines = [];
      if (overrideInfo?.engineOverridden && overrideInfo.engine) {
        const eo = overrideInfo.engine;
        overrideWarningLines.push(
          `> - Engine overridden: \`${eo.overrideValue}\` (Settings default: \`${eo.settingsValue}\` [${eo.settingsSource}])`,
        );
      }
      if (overrideInfo?.modelOverridden && overrideInfo.model) {
        const mo = overrideInfo.model;
        const overrideDisp =
          mo.overrideDisplay && mo.overrideDisplay !== mo.overrideValue
            ? `${mo.overrideDisplay} (\`${mo.overrideValue}\`)`
            : `\`${mo.overrideValue}\``;
        const settingsDisp =
          mo.settingsDisplay && mo.settingsDisplay !== mo.settingsValue
            ? `${mo.settingsDisplay} (\`${mo.settingsValue}\`)`
            : `\`${mo.settingsValue}\``;
        const engineNote =
          mo.settingsEngine && mo.settingsEngine !== (t.engine || 'antigravity')
            ? `, settings engine: \`${mo.settingsEngine}\``
            : '';
        overrideWarningLines.push(
          `> - Model overridden: ${overrideDisp} (Settings default: ${settingsDisp} [${mo.settingsSource}${engineNote}])`,
        );
      }
      const overrideBanner =
        overrideWarningLines.length > 0
          ? [
              '> **WARNING — Caller Override Applied (Bypassed User Settings)**: Only pass `engine`/`model` when explicitly requested by the user.',
              ...overrideWarningLines,
            ].join('\n')
          : '';
      const engineMetaNote = isCodex && t.codex?.sandboxMode
        ? ` (sandbox: \`${t.codex.sandboxMode}\`${t.codex?.reasoningEffort ? `, reasoning: \`${t.codex.reasoningEffort}\`` : ''})`
        : isClaude && (t.claude?.permissionMode || t.claude?.effort || t.claude?.transport === 'ssh')
          ? ` (${[
              t.claude?.transport === 'ssh'
                ? `transport: \`ssh\` [${t.claude?.ssh?.mode || 'stdin_review'} @ ${t.claude?.ssh?.hostKey || t.claude?.ssh?.host || 'ssh'}]`
                : '',
              t.claude?.permissionMode ? `permission: \`${t.claude.permissionMode}\`` : '',
              t.claude?.effort ? `effort: \`${t.claude.effort}\`` : '',
            ]
              .filter(Boolean)
              .join(', ')})`
          : '';
      const text = [
        `Dispatched Worker Thread ${idHeading}: ${titlePart}`,
        overrideBanner,
        t.fallbackInfo?.applied
          ? `> **Auto-Fallback Applied** (${t.fallbackInfo.reason || 'fallback'}, hop ${t.fallbackInfo.hopIndex}/${Math.max(1, (t.fallbackInfo.totalHops || 1) - 1)}): ${formatFallbackSummary(t.fallbackInfo, 'en')}`
          : '',
        t.permissionModeNotice ? `> **Note**: ${t.permissionModeNotice}` : '',
        `- Engine: \`${t.engine || 'antigravity'}\` (source: \`${engineSourceLabel}\`)${engineMetaNote}`,
        `- Conversation ID: \`${t.conversationId}\``,
        `- Project Scope: \`${t.workspaceKey}\`${t.projectId ? ` (projectId: \`${t.projectId}\`)` : ''}`,
        linkedTaskLabel ? `- Linked Task: \`${linkedTaskLabel}\`` : '',
        `- Model: \`${t.modelDisplayName || t.model}\` (source: \`${modelSourceLabel}\`) | Type: \`${threadTypeLabel}\` | Initial State: \`${t.runState}\``,
        t.worktreePath ? `- Isolated Git Worktree: \`${t.worktreePath}\`` : '- Git Worktree: (disabled or non-git workspace)',
        t.branch ? `- Assigned Branch: \`${t.branch}\` (from \`${t.baseRef}\`)` : '',
      ]
        .filter(Boolean)
        .join('\n');
      return { content: [{ type: 'text', text }], structuredContent: t };
    }

    case 'list_threads': {
      try {
        const snap = await syncThreads({ ...args, strictScopeChecks: true });
        return {
          content: [{ type: 'text', text: formatThreadsMarkdown(snap) }],
          structuredContent: snap,
        };
      } catch (err) {
        if (err?.code === 'dossier_conflict') {
          const curShaHint = err.currentSha256 ? ` (currentSha256: \`${err.currentSha256}\`)` : '';
          const srcHint = err.conflictSource ? ` [source: ${err.conflictSource}]` : '';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `${err.message}${curShaHint}${srcHint}. Re-read via \`get_dossier\` before retrying.`,
              },
            ],
          };
        }
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }
    }

    case 'manage_task_todos': {
      try {
        const res = await manageTaskTodos({ ...args, callerSource: 'mcp' });
        const action = res.action || String(args.action || '').trim().toLowerCase();
        if (action === 'list') {
          const sources = Array.isArray(res.sources) ? res.sources : [];
          const todos = Array.isArray(res.todos) ? res.todos : [];
          const lines = [
            `Task Todos (\`${res.totalMatched || 0}\` matched across \`${sources.length}\` source(s)${res.hasMore ? ', more available' : ''})`,
          ];
          for (const src of sources) {
            const c = src.counts || {};
            lines.push(
              `- Source **\`${src.localId || src.sourceId}\`** [${src.kind}] (${src.sourceId}): ${c.done || 0}/${c.total || 0} done | sha256: \`${String(src.contentSha256 || '').slice(0, 12)}\``,
            );
          }
          if (todos.length > 0) {
            lines.push('');
            for (const td of todos) {
              const indent = '  '.repeat(Math.max(0, Number(td.depth) || 0));
              const prio = td.priorityTag ? ` [${td.priorityTag}]` : '';
              lines.push(
                `${indent}- [${td.checked ? 'x' : ' '}] ${td.text}${prio} (\`todoId: ${td.todoId}\`, L${td.lineIndex + 1})`,
              );
              for (const nl of td.noteLines || []) {
                lines.push(`${indent}  - ${nl}`);
              }
            }
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        const src = res.source || {};
        const c = src.counts || {};
        const lines = [
          `Updated todos via \`${action}\` on **\`${src.localId || src.sourceId || res.docId || ''}\`** (${c.done || 0}/${c.total || 0} done | sha256: \`${String(res.contentSha256 || '').slice(0, 12)}\`).`,
        ];
        if (Array.isArray(res.touchedTodoIds) && res.touchedTodoIds.length > 0) {
          lines.push(`- Touched todoIds: ${res.touchedTodoIds.map((id) => `\`${id}\``).join(', ')}`);
        }
        if (res.todo && action !== 'delete') {
          lines.push(
            `- Result: [${res.todo.checked ? 'x' : ' '}] ${res.todo.text} (\`todoId: ${res.todo.todoId}\`)`,
          );
        }
        if (Array.isArray(res.deleted) && res.deleted.length > 0) {
          lines.push(
            `- Deleted ${res.deleted.length} item(s): ${res.deleted.map((d) => `"${d.text}"`).join(', ')}`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
      } catch (err) {
        const extraParts = [];
        if (err?.code) extraParts.push(`code: ${err.code}`);
        if (Number.isInteger(err?.failedOpIndex)) extraParts.push(`failedOpIndex: ${err.failedOpIndex}`);
        if (Number.isInteger(err?.childCount)) extraParts.push(`childCount: ${err.childCount}`);
        if (err?.currentSha256) extraParts.push(`currentSha256: ${err.currentSha256}`);
        const detail = extraParts.length > 0 ? ` (${extraParts.join(', ')})` : '';
        return {
          isError: true,
          content: [{ type: 'text', text: `${err.message}${detail}` }],
        };
      }
    }

    case 'get_thread_detail': {
      try {
        const allowUnscoped = String(args.scope || '').trim() === '*';
        const t = await getThreadDetail({
          threadId: args.threadId || '',
          workspacePath: args.workspacePath || '',
          coordinatorId: args.coordinatorId || '',
          conversationId: args.conversationId || '',
          projectId: args.projectId || '',
          requireScope: !allowUnscoped,
        });
        return {
          content: [{ type: 'text', text: JSON.stringify(t, null, 2) }],
          structuredContent: t,
        };
      } catch (err) {
        if (err?.code === 'dossier_conflict') {
          const curShaHint = err.currentSha256 ? ` (currentSha256: \`${err.currentSha256}\`)` : '';
          const srcHint = err.conflictSource ? ` [source: ${err.conflictSource}]` : '';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `${err.message}${curShaHint}${srcHint}. Re-read via \`get_dossier\` before retrying.`,
              },
            ],
          };
        }
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }
    }

    case 'manage_task_todos': {
      try {
        const res = await manageTaskTodos({ ...args, callerSource: 'mcp' });
        const action = res.action || String(args.action || '').trim().toLowerCase();
        if (action === 'list') {
          const sources = Array.isArray(res.sources) ? res.sources : [];
          const todos = Array.isArray(res.todos) ? res.todos : [];
          const lines = [
            `Task Todos (\`${res.totalMatched || 0}\` matched across \`${sources.length}\` source(s)${res.hasMore ? ', more available' : ''})`,
          ];
          for (const src of sources) {
            const c = src.counts || {};
            lines.push(
              `- Source **\`${src.localId || src.sourceId}\`** [${src.kind}] (${src.sourceId}): ${c.done || 0}/${c.total || 0} done | sha256: \`${String(src.contentSha256 || '').slice(0, 12)}\``,
            );
          }
          if (todos.length > 0) {
            lines.push('');
            for (const td of todos) {
              const indent = '  '.repeat(Math.max(0, Number(td.depth) || 0));
              const prio = td.priorityTag ? ` [${td.priorityTag}]` : '';
              lines.push(
                `${indent}- [${td.checked ? 'x' : ' '}] ${td.text}${prio} (\`todoId: ${td.todoId}\`, L${td.lineIndex + 1})`,
              );
              for (const nl of td.noteLines || []) {
                lines.push(`${indent}  - ${nl}`);
              }
            }
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        const src = res.source || {};
        const c = src.counts || {};
        const lines = [
          `Updated todos via \`${action}\` on **\`${src.localId || src.sourceId || res.docId || ''}\`** (${c.done || 0}/${c.total || 0} done | sha256: \`${String(res.contentSha256 || '').slice(0, 12)}\`).`,
        ];
        if (Array.isArray(res.touchedTodoIds) && res.touchedTodoIds.length > 0) {
          lines.push(`- Touched todoIds: ${res.touchedTodoIds.map((id) => `\`${id}\``).join(', ')}`);
        }
        if (res.todo && action !== 'delete') {
          lines.push(
            `- Result: [${res.todo.checked ? 'x' : ' '}] ${res.todo.text} (\`todoId: ${res.todo.todoId}\`)`,
          );
        }
        if (Array.isArray(res.deleted) && res.deleted.length > 0) {
          lines.push(
            `- Deleted ${res.deleted.length} item(s): ${res.deleted.map((d) => `"${d.text}"`).join(', ')}`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
      } catch (err) {
        const extraParts = [];
        if (err?.code) extraParts.push(`code: ${err.code}`);
        if (Number.isInteger(err?.failedOpIndex)) extraParts.push(`failedOpIndex: ${err.failedOpIndex}`);
        if (Number.isInteger(err?.childCount)) extraParts.push(`childCount: ${err.childCount}`);
        if (err?.currentSha256) extraParts.push(`currentSha256: ${err.currentSha256}`);
        const detail = extraParts.length > 0 ? ` (${extraParts.join(', ')})` : '';
        return {
          isError: true,
          content: [{ type: 'text', text: `${err.message}${detail}` }],
        };
      }
    }

    case 'update_project_memory': {
      try {
        const rawTopic = String(args.topic || '').trim();
        const mode = String(
          args.mode || (args.content !== undefined && args.content !== '' ? (rawTopic ? 'replace' : 'append') : 'read'),
        )
          .trim()
          .toLowerCase();
        const result = await updateProjectMemory({
          workspacePath: args.workspacePath || '',
          conversationId: args.conversationId || args.coordinatorId || '',
          coordinatorId: args.coordinatorId || '',
          projectId: args.projectId || '',
          content: args.content !== undefined ? String(args.content) : '',
          mode,
          section: args.section,
          topic: rawTopic,
          title: args.title || '',
          summary: args.summary || '',
          keywords: args.keywords,
          createOnly: Boolean(args.createOnly),
        });

        const budgetNote = result?.budgetWarning ? `\n\n> Thin Index Budget Notice: ${result.budgetWarning}` : '';

        if (mode === 'list') {
          const topics = Array.isArray(result.topics) ? result.topics : [];
          const budget = result.budget || {};
          const lines = [
            `Shared Project Memory Thin Index: \`${result.path || '(unresolved)'}\` (${budget.lineCount || 0} lines, ${budget.byteSize || 0} bytes)`,
          ];
          if (topics.length > 0) {
            lines.push(
              '',
              '| `topic` ID | Topic | Keywords / Paths | Summary | Size |',
              '| :--- | :--- | :--- | :--- | :--- |',
              ...topics.map(
                (t) =>
                  `| \`${t.id}\` | ${String(t.title || t.id).replace(/\|/g, '\\|')} | ${(t.keywords || []).map((k) => `\`${String(k).replace(/\|/g, '\\|')}\``).join(', ')} | ${String(t.summary || '-').replace(/\|/g, '\\|')} | ${t.lineCount || 0}L / ${t.byteSize || 0}B |`,
              ),
            );
          } else {
            lines.push('', 'No topic knowledge files yet (`.agents/memory/<topic>.md`).');
          }
          return {
            content: [{ type: 'text', text: `${lines.join('\n')}${budgetNote}` }],
            structuredContent: result,
          };
        }

        if (mode === 'read') {
          if (rawTopic) {
            const topicRec = result.topic || result;
            const text = topicRec?.exists
              ? `Topic \`${topicRec.id}\` (\`${topicRec.relativePath || topicRec.path}\`)\nTitle: ${topicRec.title}\nKeywords: ${(topicRec.keywords || []).join(', ')}\nSummary: ${topicRec.summary || '-'}\n\n${topicRec.content || ''}`
              : `(Topic "${rawTopic}" does not exist yet at ${topicRec?.path || '.agents/memory/'})`;
            return {
              content: [{ type: 'text', text }],
              structuredContent: result,
            };
          }
          return {
            content: [
              {
                type: 'text',
                text:
                  (result.content ||
                    (result.path
                      ? `(Empty memory at ${result.path})`
                      : '(No project scope resolved; provide workspacePath or coordinatorId/conversationId)')) +
                  budgetNote,
              },
            ],
            structuredContent: result,
          };
        }

        if (mode === 'delete') {
          const text = result.deleted
            ? `Deleted topic \`${result.id}\` (\`${result.path}\`), refreshed thin index table, and synced to active worktrees.${budgetNote}`
            : `Topic \`${result.id}\` did not exist on disk; ensured thin index table is clean and synced to active worktrees.${budgetNote}`;
          return {
            content: [{ type: 'text', text }],
            structuredContent: result,
          };
        }

        if (rawTopic) {
          const tRec = result.topic || {};
          return {
            content: [
              {
                type: 'text',
                text: `Updated topic \`${tRec.id || rawTopic}\` (\`${tRec.relativePath || tRec.path || ''}\`), refreshed thin index table, and synced to active worktrees.${budgetNote}\n\n${tRec.content || ''}`,
              },
            ],
            structuredContent: result,
          };
        }

        return {
          content: [
            {
              type: 'text',
              text: `Updated Shared Project Memory (\`${result.path}\`) and synced to active worktrees.${budgetNote}\n\n${result.content}`,
            },
          ],
          structuredContent: result,
        };
      } catch (err) {
        if (err?.code === 'dossier_conflict') {
          const curShaHint = err.currentSha256 ? ` (currentSha256: \`${err.currentSha256}\`)` : '';
          const srcHint = err.conflictSource ? ` [source: ${err.conflictSource}]` : '';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `${err.message}${curShaHint}${srcHint}. Re-read via \`get_dossier\` before retrying.`,
              },
            ],
          };
        }
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }
    }

    case 'manage_task_todos': {
      try {
        const res = await manageTaskTodos({ ...args, callerSource: 'mcp' });
        const action = res.action || String(args.action || '').trim().toLowerCase();
        if (action === 'list') {
          const sources = Array.isArray(res.sources) ? res.sources : [];
          const todos = Array.isArray(res.todos) ? res.todos : [];
          const lines = [
            `Task Todos (\`${res.totalMatched || 0}\` matched across \`${sources.length}\` source(s)${res.hasMore ? ', more available' : ''})`,
          ];
          for (const src of sources) {
            const c = src.counts || {};
            lines.push(
              `- Source **\`${src.localId || src.sourceId}\`** [${src.kind}] (${src.sourceId}): ${c.done || 0}/${c.total || 0} done | sha256: \`${String(src.contentSha256 || '').slice(0, 12)}\``,
            );
          }
          if (todos.length > 0) {
            lines.push('');
            for (const td of todos) {
              const indent = '  '.repeat(Math.max(0, Number(td.depth) || 0));
              const prio = td.priorityTag ? ` [${td.priorityTag}]` : '';
              lines.push(
                `${indent}- [${td.checked ? 'x' : ' '}] ${td.text}${prio} (\`todoId: ${td.todoId}\`, L${td.lineIndex + 1})`,
              );
              for (const nl of td.noteLines || []) {
                lines.push(`${indent}  - ${nl}`);
              }
            }
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        const src = res.source || {};
        const c = src.counts || {};
        const lines = [
          `Updated todos via \`${action}\` on **\`${src.localId || src.sourceId || res.docId || ''}\`** (${c.done || 0}/${c.total || 0} done | sha256: \`${String(res.contentSha256 || '').slice(0, 12)}\`).`,
        ];
        if (Array.isArray(res.touchedTodoIds) && res.touchedTodoIds.length > 0) {
          lines.push(`- Touched todoIds: ${res.touchedTodoIds.map((id) => `\`${id}\``).join(', ')}`);
        }
        if (res.todo && action !== 'delete') {
          lines.push(
            `- Result: [${res.todo.checked ? 'x' : ' '}] ${res.todo.text} (\`todoId: ${res.todo.todoId}\`)`,
          );
        }
        if (Array.isArray(res.deleted) && res.deleted.length > 0) {
          lines.push(
            `- Deleted ${res.deleted.length} item(s): ${res.deleted.map((d) => `"${d.text}"`).join(', ')}`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
      } catch (err) {
        const extraParts = [];
        if (err?.code) extraParts.push(`code: ${err.code}`);
        if (Number.isInteger(err?.failedOpIndex)) extraParts.push(`failedOpIndex: ${err.failedOpIndex}`);
        if (Number.isInteger(err?.childCount)) extraParts.push(`childCount: ${err.childCount}`);
        if (err?.currentSha256) extraParts.push(`currentSha256: ${err.currentSha256}`);
        const detail = extraParts.length > 0 ? ` (${extraParts.join(', ')})` : '';
        return {
          isError: true,
          content: [{ type: 'text', text: `${err.message}${detail}` }],
        };
      }
    }

    case 'send_thread_message': {
      const allowUnscoped = String(args.scope || '').trim() === '*';
      try {
        const res = await sendThreadMessage({
          ...args,
          requireScope: !allowUnscoped,
        });
        const displayId = getThreadDisplayId(res.thread) || res.thread.threadId;
        const idLabel = `**\`${displayId}\`**`;
        return {
          content: [
            {
              type: 'text',
              text: `Sent follow-up message to ${idLabel} (${res.thread.title}). It is now running in the background; live progress is visible in the right-hand APT panel.`,
            },
          ],
          structuredContent: res,
        };
      } catch (err) {
        const statusCode = Number(err?.statusCode);
        const code = err?.code ? String(err.code) : '';
        const prefix =
          Number.isInteger(statusCode) && statusCode >= 400
            ? `[${statusCode}${code ? ` ${code}` : ''}] `
            : code
              ? `[${code}] `
              : '';
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `${prefix}${err?.message || 'Failed to send follow-up message.'}`,
            },
          ],
          structuredContent: {
            ok: false,
            ...(Number.isInteger(statusCode) && statusCode >= 400 ? { statusCode } : {}),
            ...(code ? { errorCode: code } : {}),
            error: err?.message || 'Failed to send follow-up message.',
          },
        };
      }
    }

    case 'archive_thread': {
      const allowUnscoped = String(args.scope || '').trim() === '*';
      const res = await archiveThread(args.threadId, {
        workspacePath: args.workspacePath || '',
        coordinatorId: args.coordinatorId || '',
        conversationId: args.conversationId || '',
        projectId: args.projectId || '',
        requireScope: !allowUnscoped,
        removeWorktree: args.removeWorktree !== undefined ? Boolean(args.removeWorktree) : true,
        forceWorktree: Boolean(args.forceWorktree),
        deleteBranch: args.deleteBranch !== undefined ? Boolean(args.deleteBranch) : true,
      });
      const removedPath = res.removedWorktreePath || res.thread?.worktreePath || '';
      const branchName = res.deletedBranch || res.thread?.branch || '';
      const displayId = getThreadDisplayId(res.thread) || res.thread?.threadId || '';
      const idLabel = `\`${displayId}\``;
      const convStr = String(res.thread?.conversationId || '');
      const isClaude = res.thread?.engine === 'claude' || convStr.startsWith('claude:');
      const isCodex = !isClaude && (res.thread?.engine === 'codex' || convStr.startsWith('codex:'));
      const threadTitleRef = isClaude
        ? `${res.thread.title} (\`Claude Code\`)`
        : isCodex
          ? `${res.thread.title} (\`Codex CLI\`)`
          : `[${res.thread.title}](conversation://${res.thread.conversationId})`;
      const lines = [
        `Archived thread ${idLabel} (${threadTitleRef}).`,
        `- Worktree removed: \`${res.worktreeRemoved}\`${res.worktreeRemoved && removedPath ? ` (\`${removedPath}\`)` : ''}`,
        `- Branch deleted: \`${res.branchDeleted}\`${res.branchDeleted && branchName ? ` (\`${branchName}\`)` : ''}`,
      ];
      if (res.pruned) {
        lines.push(`- Pruned stale worktree entry (\`${removedPath}\` was already missing on disk).`);
      }
      if (res.skippedReason) {
        lines.push(`- Skipped reason: \`${res.skippedReason}\``);
      }
      if (res.worktreeError) {
        lines.push(`- Worktree notice: ${res.worktreeError}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
    }

    case 'manage_decisions': {
      const action = String(args.action || '').trim().toLowerCase();
      if (!['add', 'list', 'resolve', 'dismiss'].includes(action)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Invalid action "${args.action || ''}". Expected one of: add, list, resolve, dismiss.`,
            },
          ],
        };
      }

      if (action === 'add') {
        const title = String(args.title || '').trim();
        if (!title) {
          return {
            isError: true,
            content: [{ type: 'text', text: '`title` is required when action="add".' }],
          };
        }
        const scope = await resolveProjectScope({
          workspacePath: args.workspacePath || '',
          conversationId: args.conversationId || args.coordinatorId || '',
          coordinatorId: args.coordinatorId || '',
          projectId: args.projectId || '',
        });
        const created = addDecision({
          workspaceKey: scope.scopeKey || '',
          workspacePath: args.workspacePath || scope.baseDir || '',
          projectId: args.projectId || scope.projectId || '',
          coordinatorId: args.coordinatorId || args.conversationId || '',
          conversationId: args.conversationId || '',
          threadId: args.threadId || '',
          title,
          summary: args.summary || '',
          options: args.options,
        });
        const optLabels = (created.options || []).map((o) => `\`${o.label}\` (${o.action})`).join(', ');
        const linkedDisplayId = created.threadLocalId || created.threadId;
        const text = [
          `Pinned Pending Decision **\`${created.id}\`**: ${created.title}`,
          created.threadId ? `- Linked Thread: \`${linkedDisplayId}\`` : '',
          created.summary ? `- Summary: ${created.summary}` : '',
          optLabels ? `- Quick Actions: ${optLabels}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        return { content: [{ type: 'text', text }], structuredContent: created };
      }

      if (action === 'list') {
        const scopeInput = {
          workspacePath: args.workspacePath || '',
          conversationId: args.conversationId || args.coordinatorId || '',
          coordinatorId: args.coordinatorId || '',
          projectId: args.projectId || '',
        };
        // Fast path: resolve known scope synchronously via resolveDecisionScopeSync() when registry.json hits
        // (skipping slow LS RPCs & git spawns while preserving retiredCoordinatorIds & fail-closed checks).
        const scope =
          resolveFastKnownDecisionScopeSync(scopeInput) ||
          (await resolveProjectScope(scopeInput));
        const scopeParams = {
          workspaceKey: scope.scopeKey || '',
          workspacePath: args.workspacePath || scope.baseDir || '',
          projectId: args.projectId || scope.projectId || '',
          coordinatorId: args.coordinatorId || '',
          conversationId: args.conversationId || '',
          includeResolved: Boolean(args.includeResolved),
        };
        const includeAuto = args.includeAuto !== false;
        let items;
        if (args.includeResolved) {
          const explicitAll = listDecisions(scopeParams);
          const autoPending = includeAuto
            ? buildBoardDecisions(scopeParams).filter((d) => d.source === 'auto')
            : [];
          items = [...explicitAll, ...autoPending];
        } else {
          items = includeAuto ? buildBoardDecisions(scopeParams) : listDecisions(scopeParams);
        }
        const lines = items.length
          ? [
              '| ID | Source | Status | Thread | Title |',
              '|---|---|---|---|---|',
              ...items.map(
                (d) =>
                  `| \`${d.id}\` | ${d.source || 'explicit'} | ${d.status || 'pending'} | ${d.threadId ? `\`${d.threadLocalId || d.threadId}\`` : '-'} | ${String(d.title || '').replace(/\|/g, '\\|')} |`,
              ),
            ]
          : ['No pending decisions found for this project scope.'];
        return {
          content: [{ type: 'text', text: lines.join('\n') }],
          structuredContent: { scopeKey: scope.scopeKey || '', decisions: items },
        };
      }

      if (action === 'resolve') {
        const decisionId = String(args.decisionId || '').trim();
        if (!decisionId) {
          return {
            isError: true,
            content: [{ type: 'text', text: '`decisionId` is required when action="resolve".' }],
          };
        }
        const hasScopeArgs = Boolean(
          args.workspacePath || args.coordinatorId || args.conversationId || args.projectId,
        );
        const scope = hasScopeArgs
          ? await resolveProjectScope({
              workspacePath: args.workspacePath || '',
              conversationId: args.conversationId || args.coordinatorId || '',
              coordinatorId: args.coordinatorId || '',
              projectId: args.projectId || '',
            })
          : null;
        const updated = resolveDecision({
          decisionId,
          optionId: args.optionId || '',
          optionLabel: args.optionLabel || '',
          coordinatorId: args.coordinatorId || '',
          conversationId: args.conversationId || '',
          workspacePath: args.workspacePath || scope?.baseDir || '',
          projectId: args.projectId || scope?.projectId || '',
          expectedScopeKey: scope?.scopeKey || '',
        });
        const text = `Resolved decision \`${updated.id}\` (${updated.title})${updated.resolvedOptionLabel ? ` — chosen: **${updated.resolvedOptionLabel}**` : ''}.`;
        return { content: [{ type: 'text', text }], structuredContent: updated };
      }

      // action === 'dismiss'
      const decisionId = String(args.decisionId || '').trim();
      if (!decisionId && !args.threadId) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: '`decisionId` (or `threadId`) is required when action="dismiss".',
            },
          ],
        };
      }
      const hasDismissScopeArgs = Boolean(
        args.workspacePath || args.coordinatorId || args.conversationId || args.projectId,
      );
      const dismissScope = hasDismissScopeArgs
        ? await resolveProjectScope({
            workspacePath: args.workspacePath || '',
            conversationId: args.conversationId || args.coordinatorId || '',
            coordinatorId: args.coordinatorId || '',
            projectId: args.projectId || '',
          })
        : null;
      const dismissScopeOpts = {
        workspaceKey: dismissScope?.scopeKey || '',
        workspacePath: args.workspacePath || dismissScope?.baseDir || '',
        projectId: args.projectId || dismissScope?.projectId || '',
        coordinatorId: args.coordinatorId || '',
        conversationId: args.conversationId || '',
        dismissedBy: 'mcp_dismiss',
        ...(args.optionId ? { optionId: args.optionId } : {}),
        ...(args.optionLabel ? { optionLabel: args.optionLabel } : {}),
      };
      const dismissed = dismissDecision(
        decisionId || { threadId: args.threadId },
        dismissScopeOpts,
      );
      const dismissedLabel =
        dismissed.decisionId ||
        (dismissed.threadLocalId
          ? `${dismissed.threadLocalId}${dismissed.autoKind && dismissed.autoKind !== '*' ? `:${dismissed.autoKind}` : ''}`
          : dismissed.key || decisionId);
      const text = `Dismissed decision \`${dismissedLabel}\`.`;
      return { content: [{ type: 'text', text }], structuredContent: dismissed };
    }

    case 'manage_tasks': {
      try {
        const isDossierUpdate = String(args.action || '').trim().toLowerCase() === 'update_dossier';
        const res = await manageTasks({
          ...args,
          ...(isDossierUpdate ? { callerSource: 'mcp' } : {}),
        });
        const action = res.action || String(args.action || '').trim().toLowerCase();
        if (action === 'list') {
          const tasks = Array.isArray(res.tasks) ? res.tasks : [];
          if (!tasks.length) {
            return {
              content: [
                {
                  type: 'text',
                  text: `No tasks found for this project scope (archived tasks: ${res.archivedTasksCount || 0}).`,
                },
              ],
              structuredContent: res,
            };
          }
          const hasAnyLabels = tasks.some(
            (task) => Array.isArray(task.labels) && task.labels.length > 0,
          );
          const formatLabelsCell = (labels) =>
            Array.isArray(labels) && labels.length > 0
              ? labels
                  .map((l) => `\`${String(l).replace(/\|/g, '\\|').replace(/`/g, '')}\``)
                  .join(', ')
              : '-';
          const lines = hasAnyLabels
            ? [
                '| ID | Status | Issue | Labels | Threads (Run/Wait/Idle/Arch) | Title |',
                '|---|---|---|---|---|---|',
              ]
            : [
                '| ID | Status | Issue | Threads (Run/Wait/Idle/Arch) | Title |',
                '|---|---|---|---|---|',
              ];
          for (const task of tasks) {
            const c = task.counts || {};
            const issueCell = task.issueRef ? `\`${String(task.issueRef).replace(/\|/g, '\\|')}\`` : '-';
            const countsCell = `${c.running || 0}/${c.waiting || 0}/${c.idle || 0}/${c.archived || 0}`;
            const titleCell = String(task.title || '').replace(/\|/g, '\\|');
            if (hasAnyLabels) {
              const labelsCell = formatLabelsCell(task.labels);
              lines.push(
                `| \`${task.localId}\` | ${task.status} | ${issueCell} | ${labelsCell} | ${countsCell} | ${titleCell} |`,
              );
            } else {
              lines.push(
                `| \`${task.localId}\` | ${task.status} | ${issueCell} | ${countsCell} | ${titleCell} |`,
              );
            }
          }
          if (args.includeThreads) {
            for (const task of tasks) {
              if (Array.isArray(task.threads) && task.threads.length > 0) {
                lines.push(
                  '',
                  `**${task.localId}** threads: ${task.threads
                    .map((th) => `\`${th.localId || th.threadId}\` (${th.archived ? 'ARCHIVED' : th.bucket || th.runState || 'idle'})`)
                    .join(', ')}`,
                );
              }
            }
          }
          if (res.archivedTasksCount > 0 && !args.includeArchived) {
            lines.push('', `_${res.archivedTasksCount} archived task(s) hidden (pass \`includeArchived: true\` to view)._`);
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'create') {
          const t = res.task;
          const labelsLine =
            Array.isArray(t.labels) && t.labels.length > 0
              ? `- Labels: ${t.labels.map((l) => `\`${String(l).replace(/`/g, '')}\``).join(', ')}`
              : '';
          const lines = [
            `Created task **\`${t.localId}\`**: ${t.title} (status: \`${t.status}\`)`,
            t.issueRef ? `- Issue: \`${t.issueRef}\`` : '',
            labelsLine,
            t.summary ? `- Summary: ${t.summary}` : '',
            res.linkedThreadIds?.length ? `- Linked threads: ${res.linkedThreadIds.length}` : '',
          ].filter(Boolean);
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'update') {
          const t = res.task;
          const labelsLine =
            Array.isArray(t.labels) && t.labels.length > 0
              ? `- Labels: ${t.labels.map((l) => `\`${String(l).replace(/`/g, '')}\``).join(', ')}`
              : '';
          const lines = [
            `Updated task **\`${t.localId}\`**: ${t.title} (status: \`${t.status}\`)`,
            t.issueRef ? `- Issue: \`${t.issueRef}\`` : '',
            labelsLine,
            t.summary ? `- Summary: ${t.summary}` : '',
          ].filter(Boolean);
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'link_thread') {
          const t = res.task;
          const linkedLabel = (res.linkedThreadLocalIds || []).map((id) => `\`${id}\``).join(', ');
          const lines = [`Linked ${linkedLabel} to task **\`${t.localId}\`** (${t.title}).`];
          if (Array.isArray(res.reassigned) && res.reassigned.length > 0) {
            lines.push(
              `- Reassigned from: ${res.reassigned
                .map((r) => `\`${r.localId}\` (was \`${r.previousTaskLocalId || r.previousTaskId}\`)`)
                .join(', ')}`,
            );
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'unlink_thread') {
          const unlinkedLabel = (res.unlinkedThreadLocalIds || []).map((id) => `\`${id}\``).join(', ');
          const text = res.task
            ? `Unlinked ${unlinkedLabel} from task **\`${res.task.localId}\`** (${res.task.title}).`
            : `Unlinked ${unlinkedLabel}.`;
          return { content: [{ type: 'text', text }], structuredContent: res };
        }

        if (action === 'complete') {
          const t = res.task;
          const lines = [`Completed task **\`${t.localId}\`**: ${t.title}.`];
          if (t.summary) lines.push(`- Summary: ${t.summary}`);
          if (Array.isArray(res.remainingActiveThreads) && res.remainingActiveThreads.length > 0) {
            lines.push(
              `- Notice: ${res.remainingActiveThreads.length} active thread(s) remain unarchived: ${res.remainingActiveThreads
                .map((th) => `\`${th.localId}\``)
                .join(', ')}.`,
            );
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'get_dossier') {
          const t = res.task;
          const d = res.dossier || {};
          const lines = [
            `Task Dossier **\`${t.localId}\`**: ${t.title} (status: \`${t.status}\`)`,
            `- File: \`${d.briefPath || d.defaultBriefPath || ''}\` (${d.exists ? `${d.byteSize} bytes` : 'not initialized'})${d.contentSha256 ? ` | sha256: \`${d.contentSha256.slice(0, 12)}\`` : ''}${d.section ? ` | section: \`${d.section}\`` : ''}`,
            d.roadmapSummary
              ? `- Roadmap: ${d.roadmapSummary.done}/${d.roadmapSummary.total}${d.roadmapSummary.nextTodo ? ` (next: ${d.roadmapSummary.nextTodo})` : ''}`
              : '',
            Array.isArray(d.sections) && d.sections.length > 0
              ? `- Sections: ${d.sections.map((s) => `\`${s.key || s.heading}\`(L${s.startLine}-${s.endLine})`).join(', ')}`
              : '',
            Array.isArray(d.docs) && d.docs.length > 0
              ? `- Linked docs: ${d.docs.map((doc) => `\`${doc.label || doc.target}\``).join(', ')}`
              : '',
            Array.isArray(res.timeline)
              ? `- Linked threads: ${res.timeline.length}${res.counts?.total > res.timeline.length ? ` of ${res.counts.total}` : ''}`
              : '',
            d.exists && d.content ? `\n---\n\n${d.content}` : '',
          ].filter(Boolean);
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'update_dossier') {
          const t = res.task;
          const d = res.dossier || {};
          if (res.stagedForReview || res.status === 'pending_review') {
            const lines = [
              `Staged full dossier update for task **\`${t.localId}\`** for manual diff review in View D (\`${d.briefPath || ''}\` was NOT overwritten because \`requireReview\` is enabled).`,
              res.pendingReview?.candidateSha256
                ? `- Candidate SHA-256: \`${res.pendingReview.candidateSha256.slice(0, 16)}\` (${res.pendingReview.candidateBytes || 0} bytes)`
                : '',
              `- Ask the user to review the Diff in View D (Task Dossier Overview) and click Confirm Overwrite or Discard Draft.`,
            ].filter(Boolean);
            return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
          }
          if (res.noChange || res.status === 'ok') {
            const lines = [
              `No dossier changes needed for task **\`${t.localId}\`** (candidate matches current file \`${d.briefPath || ''}\`).`,
              res.pendingReview?.status === 'pending_review'
                ? `- Existing pending review draft (\`${String(res.pendingReview.candidateSha256 || '').slice(0, 16)}\`) in View D remains preserved.`
                : '',
            ].filter(Boolean);
            return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
          }
          const lines = [
            `Updated dossier for task **\`${t.localId}\`** (section: \`${res.section}\`, mode: \`${res.mode}\`).`,
            `- File: \`${d.briefPath || ''}\` (${d.byteSize || 0} bytes)`,
            d.roadmapSummary
              ? `- Roadmap: ${d.roadmapSummary.done}/${d.roadmapSummary.total}${d.roadmapSummary.nextTodo ? ` (next: ${d.roadmapSummary.nextTodo})` : ''}`
              : '',
          ].filter(Boolean);
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        if (action === 'attach_doc') {
          const t = res.task;
          const doc = res.doc || {};
          const text = res.deduplicated
            ? `Document \`${doc.target}\` (${doc.id}) is already attached to task **\`${t.localId}\`**.`
            : `Attached ${doc.kind} \`${doc.target}\` (${doc.id}) to task **\`${t.localId}\`**.`;
          return { content: [{ type: 'text', text }], structuredContent: res };
        }

        if (action === 'detach_doc') {
          const t = res.task;
          const doc = res.detachedDoc || {};
          const text = `Detached document \`${doc.id || ''}\` (${doc.target || ''}) from task **\`${t.localId}\`**.`;
          return { content: [{ type: 'text', text }], structuredContent: res };
        }

        // archive
        const t = res.task;
        const lines = [
          `Archived task **\`${t.localId}\`**: ${t.title} (linked thread Worktrees were NOT modified).`,
        ];
        if (t.summary) lines.push(`- Summary: ${t.summary}`);
        if (Array.isArray(res.remainingActiveThreads) && res.remainingActiveThreads.length > 0) {
          lines.push(
            `- Remaining unarchived threads (archive individually via \`archive_thread\`): ${res.remainingActiveThreads
              .map(
                (th) =>
                  `\`${th.localId}\`${th.hasWorktree ? ` (worktree: \`${th.branch || th.worktreePath}\`)` : ''}`,
              )
              .join(', ')}.`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
      } catch (err) {
        if (err?.code === 'dossier_refresh_running') {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `当前任务正在执行后台 AI 档案刷新，请等待完成后再提交总控覆盖（${err.message || 'dossier_refresh_running'}）。`,
              },
            ],
          };
        }
        if (err?.code === 'dossier_conflict') {
          const curShaHint = err.currentSha256 ? ` (currentSha256: \`${err.currentSha256}\`)` : '';
          const srcHint = err.conflictSource ? ` [source: ${err.conflictSource}]` : '';
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `${err.message}${curShaHint}${srcHint}. Re-read via \`get_dossier\` before retrying.`,
              },
            ],
          };
        }
        return {
          isError: true,
          content: [{ type: 'text', text: err.message }],
        };
      }
    }

    case 'manage_task_todos': {
      try {
        const res = await manageTaskTodos({ ...args, callerSource: 'mcp' });
        const action = res.action || String(args.action || '').trim().toLowerCase();
        if (action === 'list') {
          const sources = Array.isArray(res.sources) ? res.sources : [];
          const todos = Array.isArray(res.todos) ? res.todos : [];
          const lines = [
            `Task Todos (\`${res.totalMatched || 0}\` matched across \`${sources.length}\` source(s)${res.hasMore ? ', more available' : ''})`,
          ];
          for (const src of sources) {
            const c = src.counts || {};
            lines.push(
              `- Source **\`${src.localId || src.sourceId}\`** [${src.kind}] (${src.sourceId}): ${c.done || 0}/${c.total || 0} done | sha256: \`${String(src.contentSha256 || '').slice(0, 12)}\``,
            );
          }
          if (todos.length > 0) {
            lines.push('');
            for (const td of todos) {
              const indent = '  '.repeat(Math.max(0, Number(td.depth) || 0));
              const prio = td.priorityTag ? ` [${td.priorityTag}]` : '';
              lines.push(
                `${indent}- [${td.checked ? 'x' : ' '}] ${td.text}${prio} (\`todoId: ${td.todoId}\`, L${td.lineIndex + 1})`,
              );
              for (const nl of td.noteLines || []) {
                lines.push(`${indent}  - ${nl}`);
              }
            }
          }
          return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
        }

        const src = res.source || {};
        const c = src.counts || {};
        const lines = [
          `Updated todos via \`${action}\` on **\`${src.localId || src.sourceId || res.docId || ''}\`** (${c.done || 0}/${c.total || 0} done | sha256: \`${String(res.contentSha256 || '').slice(0, 12)}\`).`,
        ];
        if (Array.isArray(res.touchedTodoIds) && res.touchedTodoIds.length > 0) {
          lines.push(`- Touched todoIds: ${res.touchedTodoIds.map((id) => `\`${id}\``).join(', ')}`);
        }
        if (res.todo && action !== 'delete') {
          lines.push(
            `- Result: [${res.todo.checked ? 'x' : ' '}] ${res.todo.text} (\`todoId: ${res.todo.todoId}\`)`,
          );
        }
        if (Array.isArray(res.deleted) && res.deleted.length > 0) {
          lines.push(
            `- Deleted ${res.deleted.length} item(s): ${res.deleted.map((d) => `"${d.text}"`).join(', ')}`,
          );
        }
        return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: res };
      } catch (err) {
        const extraParts = [];
        if (err?.code) extraParts.push(`code: ${err.code}`);
        if (Number.isInteger(err?.failedOpIndex)) extraParts.push(`failedOpIndex: ${err.failedOpIndex}`);
        if (Number.isInteger(err?.childCount)) extraParts.push(`childCount: ${err.childCount}`);
        if (err?.currentSha256) extraParts.push(`currentSha256: ${err.currentSha256}`);
        const detail = extraParts.length > 0 ? ` (${extraParts.join(', ')})` : '';
        return {
          isError: true,
          content: [{ type: 'text', text: `${err.message}${detail}` }],
        };
      }
    }

    default:
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      };
  }
}

function appendNoticeToToolResult(result, noticeText, structuredPatch = {}) {
  const prevContent = Array.isArray(result.content) ? result.content : [];
  const nextContent = prevContent.length
    ? prevContent.map((item, idx) =>
        idx === prevContent.length - 1 && item?.type === 'text'
          ? { ...item, text: `${item.text}\n\n${noticeText}` }
          : item,
      )
    : [{ type: 'text', text: noticeText }];
  if (prevContent.length > 0 && prevContent[prevContent.length - 1]?.type !== 'text') {
    nextContent.push({ type: 'text', text: noticeText });
  }
  const nextStructured =
    result.structuredContent &&
    typeof result.structuredContent === 'object' &&
    !Array.isArray(result.structuredContent)
      ? {
          ...result.structuredContent,
          ...structuredPatch,
        }
      : result.structuredContent;
  return {
    ...result,
    content: nextContent,
    ...(nextStructured !== undefined ? { structuredContent: nextStructured } : {}),
  };
}

function formatMcpDriftNotice(drift) {
  const versionPart =
    drift.startedVersion && drift.diskVersion && drift.startedVersion !== drift.diskVersion
      ? `started v${drift.startedVersion} -> disk v${drift.diskVersion}`
      : drift.diskVersion
        ? `v${drift.diskVersion}`
        : 'disk files updated';
  const filesPreview = formatChangedFilesPreview(drift.changedFiles, 3);
  const filesPart = filesPreview ? `; changed: ${filesPreview}` : '';
  const pluginId = readInstalledPluginMeta().name || 'apt';
  return (
    `> **Plugin Version Drift — Reload Required**: This MCP coordinator process is running cached startup code (${versionPart}${filesPart}). ` +
    'Cached `dispatchThread()` / `buildWorkerPrompt()` logic may still be active. ' +
    `Toggle \`${pluginId}\` off and back on in Plugin Manager or reload the Antigravity window to apply the update.`
  );
}

function maybeAttachDriftNotice(toolName, result) {
  if (!result || result.isError || !DRIFT_NOTICE_TOOLS.has(toolName)) {
    return result;
  }
  const drift = driftMonitor.check();
  if (!drift.drifted) {
    lastNotifiedDriftFingerprint = '';
    return result;
  }
  if (drift.diskFingerprint === lastNotifiedDriftFingerprint) {
    return result;
  }
  lastNotifiedDriftFingerprint = drift.diskFingerprint;
  const noticeText = formatMcpDriftNotice(drift);
  return appendNoticeToToolResult(result, noticeText, {
    pluginDriftNotice: {
      drifted: true,
      startedVersion: drift.startedVersion,
      diskVersion: drift.diskVersion,
      driftReason: drift.driftReason,
      changedFiles: drift.changedFiles,
      driftSummary: drift.driftSummary,
      diskFingerprint: drift.diskFingerprint,
      message: noticeText,
    },
  });
}

function formatMcpInstallConflictNotice(guard) {
  const conflictsText = (guard.conflicts || [])
    .map((c) => `\`${c.dirPath}\` (enabled=${c.enabled === null ? 'unknown' : String(c.enabled)})`)
    .join(', ');
  const cmdHint = guard.conflicts?.[0]?.removeCommand
    ? ` Manual removal command: \`${guard.conflicts[0].removeCommand}\`.`
    : '';
  return (
    `> **Duplicate Plugin Install Detected (${guard.severity})**: Running from \`${guard.currentPluginRoot}\`, conflicting install found at ${conflictsText}.${cmdHint} ` +
    'Remove the duplicate plugin folder manually and reload the Antigravity window.'
  );
}

function maybeAttachInstallConflictNotice(toolName, result) {
  if (!result || result.isError || !DRIFT_NOTICE_TOOLS.has(toolName)) {
    return result;
  }
  let guard = null;
  try {
    guard = inspectPluginInstallGuard({ pluginRoot: PLUGIN_ROOT });
  } catch {
    return result;
  }
  if (!guard?.hasConflict) {
    lastNotifiedConflictFingerprint = '';
    return result;
  }
  if (guard.fingerprint && guard.fingerprint === lastNotifiedConflictFingerprint) {
    return result;
  }
  lastNotifiedConflictFingerprint = guard.fingerprint;
  const noticeText = formatMcpInstallConflictNotice(guard);
  return appendNoticeToToolResult(result, noticeText, {
    installConflictNotice: {
      hasConflict: true,
      status: guard.status,
      severity: guard.severity,
      fingerprint: guard.fingerprint,
      conflicts: (guard.conflicts || []).map((c) => ({
        dirName: c.dirName,
        dirPath: c.dirPath,
        manifestName: c.manifestName,
        enabled: c.enabled,
        removeCommand: c.removeCommand,
      })),
      message: noticeText,
    },
  });
}

function sendJson(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function dispatchRpc(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Notifications have no id
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      const requested = params?.protocolVersion || '2024-11-05';
      const protocolVersion = ['2025-03-26', '2024-11-05'].includes(requested)
        ? requested
        : '2024-11-05';
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const rawResult = await executeTrackedToolCall(params?.name, params?.arguments || {});
      const withDrift = maybeAttachDriftNotice(params?.name, rawResult);
      const toolResult = maybeAttachInstallConflictNotice(params?.name, withDrift);
      sendJson({ jsonrpc: '2.0', id, result: toolResult });
      return;
    }

    sendJson({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJson({
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [{ type: 'text', text: `Error: ${err.message}` }],
      },
    });
  }
}

// Stdio reader supporting standard MCP newline-delimited JSON (preserves request ordering)
let buffer = '';
let rpcQueue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line || line.startsWith('Content-Length:')) continue;
    try {
      const parsed = JSON.parse(line);
      rpcQueue = rpcQueue.then(() => dispatchRpc(parsed));
    } catch (err) {
      process.stderr.write(`[apt mcp] parse error: ${err.message}\n`);
    }
  }
});

const scheduleStdinSnapshotCleanup = () => {
  rpcQueue = rpcQueue.then(
    () => cleanupMcpRuntimeSnapshot(),
    () => cleanupMcpRuntimeSnapshot(),
  );
};
process.stdin.once('end', scheduleStdinSnapshotCleanup);
process.stdin.once('close', scheduleStdinSnapshotCleanup);
