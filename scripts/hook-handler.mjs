import {
  closeStoreDb,
  openStoreDb,
  openStoreDbIfExists,
  queryActiveThreadsByCoordinator,
  queryCoordinatorByConversationId,
  queryCoordinatorByScope,
  queryTasksByKeys,
  queryThreadByConversationId,
  runInWriteTransaction,
  updateCoordinatorStepCount,
  updateThreadFieldsOptimistic,
  upsertCoordinator,
  upsertRetiredCoordinatorNotice,
} from '../lib/db.mjs';
import { getAppDataDir, resolveLsEndpoint } from '../lib/ls-client.mjs';
import { readMigrationMarker } from '../lib/migration.mjs';
import {
  clearManualCancelFieldsInRecord,
  finalizeTaskDossierRefreshThread,
  findRetiredCoordinatorOwner,
  getTaskDisplayId,
  getThreadDisplayId,
  getThreadEngineType,
  hasNewUserTurnAfterCancel,
  initCoordinator,
  inspectWorktreeGit,
  isSameScopeKey,
  isTaskDossierRefreshThread,
  syncCompletionToCoordinator,
} from '../lib/store.mjs';
import {
  extractCodexThreadCompletion,
  getCodexEventsPath,
} from '../lib/engines/codex-events.mjs';
import { extractThreadCompletion } from '../lib/transcript.mjs';
import { consumePendingWatchdogAlertsForPreInvocation } from '../lib/watchdog.mjs';

const DIRECTIVE_VERSION = 20;
const LEADING_SLASH_COORD_RE = /^\s*\/coord(?=$|[\s:：，,。!?！？])/i;

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

function extractDirectUserMessage(rawInput) {
  const s = String(rawInput || '');
  if (!s) return '';
  const reqMatches = [...s.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (reqMatches.length > 0) {
    return reqMatches[reqMatches.length - 1][1].trim();
  }
  return s
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .trim();
}

function buildCoordinatorDirective(coord) {
  const repo = coord.repoRoot || coord.workspacePath || '';
  const cid = coord.conversationId || '';
  const scopeLabel = repo || coord.title || coord.key || 'Current Project';
  const hasRepo = Boolean(repo);
  return [
    `[Project Coordinator Standing Protocol — Bound Scope: ${scopeLabel}]`,
    'This conversation is permanently bound as the ongoing Project Coordinator. Even when subsequent user messages omit the `/coord` prefix, you MUST continue operating strictly in Coordinator mode (always reply to the user in the language they use):',
    '1. **NEVER call `invoke_subagent` (e.g. `research` / `self`) or `run_workflow`** for project tasks — ephemeral subagents do not appear on the APT board! Likewise, do NOT read large source files or edit application code directly inside this Coordinator session.',
    '2. **Dispatch EVERY new task as a Project Thread**: Whether the user asks for code changes, bug fixes, or a read-only code/logic investigation, call `call_mcp_tool` with `ServerName: "apt_coordinator"`, `ToolName: "dispatch_thread"` to create a tracked project-local `thr-NNN` thread:',
    `   - **Read-only investigation / logic check / non-repo project task**: Pass \`createWorktree: false\`, \`coordinatorId: ${JSON.stringify(cid)}\`, \`workspacePath: ${JSON.stringify(repo)}\` (starts instantly with zero Git worktree copy overhead while creating a tracked \`thr-NNN\` card on the APT board; omit \`model\` by default so the user's Settings default applies, and pass \`model\` only when explicitly requested).`,
    `   - **Code review / cross-review**: Pass \`createWorktree: false\`, \`threadType: "review"\`, \`coordinatorId: ${JSON.stringify(cid)}\`, \`workspacePath: ${JSON.stringify(repo)}\` (omit \`model\` by default so the user's configured Review default model in Settings applies automatically; pass \`model\` only when explicitly requested).`,
    hasRepo
      ? `   - **Code changes / scripts / bug fixes**: Pass \`createWorktree: true\`, \`coordinatorId: ${JSON.stringify(cid)}\`, \`workspacePath: ${JSON.stringify(repo)}\` (automatically creates an isolated Git worktree and branch; omit \`model\` by default so the user's Settings default applies).`
      : `   - **Note**: No local Git repository is bound to this scope; keep \`createWorktree: false\` and always pass \`coordinatorId: ${JSON.stringify(cid)}\`.`,
    '   - **Match the user\'s language**: Write `title` and `taskPrompt` in the user\'s active conversation language (e.g. Chinese when the user speaks Chinese, English when the user speaks English), and instruct the Worker Thread to write its analysis and final summary in that same language.',
    '3. **Format `[THREAD_COMPLETION_SYNC]` callbacks as segmented summary cards**: When a background worker thread finishes, the system delivers a `[THREAD_COMPLETION_SYNC]` message to this session. Keep multiple callbacks cleanly separated by following this exact card layout (localized to the user\'s language):',
    '   - **Blockquote header banner**: `> **✅ [thr-NNN] <Task Title> — Completed** ([View Thread](conversation://<threadConvId>))`',
    '   - **3–5 concise takeaway bullets**: Summarize only root cause, key changes/findings, and any decision needed from the user. Do NOT dump long logs or large tables into the Coordinator session.',
    `   - **Trailing divider**: End the card with \`---\` (and if reusable project conventions emerged, curate Shared Project Memory via \`update_project_memory\` passing \`coordinatorId: ${JSON.stringify(cid)}\`, \`workspacePath: ${JSON.stringify(repo)}\`: keep \`.agents/rules/project-memory.md\` as a thin index \`<= 60\` lines, store module-specific details in \`.agents/memory/<topic>.md\` using \`topic\`, and when conventions change or bloat appears, call \`mode: "read"\` first then consolidate via \`mode: "replace"\` or split into topics rather than endlessly appending).`,
    '   - If a callback duplicates an already-reported conclusion, acknowledge briefly in one line or stay concise without exposing internal dedup metadata. **NEVER call `dispatch_thread` again in response to a completion sync!**',
    `4. **Thread management & archiving policy**: To check thread status, steer an existing thread, or archive finished work, call \`list_threads\`, \`get_thread_detail\`, \`send_thread_message\`, or \`archive_thread\` — ALWAYS pass \`coordinatorId: ${JSON.stringify(cid)}\` and \`workspacePath: ${JSON.stringify(repo)}\` on every call so strict fail-closed cross-project isolation and project-local \`thr-NNN\` (plus legacy \`#N\`) lookup are enforced (single-thread calls without scope are rejected fail-closed). Follow strict mode-based archiving rules once a Worker Thread has completed and been reported: (a) **Read-only investigation / check threads (\`createWorktree: false\`)**: you may **autonomously decide** to call \`archive_thread\` directly after reporting results without asking the user each time; (b) **Feature development / code-change Worktree threads (\`createWorktree: true\`)**: do **NOT** auto-archive before user acceptance (even after changes are merged into a branch, keep the thread open for verification or follow-up iterations); however, **once the user confirms acceptance / sign-off** (e.g. "looks good", "ok", "accepted" / "ok了", "没问题", "验收通过") or explicitly requests archiving, **automatically call \`archive_thread\` directly** without waiting for a separate "archive" command.`,
    `5. **Pending Decisions board (\`manage_decisions\`)**: Not limited to Worker Thread completion callbacks — whenever ANY reply from you asks the user to make a call or answer a binary/multi-choice/confirmation question (including everyday planning discussions, architecture/design trade-offs, whether to open an Issue first vs. implement directly, scheduling/priority choices, whether to merge a branch, whether to release, or whether to archive/clean up), you MUST synchronously call \`manage_decisions\` with \`action: "add"\`, \`coordinatorId: ${JSON.stringify(cid)}\`, \`workspacePath: ${JSON.stringify(repo)}\`, optional \`threadId\`, concise \`title\`, optional \`summary\`, and 1–3 quick-action \`options\` (\`send_coordinator\` / \`archive_thread\` / \`dismiss\`) so it pins in the right-hand **Pending Decisions** panel (users can also submit custom instructions directly on any card). Whenever the user replies directly in chat to decide, promptly call \`manage_decisions\` with \`action: "resolve"\` and \`decisionId\` to clear it so resolved items never linger on the board.`,
    `6. **Task list organization (\`manage_tasks\`)**: For multi-thread workflows (>= 2 collaborating threads such as research -> implementation -> review -> integration) or when tracking an explicit GitHub Issue / feature module / complex investigation, create a project-scoped \`tsk-NNN\` task first via \`manage_tasks\` (\`action: "create"\`, \`coordinatorId: ${JSON.stringify(cid)}\`, \`workspacePath: ${JSON.stringify(repo)}\`, \`title\`, optional \`issueRef\` / \`summary\`) and pass \`taskId: "tsk-NNN"\` in \`dispatch_thread\` (or link/filter via \`manage_tasks\` \`link_thread\` / \`unlink_thread\` and \`list_threads\` \`taskId\`). For one-off read-only queries or simple single-thread checks, call \`dispatch_thread\` directly without extra ceremony. Update \`summary\` at milestones, call \`manage_tasks\` (\`action: "complete"\`) once deliverables merge, and call \`manage_tasks\` (\`action: "archive"\`) after threads are properly archived via \`archive_thread\` (archiving a task never deletes unmerged or dirty Worktrees).`,
  ].join('\n');
}

function buildRetiredCoordinatorNotice(coord) {
  const newCid = String(coord?.conversationId || '').trim();
  const scopeLabel = coord?.repoRoot || coord?.workspacePath || coord?.title || coord?.key || 'Current Project';
  const newLink = newCid ? `conversation://${newCid}` : '(new Coordinator session)';
  return [
    `[Project Coordinator Retired — Scope: ${scopeLabel}]`,
    `This conversation is NO LONGER the active Project Coordinator. Project coordination has been switched to the new Coordinator session: ${newLink}.`,
    'Do NOT call `dispatch_thread`, update shared coordination state, or operate on active project threads from this retired session using stale coordinator IDs from earlier conversation history.',
    `Please concisely inform the user that project coordination has moved to [New Coordinator](${newLink}) and direct any new orchestration requests there.`,
  ].join('\n');
}

async function main() {
  resolveLsEndpoint();
  const eventArg = process.argv[2] || '';
  const raw = await readStdin();
  let input = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }

  const event = input.hookEventName || eventArg;
  const convId = input.conversationId || '';
  if (!convId) {
    if (event === 'Stop') process.stdout.write('{"decision":"stop"}\n');
    else if (event === 'PreToolUse') process.stdout.write('{"decision":"allow"}\n');
    else process.stdout.write('{}\n');
    return;
  }

  try {
    let db = openStoreDbIfExists();

    if (event === 'PreToolUse') {
      const coord = db ? queryCoordinatorByConversationId(db, convId)?.coordinator || null : null;
      if (!coord) {
        process.stdout.write('{"decision":"allow"}\n');
        return;
      }

      const toolName = input?.toolCall?.name || '';
      const subType = input?.toolCall?.args?.TypeName || '';
      if (
        (toolName === 'invoke_subagent' && subType !== 'browser' && subType !== 'image-generator') ||
        toolName === 'run_workflow'
      ) {
        const repo = coord.repoRoot || coord.workspacePath || '';
        const cid = coord.conversationId || '';
        process.stdout.write(
          `${JSON.stringify({
            decision: 'deny',
            reason:
              `This conversation is bound as the Project Coordinator; do not use ${toolName} to delegate project tasks (ephemeral subagents are invisible on the APT board). ` +
              `Instead, call call_mcp_tool with ServerName="apt_coordinator", ToolName="dispatch_thread" to create a tracked thr-NNN thread ` +
              `(pass createWorktree: false, coordinatorId: ${JSON.stringify(cid)}, workspacePath: ${JSON.stringify(repo)} for read-only checks, or createWorktree: true for Git repository code changes).`,
          })}\n`,
        );
        return;
      }

      process.stdout.write('{"decision":"allow"}\n');
      return;
    }

    if (event === 'Stop') {
      const thread = db ? queryThreadByConversationId(db, convId, { includeTaskPrompt: false }) : null;
      if (thread && !thread.archived) {
        if (isTaskDossierRefreshThread(thread)) {
          const reason = String(input.terminationReason || 'NO_TOOL_CALL');
          const isUserCanceled =
            reason === 'USER_CANCELED' || /cancel|abort|interrupt/i.test(reason);
          if (isUserCanceled && !thread.canceledAt) {
            const canceledAt = new Date().toISOString();
            updateThreadFieldsOptimistic(
              db,
              thread.threadId,
              (freshT) => {
                if (freshT.archived) return null;
                freshT.runState = 'RUN_STATE_IDLE';
                freshT.hasPendingBgTask = false;
                freshT.activeTool = '';
                freshT.activeToolObj = null;
                freshT.bucket = 'idle';
                freshT.waitingReason = '';
                if (!freshT.canceledAt) freshT.canceledAt = canceledAt;
                if (!freshT.updatedAt || canceledAt > freshT.updatedAt) {
                  freshT.updatedAt = canceledAt;
                }
                return freshT;
              },
              { nowIso: canceledAt },
            );
          }
          try {
            await finalizeTaskDossierRefreshThread({
              threadId: thread.threadId,
              transcriptPath: input.transcriptPath || '',
              canceled: isUserCanceled || Boolean(thread.canceledAt),
            });
          } catch {
            // Non-fatal: GET /api/task_dossier probe or syncSingleThreadRecord can recover
          }
          process.stdout.write('{"decision":"stop"}\n');
          return;
        }
        const reason = String(input.terminationReason || 'NO_TOOL_CALL');
        const isUserCanceled =
          reason === 'USER_CANCELED' || /cancel|abort|interrupt/i.test(reason);
        const stopCompPre = extractThreadCompletion(convId, input.transcriptPath || '', {
          canceledAt: thread.canceledAt || '',
          bgTasksKilledAt: thread.bgTasksKilledAt || '',
        });
        const resumedFromCancel = Boolean(
          !isUserCanceled && thread.canceledAt && hasNewUserTurnAfterCancel(thread, stopCompPre),
        );
        if (isUserCanceled || (thread.canceledAt && !resumedFromCancel)) {
          const stopSuppressedStep = Math.max(
            Number.isInteger(stopCompPre.stepIndex) ? stopCompPre.stepIndex : -1,
            Number.isInteger(stopCompPre.latestUserStepIndex) ? stopCompPre.latestUserStepIndex : -1,
            Number.isInteger(stopCompPre.maxStepIndex) ? stopCompPre.maxStepIndex : -1,
          );
          const canceledAt = thread.canceledAt || new Date().toISOString();
          updateThreadFieldsOptimistic(
            db,
            thread.threadId,
            (freshT) => {
              if (freshT.archived) return null;
              freshT.runState = 'RUN_STATE_IDLE';
              freshT.hasPendingBgTask = false;
              freshT.activeTool = '';
              freshT.activeToolObj = null;
              freshT.bucket = 'idle';
              freshT.waitingReason = '';
              if (!freshT.canceledAt) {
                freshT.canceledAt = canceledAt;
                if (stopSuppressedStep >= 0) {
                  freshT.canceledStepIndex = stopSuppressedStep;
                }
              }
              if (!freshT.updatedAt || canceledAt > freshT.updatedAt) freshT.updatedAt = canceledAt;
              return freshT;
            },
            { nowIso: canceledAt },
          );
        } else {
          if (resumedFromCancel) {
            const origCanceledAt = thread.canceledAt;
            const resumeIso = stopCompPre.latestUserStepAt || new Date().toISOString();
            updateThreadFieldsOptimistic(
              db,
              thread.threadId,
              (freshT) => {
                if (freshT.archived) return null;
                if (freshT.canceledAt && freshT.canceledAt === origCanceledAt) {
                  clearManualCancelFieldsInRecord(freshT, resumeIso);
                  return freshT;
                }
                return null;
              },
              { nowIso: resumeIso },
            );
          }
          try {
            await syncCompletionToCoordinator({
              threadId: thread.threadId,
              transcriptPath: input.transcriptPath || '',
              force: false,
              timeoutMs: 6000,
            });
          } catch {
            // Fallback: still persist local summary & state if LS/agentapi was unreachable (unless waiting on bg task)
            const comp = extractThreadCompletion(convId, input.transcriptPath || '', {
              canceledAt: resumedFromCancel ? '' : thread.canceledAt || '',
              bgTasksKilledAt: thread.bgTasksKilledAt || '',
            });
            if (!comp.waitingOnBackgroundTask) {
              let nextGit = null;
              if (thread.worktreePath) {
                const coord =
                  (thread.workspaceKey && queryCoordinatorByScope(db, thread.workspaceKey)) ||
                  (thread.coordinatorId &&
                    queryCoordinatorByConversationId(db, thread.coordinatorId)?.coordinator) ||
                  null;
                nextGit = await inspectWorktreeGit(thread.worktreePath, {
                  baseRef: thread.baseRef,
                  defaultBranch: coord?.defaultBranch || '',
                  repoRoot: thread.repoRoot || coord?.repoRoot || '',
                });
              }
              const completedAt = new Date().toISOString();
              updateThreadFieldsOptimistic(
                db,
                thread.threadId,
                (freshT) => {
                  if (freshT.canceledAt) {
                    const freshComp = extractThreadCompletion(convId, input.transcriptPath || '', {
                      canceledAt: freshT.canceledAt,
                      bgTasksKilledAt: freshT.bgTasksKilledAt || '',
                    });
                    if (!hasNewUserTurnAfterCancel(freshT, freshComp)) return null;
                    clearManualCancelFieldsInRecord(
                      freshT,
                      freshComp.latestUserStepAt || completedAt,
                    );
                  }
                  if (comp.cardSummary) freshT.lastSummary = comp.cardSummary;
                  freshT.runState = 'RUN_STATE_IDLE';
                  freshT.hasPendingBgTask = false;
                  freshT.activeTool = '';
                  freshT.activeToolObj = null;
                  freshT.lastCompletedAt = completedAt;
                  freshT.updatedAt = completedAt;
                  if (nextGit) freshT.git = nextGit;
                  return freshT;
                },
                { nowIso: completedAt },
              );
            }
          }
        }
      }
      process.stdout.write('{"decision":"stop"}\n');
      return;
    }

    if (event === 'PreInvocation') {
      let coord = db ? queryCoordinatorByConversationId(db, convId)?.coordinator || null : null;
      const directUserText = extractDirectUserMessage(input.lastUserInput);
      const hasSlashCoord = LEADING_SLASH_COORD_RE.test(directUserText);

      // Check retired Coordinator BEFORE `/coord` auto-bootstrap so a retired session
      // can never silently hijack active Coordinator ownership via `/coord`.
      if (!coord && db) {
        const retiredOwner = findRetiredCoordinatorOwner({ __isDbScopeContext: true, __db: db }, convId);
        if (retiredOwner) {
          const stepCount = Number(input.initialNumSteps) || 0;
          const ownerRebindSeq = Number(retiredOwner.rebindSeq) || 0;
          const prevNotice = retiredOwner.retiredNotified?.[convId] || null;
          const compactedRetired = Boolean(
            prevNotice?.lastStepCount && stepCount > 0 && stepCount < prevNotice.lastStepCount,
          );
          const alreadyNotifiedForCurrentTarget = Boolean(
            prevNotice &&
              prevNotice.targetCoordinatorId === retiredOwner.conversationId &&
              (Number(prevNotice.rebindSeq) || 0) >= ownerRebindSeq &&
              !compactedRetired &&
              !hasSlashCoord,
          );

          if (alreadyNotifiedForCurrentTarget) {
            // Avoid writing SQLite on every retired turn; only checkpoint stepCount periodically for /compact detection
            if (
              stepCount > 0 &&
              (!prevNotice.lastStepCount || stepCount >= prevNotice.lastStepCount + 6)
            ) {
              upsertRetiredCoordinatorNotice(db, retiredOwner.key, convId, {
                ...prevNotice,
                lastStepCount: stepCount,
              });
            }
            process.stdout.write('{}\n');
            return;
          }

          const noticeText = buildRetiredCoordinatorNotice(retiredOwner);
          const notifiedAt = new Date().toISOString();
          upsertRetiredCoordinatorNotice(db, retiredOwner.key, convId, {
            notifiedAt,
            targetCoordinatorId: retiredOwner.conversationId,
            rebindSeq: Number(retiredOwner.rebindSeq) || 0,
            lastStepCount: stepCount,
          });

          process.stdout.write(
            `${JSON.stringify({
              injectSteps: [
                {
                  systemMessage: {
                    systemMessage: noticeText,
                  },
                },
              ],
            })}\n`,
          );
          return;
        }
      }

      // Auto-bootstrap on the VERY FIRST `/coord` turn before `init_project_coordinator` MCP tool runs
      if (!coord && hasSlashCoord) {
        const isWorkerThread = Boolean(
          db && queryThreadByConversationId(db, convId, { includeTaskPrompt: false }),
        );
        if (!isWorkerThread) {
          const primaryWorkspace =
            (Array.isArray(input.workspacePaths) && input.workspacePaths[0]) || input.cwd || '';
          try {
            await initCoordinator({
              workspacePath: primaryWorkspace,
              conversationId: convId,
            });
            db = openStoreDb();
            coord = queryCoordinatorByConversationId(db, convId)?.coordinator || null;
          } catch {
            // Non-fatal; MCP init_project_coordinator will still bind on tool execution
          }
        }
      }

      if (!coord || !db) {
        process.stdout.write('{}\n');
        return;
      }

      const messages = [];
      let shouldUpdateDirective = false;
      let shouldUpdateSteps = false;
      const stepCount = Number(input.initialNumSteps) || 0;
      const compacted = coord.lastStepCount && stepCount > 0 && stepCount < coord.lastStepCount;

      // Push ONLY once on initial Coordinator bind (or after /compact) to prevent context bloat
      if (coord.directiveVersion !== DIRECTIVE_VERSION || compacted) {
        messages.push(buildCoordinatorDirective(coord));
        const prevDirectiveVer = Number(coord.directiveVersion) || 0;
        if (prevDirectiveVer < DIRECTIVE_VERSION) {
          try {
            const marker = readMigrationMarker(getAppDataDir());
            const legacyIds = Array.isArray(marker?.legacyCoordinatorIds)
              ? marker.legacyCoordinatorIds
              : [];
            if (legacyIds.includes(convId)) {
              messages.push(
                '[APT v2.0 Migration Notice] Plugin state has been migrated from `project-threads` to `apt`. ' +
                  'The legacy MCP server `project-threads_coordinator` has been renamed to `apt_coordinator` — use `ServerName: "apt_coordinator"` for all coordinator MCP calls.',
              );
            }
          } catch {
            // Non-fatal migration marker lookup
          }
        }
        shouldUpdateDirective = true;
      }
      if (stepCount > 0 && stepCount !== coord.lastStepCount) {
        shouldUpdateSteps = true;
      }

      // Fallback injection ONLY for active threads belonging to this coordinator (`idx_threads_coord_active`)
      const activeCoordThreads = queryActiveThreadsByCoordinator(db, convId, {
        includeTaskPrompt: false,
      });
      const resumedCancelClearMap = new Map();
      const newlyFinished = activeCoordThreads.filter((t) => {
        if (isTaskDossierRefreshThread(t)) return false;
        if (t.archived || t.coordinatorId !== convId || !t.lastCompletedAt) return false;
        if (t.pushedToCoordinatorAt || t.notifiedCoordinatorAt) return false;
        const isCodex = getThreadEngineType(t) === 'codex';
        if (isCodex && t.codex?.abnormalExit) return false;
        if (t.runState === 'RUN_STATE_IDLE' || t.runState !== 'RUN_STATE_RUNNING') {
          const comp = isCodex
            ? extractCodexThreadCompletion(t, { overrideEventsPath: getCodexEventsPath(t) })
            : extractThreadCompletion(t.conversationId, '', {
                canceledAt: t.canceledAt || '',
                bgTasksKilledAt: t.bgTasksKilledAt || '',
              });
          if (t.canceledAt) {
            if (!hasNewUserTurnAfterCancel(t, comp)) {
              return false;
            }
            resumedCancelClearMap.set(t.threadId, {
              origCanceledAt: t.canceledAt,
              clearedAt: comp.latestUserStepAt || '',
            });
          }
          if (comp.waitingOnBackgroundTask) return false;
          const suppressedByBaseline =
            (Number.isInteger(t.reboundBaselineStepIndex) &&
              comp.stepIndex >= 0 &&
              comp.stepIndex <= t.reboundBaselineStepIndex) ||
            (Boolean(t.reboundBaselineAt) &&
              comp.stepIndex < 0 &&
              t.lastCompletedAt <= t.reboundBaselineAt);
          if (suppressedByBaseline) {
            return false;
          }
          return true;
        }
        return false;
      });

      const notifiedIds = [];
      const now = new Date().toISOString();
      if (newlyFinished.length > 0) {
        const taskMap = queryTasksByKeys(
          db,
          newlyFinished.map((t) => t.taskId).filter(Boolean),
        );
        const bullets = newlyFinished.map((t) => {
          notifiedIds.push(t.threadId);
          const displayId = getThreadDisplayId(t) || t.threadId;
          const linkedTask = t.taskId ? taskMap[t.taskId] || null : null;
          const sameTaskScope = Boolean(
            !linkedTask ||
              !t.workspaceKey ||
              !linkedTask.workspaceKey ||
              isSameScopeKey(t.workspaceKey, linkedTask.workspaceKey),
          );
          const taskDisplayId = linkedTask && sameTaskScope ? getTaskDisplayId(linkedTask) : '';
          const taskTag = taskDisplayId ? ` \`[${taskDisplayId}]\`` : '';
          const engineTag = getThreadEngineType(t) === 'codex' ? ' [`Codex CLI`]' : '';
          const gitNote = t.git?.lastCommit ? ` | Latest commit: \`${t.git.lastCommit}\`` : '';
          const sum = t.lastSummary ? `\n  > ${t.lastSummary.replace(/\r?\n+/g, ' ').slice(0, 260)}` : '';
          return `- **\`${displayId}\`**${taskTag}${engineTag} ${t.title} (\`${t.branch || 'read-only'}\`)${gitNote}${sum}`;
        });
        messages.push(
          [
            '[APT Update] The following background worker threads have completed:',
            ...bullets,
          ].join('\n'),
        );
      }

      // Lightweight injection for any deferred watchdog stall alerts queued while Coordinator was busy
      try {
        const watchdogNotice = consumePendingWatchdogAlertsForPreInvocation(coord);
        if (watchdogNotice) {
          messages.push(watchdogNotice);
        }
      } catch {
        // Non-fatal: watchdog notice injection must never block PreInvocation
      }

      if (
        shouldUpdateSteps &&
        !shouldUpdateDirective &&
        notifiedIds.length === 0 &&
        resumedCancelClearMap.size === 0
      ) {
        updateCoordinatorStepCount(db, coord.key, stepCount, now);
      } else if (
        shouldUpdateDirective ||
        shouldUpdateSteps ||
        notifiedIds.length > 0 ||
        resumedCancelClearMap.size > 0
      ) {
        runInWriteTransaction(db, (txDb) => {
          const freshCoord =
            (coord.key && queryCoordinatorByScope(txDb, coord.key)) ||
            queryCoordinatorByConversationId(txDb, convId)?.coordinator ||
            null;
          if (freshCoord && freshCoord.conversationId === convId) {
            if (shouldUpdateDirective) freshCoord.directiveVersion = DIRECTIVE_VERSION;
            if (shouldUpdateSteps) freshCoord.lastStepCount = stepCount;
            freshCoord.updatedAt = now;
            upsertCoordinator(txDb, freshCoord.key || coord.key, freshCoord);
          }
          for (const [tid, cancelMeta] of resumedCancelClearMap.entries()) {
            updateThreadFieldsOptimistic(
              txDb,
              tid,
              (freshT) => {
                if (freshT.canceledAt !== cancelMeta.origCanceledAt) return null;
                clearManualCancelFieldsInRecord(freshT, cancelMeta.clearedAt || now);
                return freshT;
              },
              { nowIso: now },
            );
          }
          for (const tid of notifiedIds) {
            updateThreadFieldsOptimistic(
              txDb,
              tid,
              (freshT) => {
                if (freshT.notifiedCoordinatorAt) return null;
                freshT.notifiedCoordinatorAt = now;
                return freshT;
              },
              { nowIso: now },
            );
          }
        });
      }

      if (!messages.length) {
        process.stdout.write('{}\n');
        return;
      }

      process.stdout.write(
        `${JSON.stringify({
          injectSteps: messages.map((text) => ({
            systemMessage: {
              systemMessage: text,
            },
          })),
        })}\n`,
      );
      return;
    }

    process.stdout.write('{}\n');
  } finally {
    try {
      closeStoreDb('', { checkpoint: 'PASSIVE', busyTimeoutMs: 50 });
    } catch {
      // Non-fatal WAL PASSIVE checkpoint / cleanup before hook exit
    }
  }
}

main().catch(() => {
  process.stdout.write('{}\n');
});
