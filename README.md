<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Protect your attention and keep parallel AI development calm and orderly in <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-zero%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 52-Second Overview Video

Watch the 52-second narrated walkthrough covering Coordinator dispatch, Worktree isolation, and Pending Decisions.

https://github.com/user-attachments/assets/cb8a6e1f-eb79-4ec9-bb1b-42531a631f74

## Highlights

| Feature | What You Get |
| --- | --- |
| 🧭 **Calm Coordinator** | Keep your main window focused on scoping and decisions, with one-click batch archiving for ready Worktrees and **`#93`** zero-flash 6-project cold start (`booting` state & `focus` guard). |
| 📋 **Coordinator Tasks (`#39`)** | Group `tsk-NNN` threads in the **`v3.0.0`** responsive C+D board (elastic rail up to `380px`, 2-line titles, capsule progress & `26px` fold), **`v3.1.0-rc.2`** View D conflict banner line-level Diff, **`v3.1.0-rc.3`** View D Focus Next card & View B/Archived `Desc/Asc` sort, lazy loading, & dual archiving. |
| 🌿 **3-Track Parallelism** | Run Worktree edits, zero-copy research, and cross-model reviews with live runtime duration and dedicated defaults. |
| 🤖 **Antigravity + Codex + Claude** | Run Antigravity, **Codex CLI**, or **Claude Code** (`#71`) with per-mode defaults, **`v3.1.0-rc.2`** per-mode & global ultimate model fallback (`#92`), external sessions, and local soft-archiving (`#32`, `#36`). |
| 📥 **Pending Decisions** | Completed threads report back automatically; act with quick buttons, custom replies, one-click inline `thr-NNN` preview links (with return stack), and fast sync reads (`#38`). |
| 👀 **Style 1 UI & Preview (`#40`)** | Style 1 hairline UI (6 skins & 19 animations), `0.00px` View D, **`v3.1.0-rc.2`** 3 layout widths (`960px`/`1440px`/`Fill`) & SSR `uiPrefs`, **`v3.1.0-rc.3`** **`#94`** **Todos** workbench (`Refined A List / Refined D Gantt`, mounted `.md` checklists, `rev 41` / `13` `uiPrefs`), `#goal-companion` View D jump, `update_steps` & `/skills`. |
| 🧠 **Layered Project Memory** | Strict `thr-NNN` isolation, lean index, on-demand topics, 1-click AI split, plus **`#90`/`#91`/`#93`** zero-read-storm `/api/state`, `ListConversations` single-flight + async metadata cache, `O(1)`/`O(K)` & `O(T + M)` caches, and race-safe loaders. |
| 🔄 **Migration, Guard & Updater** | Lossless v1.x upgrade, dual-install guard, timeout recovery (`#38`), cross-process MCP drift & persistent reload alerts (`#41`), and 1:1 EN/ZH Release notes. |

## Core Workflow

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) Core Workflow" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) Core Workflow" />
</p>
<p align="center"><sub>You decide, the Coordinator dispatches across Worktree, Read-Only, and Review tracks, and results flow back to the board for one-click action.</sub></p>

## Quick Start

> Zero external dependencies—APT plugin runtime requires Node.js >= 22.13.0 for native `node:sqlite` WAL (`apt.db`), with automatic `agy-node` hook wrapper fallback (`run-hook.{sh,cmd}`) and no `npm install`.

**Option 1: One-click `npx` install (Recommended)** — Clones full `.git` history into `~/.gemini/config/plugins/apt`, preserving the built-in dual-channel hot updater with zero runtime `node_modules`.

```bash
npx @agy-tools/apt                 # Stable channel (default main branch)
npx @agy-tools/apt --channel dev   # Pre-release channel (dev branch)
npx @agy-tools/apt doctor          # Non-destructive diagnostics (git, Node >= 22.13.0 / agy-node, guard)
npx @agy-tools/apt status          # Read-only status (version, branch, updateChannel)
```

<details>
<summary><strong>Option 2: Manual <code>git clone</code></strong></summary>

```bash
# macOS / Linux (stable main branch)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (stable main branch)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ Enable Plugin | 2️⃣ Pin Coordinator | 3️⃣ Open the Board |
| :---: | :---: | :---: |
| Enable **APT** under **Customizations → Plugins**. | Type `/coord` in your main chat to pin it as the always-on Coordinator. | Click **`+`** in the top-right sidebar for live status, preview, and decisions. |

<details>
<summary><strong>v1.x to v2.0.0 Upgrade & Migration Guide</strong></summary>

1. **Zero-Config State Migration**: On first startup of APT `v2.0.0`, `lib/migration.mjs` acquires a cross-process atomic lock (`.apt-state-migration.lock`) and copies persistent state read-only from `~/.gemini/antigravity/project-threads/` into `~/.gemini/antigravity/apt/` (rewriting `codex-runs/` and `memories/` paths inside `registry.json`, verifying file counts/sizes/JSON integrity, leaving the legacy directory intact as a read-only backup).
2. **In-Place vs. Clean Directory Upgrade**:
   - Running `git pull` inside existing `~/.gemini/config/plugins/project-threads` works cleanly with zero false conflict warnings (`legacy_dir_inplace`).
   - If you clone fresh into `~/.gemini/config/plugins/apt` while `~/.gemini/config/plugins/project-threads` still exists, the dual-install guard alerts you in the header, Settings card, and MCP notice with a copyable manual removal command (APT never deletes plugin directories automatically).
3. **Legacy Coordinator Transition**: Existing Coordinators bound in v1.x receive a one-time `[APT v2.0 Migration Notice]` introducing `apt_coordinator` plus a dismissible transition banner on the Threads pane to switch Coordinator (including one-click new Coordinator creation and switching right inside the rebind modal) or dismiss permanently.

</details>

<details>
<summary><strong>MCP Tools & Technical Details</strong></summary>

### MCP Tools (`apt_coordinator`, 9 Tools)

| Tool | Purpose |
| --- | --- |
| `init_project_coordinator` | Bind the current session as `[Coordinator]`, attach lifecycle hooks, and initialize thin-index `.agents/rules/project-memory.md` with default merge/archive rules. |
| `dispatch_thread` | Spawn an isolated background thread (`worktree` / `readonly` / `review`) via Antigravity `ConversationService`, external `codex` CLI, or external `claude` CLI (`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`), creating a Git Worktree when needed and injecting matched topic recommendations. |
| `list_threads` | Sync and list active or archived threads scoped to the current project with per-project `thr-NNN` IDs, `runState`, step progress, Git status, and latest summary. |
| `get_thread_detail` | Refresh and inspect full metadata, Git status, and summary for a single thread by project-local `thr-NNN` (legacy `#N` supported) or conversation UUID. |
| `send_thread_message` | Send a follow-up instruction to an existing Worker Thread in the background without leaving `[Coordinator]`. |
| `archive_thread` | Archive a thread and safely remove its clean, merged (including `cherry-pick` equivalent) Git Worktree and branch. |
| `update_project_memory` | Read, list, append, replace, or delete two-tier memory: thin index (`.agents/rules/project-memory.md`, `<= 60` lines) and on-demand topic files (`.agents/memory/<topic>.md`), syncing active Worktrees automatically. |
| `manage_decisions` | Register (`add`), list (`list`), clear (`resolve`), or hide (`dismiss`) pinned **Pending Decisions** supporting 1–3 quick buttons and free-text custom instruction replies (`custom_reply`). |
| `manage_tasks` | Create (`create`), update (`update`), list (`list`), link/unlink threads (`link_thread` / `unlink_thread`), complete (`complete`), archive (`archive`), and manage task dossiers & linked docs (`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`) for project-scoped Coordinator tasks (`tsk-NNN`). |

### Architecture & Workflow Mechanics

- **Protocol `v20`, Atomic Migration & Dual-Install Guard (`#33`)**: Guarded by `PreInvocation` / `PreToolUse` / `Stop` hooks. `lib/migration.mjs` performs cross-process atomic lossless migration from `project-threads` state to `apt` with staging verification, rollback on corrupt state, and runtime self-healing in `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` scans `~/.gemini/config/plugins/` to distinguish clean single installs, benign `legacy_dir_inplace`, and conflicting `dual_install` copies without auto-deleting files, while legacy Coordinators receive a one-time `apt_coordinator` notice and dismissible board transition card (`POST /api/migration_notice_dismiss`).
- **Coordinator Tasks & Grouped Board (`#39`)**: Project-scoped `tsk-NNN` task management (`lib/tasks.mjs` and the 9th MCP tool `manage_tasks`) supports `create`, `update`, `list`, `link_thread` / `unlink_thread`, `complete`, and `archive` backed by native `node:sqlite` WAL atomic transactions (`lib/db.mjs`). Sidecar `API rev 41` (`51` capabilities including `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp`, `thread_unarchive`, `model_fallback_settings`, `ui_prefs_persistence`, and `task_todos_workbench`) adds grouped/flat board views, dispatch drawer `taskId` linking, task modals (with multi-label chip editor, `#76`), unified Archived keyword search across a cross-state label pool with a GitHub Issues-style searchable label dropdown (`label:`/`-label:`/`is:`/`task:` qualifiers and `+N` chip truncation) plus 15/20 IntersectionObserver lazy-loading batches, on-demand loading of archived linked threads, and a dual-button archive modal (**`Archive Task Only`** vs **`Archive Task & Threads (N)`**) backed by fail-closed live `GetConversation` `runState` checks (bounded concurrency, `archive_thread` `forceWorktree: false`) to safely remove clean merged Worktrees while preserving dirty, unmerged, or running ones. The **Task Dossier** drawer (`#49`, SQLite `v2` schema + `.agents/tasks/<localId>.md`) provides a 3-tab view (Overview / Timeline / Docs) with interactive roadmap checkboxes, thread timeline navigation, and safe workspace-bound inline Markdown doc previews. Non-blocking background read-only side-session dossier refresh (`#52`) auto-writes updates with optimistic conflict guards and silent archiving without interrupting the main Coordinator. Interactive View D todo editing and single/multi-select `[BOARD_TODO_ADVANCE]` coordination (`#57`) let users toggle, add, edit, and delete roadmap items with optimistic SHA/line-hash conflict recovery and push pending todos directly to the Project Coordinator, while two-layer task dossier auto-update (`#58`) combines zero-token idempotent timeline sync on thread/task milestones with throttled background AI dossier refreshes (atomic single-TX project concurrency lock, anti-recursion, user-edit protection, and Global/Project settings with `lastDossierAutoSync` visibility). Optional `requireReview` gating (`#70`, off globally by default with 3-state per-project overrides) stages AI dossier candidates from background/manual refreshes and Coordinator full updates (`update_dossier`) for line-level Diff inspection and explicit overwrite/discard confirmation (including inline stale-base confirmation) in View D without blocking deterministic timeline logging, and surfaces exact `conflictSource` provenance badges/banners (`#79`). View B thread preview parity (`#54`) adds a live context window ring with 9-group breakdown popover & `tok/s`, selection floating quotes (`Ctrl+L` / native `item.textBlock`), dual-engine attachments (`+` menu with explicit clipboard image paste, hardened picker upload timing, full-screen paste/drop with Web/Office/BMP filtering, Worktree files, safe media preview, and View B capability-bit self-healing), a Worktree Merge request button, clickable file-path/line pills, and an Archived unified External Sessions (Codex & Claude Code) sub-switcher (`#73`) with collapsible top-tasks layout. Building on `#54` for `v2.4.0`, APT also introduces the 6-skin `#goal-companion` Coordinator mood widget with full-card atmosphere, inline atomic quote chips, automatic multi-level collapsible locate from decision badges, 21 unified collapsible components with orthogonal motion preference (`normal` / `soft` / `off`), plus Codex non-fatal `item.error` isolation (`#55`) and Coordinator checkpoint re-injection & repo edit guardrails (`#56`), and in `v2.6.0` adds multi-task parallel focus with a collapsible mini track switcher in `#goal-companion` to pin any active task or unlinked thread track while preserving global alert signals and unlinked pending decisions.
- **`v3.0.0` Full-Panel Style 1 Visual Unification, Responsive C+D Workbench & View D Alignment (`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: Unifies cards, nested blocks, flat hover rows, borderless mono IDs, micro-pills, segmented tracks, and form controls under Style 1 soft-tinted hairlines (symmetric across light/dark and `statusTint` on/off) while 100% preserving all 6 `#goal-companion` SVG skins, mini multi-track rows, and exact `19` `infinite` animations (`0` `transition: all`). Upgrades Worker Threads to a `ResizeObserver` (`>= 640px`) + CSS `@container pt-threads` single-source responsive C+D layout—non-empty status swimlanes below `640px` and a full-width integrated master-detail workbench above—featuring Scheme 1 `18px` soft-tinted in-bar text capsule progress (`.pt-ctask-master-prog`), a `9-10` item fixed-height left rail (`min(640px, calc(100vh - 96px))`), dual right-pane tabs (`Active | Archived`), and an on-demand right-aligned `26px` ghost fold icon (`dec-239`, hiding redundant bulk fold controls in wide mode). Aligns View D Task Dossier to `0.00px` across scrollbars via shared `scrollbar-gutter: stable`, converts `.pt-dossier-tabs` to a neutral Style 1 slider with calm low-noise todo controls (square done vs. dashed circular batch-advance boxes, quiet handles, hover/touch-revealed actions), and applies subtle top-edge fading `1px` hairline dividers across Overview Live, Memory/Worktree, Archived/External Sessions, and Label filter popovers.
- **`v3.1.0-rc.2` Zero-Degradation 6-Project Cold Start (`#93`), Full `uiPrefs` SSR Persistence (`API rev 40` / `50` Capabilities), View D Conflict Banner Line-Level Diff & `v3.1.0` Mainline (`#92` / `#90` / `#91`)**: Eliminates event-loop blocking on `/_sidecar/get-conversation-metadata` via async caching, adds cross-project single-flight coalescing with `AbortSignal` disconnect & backoff on `ListConversations`, introduces a zero-active-thread fast path to prevent false degradation, and pairs frontend `booting` state with `focus` preemption guards to eliminate false "Unbound Coordinator" flashes across 6 concurrent projects (`#93`). Persists all 9 global appearance and view preferences (companion skin, motion, layout width, status tint, board grouping, 3 collapsible sections, and active Settings tab) atomically into `settings.json.uiPrefs` with fast-path writes, zero-FOUC SSR first-frame hydration (`pt-client-boot` + `<html data-*>`), and one-shot `localStorage` auto-migration for existing users across refreshes and port changes. Reuses `#70` staging and the line-level Diff engine (with read-only fallback for legacy conflict records) to add one-click expandable Diff inspection directly inside View D dossier conflict banners, alongside the `v3.1.0` mainline: `lib/fallback.mjs` (`41`-file drift watch) per-mode & global ultimate model fallback (`#92`, 7 first-turn fast-fail guards, single Worktree reuse/rollback, bidirectional concurrency mutex, monotonic permission strictness, fail-closed `claude_ssh_secret_detected`, `.o2-fb-pill` & View B banner), 3-mode layout widths (`Fixed 960px` / `Wide Elastic 1440px` default / `Full Width Fill`) with up to `380px` left rail & 2-line task titles, `#goal-companion` bar -> View D & inline `thr-NNN` preview links with return stack, and `#90`/`#91` perf/race hardening (`/api/state` zero disk-read storm, `O(1)`/`O(K)` archive summary cache, `O(T + M)` task pre-index, and async editor/archive race guards).
- **`v3.1.0-rc.3` Aggregated Todos Workbench (`#94` / `API rev 41` / `51` Capabilities `task_todos_workbench`), View D Upgrade, Symmetric Sort & 13-Key `uiPrefs` Persistence**: Adds a 4th top-bar main tab **Todos** featuring dual views (**`Refined A Execution List | Refined D Phase/Real-Time Dual-Mode Gantt`**), backed by `GET /api/task_todos`, POST-only `POST /api/task_todos_action`, cross-task `[BOARD_TODO_ADVANCE]` dispatch, and `liveTaskRoadmapCache` + `scopeTodoSummaryCache` zero-I/O degraded-snapshot parity for `tasksDigest` and `#cnt-todos`. Supports whitelisted mounted workspace `.md` files and `<appDataDir>/brain/<uuid>/*.md` multi-section external checklists (fence-aware parsing, inline links, `thr-NNN` & priority pills, `Day 1..4` sub-notes, and byte-preserving bidirectional writeback). Upgrades View D single-task dossiers with a pure Style 1 borderless **Next Focus** card (`.pt-dossier-next-card` with active `thr-NNN` / pending `dec-NNN` pills and unified priority rendering), and adds default-descending **`Desc | Asc`** symmetric sort toggles to View B task details and the **Archived** main panel (including narrow-viewport `.pt-arch-sort-mini` and timestamp-grouped bottom placement for missing/invalid timestamps), all wired into **13-key `settings.json.uiPrefs`** cross-restart SSR persistence (`todoViewMode`, `todoGanttMode`, `detailArchivedSortOrder`, `archivedSortOrder`) while keeping `theme.css` at exact `19` `infinite` rules / `0` `transition: all` and zero `U+00B7` or Unicode triangles/diamonds across all 10 READMEs.
- **Mode-Aware Archiving, Batch Cleanup & Decisions**: Read-only and Review threads can archive autonomously after reporting; Worktree threads remain open until user acceptance and recognize both regular merges and `cherry-pick` commits before removing clean Worktrees under `../.worktrees/<repo>/<thread-slug>`. A coordinator-level **`Archive Ready`** header button re-verifies clean, merged Worktrees on the server and dispatches a structured `[BOARD_ACTION]` batch archive request via `#pt-modal`, while the Archived card adds an **`All / Pending Worktree`** filter pill with live counts (zero LS/Git subprocess overhead for archived threads). Explicit decision cards support `send_coordinator`, `archive_thread`, `dismiss`, and inline `custom_reply` (with idempotent claiming, dismissal audit `dismissReason` / `dismissSource`, and post-resolve `merge_ready` suppression), deduplicated against automatic Worktree hints. When an archived Antigravity Worker thread is restored and re-run (`#86`), `PreInvocation` / `Stop` Hooks plus 12s throttled `ListConversations` & incremental `transcript.jsonl` reconciliation (anti-false-resurrection guarded via step growth or running state, retired-Coordinator auto-migration, and cleaned-Worktree safety) automatically revive it, re-deliver `[THREAD_COMPLETION_SYNC]`, and update the parent Task Dossier, alongside a manual **`Restore`** button backed by POST-only `POST /api/thread_unarchive`.
- **Two-Tier Shared Project Memory & AI Splitting**: Keeps `.agents/rules/project-memory.md` as a concise thin index (`<= 60` lines / `~4KB`) with module details in on-demand `.agents/memory/<topic>.md` files matched by keywords on dispatch. Supports lossless one-click migration of legacy flat memory (preserving a verified `legacy` archive with atomic rollback and a clarified local-only archive modal), a **`Split with AI`** action on `legacy` topic cards (`[LEGACY_TOPIC_SPLIT_REQUEST]`) to decompose into semantic topics and clean up `legacy`, managed merge/archive conventions, and per-repo file locks.
- **Fail-Closed Isolation, Watchdog & `update_steps` Unlock (`#40`)**: Scopes threads, bindings, decisions, and memory via live `GetConversation` metadata and the Git repository root (`get_thread_detail`, `send_thread_message`, and `archive_thread` require project scope unless passing `scope: "*"`; project-local `thr-NNN` and legacy `#N` lookups are strictly scoped to the project). A per-project non-blocking background watchdog (`lib/watchdog.mjs`) patrols stalled runs, long background `run_command` tasks, and state mismatches with snooze, cooldown, and atomic claim dedup. On `dispatch_thread` and follow-up turns, `SendUserCascadeMessage` attaches `customAgentSpec` (`AGENT_SURFACE_CLI`) alongside concrete `plannerConfig` (with fail-open retry if rejected by LS) to unlock live `update_steps` progress checklists exclusively for Worker threads without polluting Coordinators.
- **3-Mode Models, Slash Skills, Duration Telemetry & UI Perf (`#36`)**: Two-tier model family + thinking effort selector with mid-thread model switching showing a **"Next message uses ..."** draft pill and one-click reset, unified **`Extra High`** normalization, three independent mode defaults (Worktree / Read-Only / Review), first-class **`inherit` (Follow Coordinator)** resolution, inline `/` slash command and Skill autocomplete (`lib/slash-commands.mjs`) with flicker-free keyed in-place selection (`#pt-slash-menu`), `.is-kb-nav` pointer-steal suppression, `[pt-skill-trigger]` injection, and main-window handoff banners for host commands, plus zero-extra-RPC token/compaction and multi-turn, live-ticking, and archive-frozen runtime duration telemetry. The Swarm-styled board uses `--pt-*` scoped tokens, structured status chips and card metadata, real Antigravity project names via `ReadProject`, stabilized `.chat-stream` / `.trace-box` layouts, scroll-preserving polling via `beginBoardScrollPreserve` and keyed in-place DOM reconciliation (`#o2-overview-top` / `#o2-threads-list`), collapsible working threads (`localStorage`-persisted while keeping `#o2-overview-top` live), 15/20-item archive lazy loading, in-place `data-rel-ts` time updates, 1:1 inline **`Preview`** drawers with live stop/cancel control, **`Open ↗`** pop-out, automatic/manual `Auto / 简体中文 / 繁體中文 / English` UI language switching in Settings with zero-FOUC hydration and race-free live updates (while worker chat stays in your conversation language, `#78`), and full 20-diagram light/dark workflow SVG coverage across all 10 languages.
- **Independent Codex CLI & Claude Code Engines, Tri-Mode SSH Transport (`#72`, `#75`), Unified Settings & External Sessions Hub (`#27`, `#30`-`#32`, `#34`, `#36`, `#71`, `#73`)**: Runs outside Antigravity LS directly in isolated Git Worktrees (or read-only/review scopes) via local `codex exec` / `codex exec resume` or `claude -p` NDJSON streams (`lib/engines/`), statically unwrapping Windows npm `.cmd`/`.js` shims directly to native executables and preferring genuine CUI `node.exe` over GUI hosts (with 60s aligned probe caching). `lib/engines/claude-{client,events,engine,ssh,ssh-mirror,ssh-mirror-pullback,ssh-packer}.mjs` (`#71`, `#72`, `#75`) add Worktree `permissionMode` (`bypassPermissions` / `acceptEdits` / `auto`, auto-hidden in Settings and the dispatch drawer when locked by `stdin_review`, `remote_mirror`, or non-Worktree modes and losslessly restored when switching back), strict Read-Only/Review tool allowlists, Windows Git Bash environment probing (`/api/claude_probe`), image attachment staging, subagent/`TodoWrite` trace & cost/cache-write usage mapping, copyable `claude --resume` hints, plus tri-mode OpenSSH transport (`stdin_review` diskless diff/file packer with secret/oversize preflight, `POST /api/claude_ssh_preview`, zero implicit network dial on settings load/save, Worktree & image blocks; `remote_mirror` one-way incremental Git bundle/patch delta sync into isolated remote snapshots unlocking full-repo `Read,Grep,Glob` for Read-Only/Review with zero shared mounts, zero host `.git/` writes, and zero-dial dry-run preview, alongside Layer A union mirror exclusions (`mirrorExcludePatterns` + repo-root `.aptmirrorignore`, skipping packing and secret scanning) and Layer B local project-only exact-path secret scan exemptions (`secretScanExemptPaths`, `#80`, blocking sensitive files and showing preview warnings), and a local-only `remote_mirror` source content secret-scan toggle (`mirrorContentSecretScanMode`: `strict` / `off`, `#84`, never read from `.aptmirrorignore`, always enforcing `.env`/key/binary/Layer A exclusions, skipping clean-OID caching when `off`, and leaving `stdin_review` unaffected), plus controlled bidirectional `remote_mirror` Worktree code editing via local-only `mirrorWriteMode` (`off` / `review_patch` / `auto_apply`, `#82`, styled as a unified segmented capsule with reactive writable hints): unlocks `createWorktree: true` with `Edit`/`Write` (no `Bash`) locked to `acceptEdits`, zero remote `.git`, atomic `PT_PULL_V1` diff pullback into the local Worktree, and View B Diff review/conflict/manual pullback UX via `GET /api/mirror_pullback_detail` & POST-only `POST /api/mirror_pullback_action`; and `remote_workspace` longest-prefix host-to-POSIX path mapping with per-host `serialOnly` concurrency guards, automatic `stdin_review` `reviewContext` re-packing on follow-up turns & explicit `POST /api/claude_probe`). `lib/engines/codex-external-sessions.mjs` (`#32`) and `lib/engines/claude-external-sessions.mjs` (`#73`) power the unified **External Sessions** hub (`All | Codex | Claude` filtering, zero implicit SSH dial when remote transport is enabled), safely discovering unmanaged `~/.codex/sessions` and local `~/.claude/projects` scoped strictly to the repo/worktrees with read-only preview and copyable `codex resume` / `claude --resume` hints, while `lib/engines/codex-external-archives.mjs` (`#36`, `#73`) persists engine-scoped reversible local soft-archives in SQLite `apt.db` (`external_codex_archives` table, zero edits to `~/.codex/` or `~/.claude/`) with post-auth `stamp` short-circuiting and batch archive/restore. Settings pairs a gap-free flush top-pinned sticky-tab bar with a full-bleed opaque backdrop, unified segmented capsules, and pure slider switches with per-mode (`worktree` / `readonly` / `review`) 3-engine `[Engine] + [Model] + [Effort]` atomic saves (`defaultEngines.*`, `codex.modeModels.*`, `claude.modeModels.*`), offline catalog fallback (`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`; `~/.claude/settings.json`), `worktree_removed` isolation, `danger-full-access` confirmation, and whitelisted `@openai/codex` install (`POST /api/codex_install`).
- **Resilient Polling, Read Fast Path, Observability & Bilingual Updater (`#38`)**: Slims high-frequency `/api/state` payloads (with a 7s time-budget degraded snapshot and blank-state timeout recovery card with **`Retry Now`**), accelerates MCP `manage_decisions(list)` via a synchronous local read fast path (zero LS RPC / Git spawns), logs slow requests and process diagnostics to `sidecar.log`, and enforces a 48 MB + 256-entry Transcript LRU cache, a 16 MB + 128-entry Codex events LRU cache, and native `node:sqlite` WAL `apt.db` storage (`lib/db.mjs`, `lib/sqlite-migration.mjs`) replacing legacy JSON locks and `sync-claims/`. Pairs safe dual-channel **`stable`** (`origin/main` / `vX.Y.Z`) / **`dev`** (`origin/dev` pre-releases) updates (`--ff-only`, never `git reset --hard`) and 1:1 English/Chinese GitHub Release notes (with SemVer floor guards and `git_commit_fallback`) with `41`-file `lib/version-drift.mjs` monitoring, `<meta name="pt-client-boot">` bidirectional drift detection, and `v2.1.1` (`#41`) cross-process MCP runtime snapshots (`runtime/mcp-<pid>.json`) plus hot-restart persistent `pending-reload.json` notices — enhanced by `#81` in-app MCP hot-reload via Antigravity `RefreshMcpServers` / `GetMcpServerStates` (automatic fail-open reload on plugin update plus one-click `POST /api/hot_reload` controls in the drift banner and Settings card, guarded by exact `pluginRoot` resolution, `mcp-<pid>.inflight.json` busy-tool checks, and bounded snapshot polling without reloading the window).

</details>

<details>
<summary><strong>Dev Channel, Project Structure & Testing</strong></summary>

### Development & Pre-Release Channel (`dev`)

You can switch between **`stable`** and **`dev`** inside Sidecar **Settings → Version & Updates** (for clean Git installs), or use the CLI / Git directly:

```bash
# One-click install of dev channel
npx @agy-tools/apt --channel dev

# Or clone dev branch directly
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# Or switch an existing install to dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Project Structure

```text
apt/
├── plugin.json                             # Antigravity 2.0 plugin manifest
├── mcp_config.json                         # Coordinator MCP server registration
├── hooks.json                              # PreInvocation / PreToolUse / Stop lifecycle hooks
├── assets/
│   ├── logo.svg                            # Vector plugin & repository logo
│   └── workflow-*.svg                      # 20 theme-aware light/dark 3-track workflow SVGs across all 10 languages
├── rules/AGENTS.md                         # Persistent Coordinator & Worktree isolation rules
├── skills/coord/SKILL.md                   # /coord skill workflow instructions
├── mcp/server.mjs                          # Stdio MCP server (apt-coordinator, 9 tools, drift & conflict notices)
├── scripts/
│   ├── hook-handler.mjs                    # Completion extraction, dedup, migration notice & v20 sync
│   └── run-hook.{sh,cmd}                   # Cross-platform hook launcher wrappers
├── lib/
│   ├── db.mjs                              # Native node:sqlite WAL schema, prepared queries, transactions, CAS & perf stats
│   ├── engines/
│   │   ├── index.mjs                       # Execution engine registry, capability flags & normalization
│   │   ├── antigravity-engine.mjs          # Antigravity LS thread execution adapter
│   │   ├── claude-client.mjs               # Claude Code CLI probe, Git Bash check, auth & settings.json catalog
│   │   ├── claude-engine.mjs               # Claude Code `-p` NDJSON runner, PID tracking & permission enforcement
│   │   ├── claude-events.mjs               # Claude stream-json event parser, TodoWrite/subagent trace & cost stats
│   │   ├── claude-external-sessions.mjs    # Scoped local read-only discovery & preview of external ~/.claude/projects
│   │   ├── claude-ssh-mirror.mjs           # One-way incremental Git bundle/patch remote_mirror sync, zero-dial dry-run & snapshot GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Controlled PT_PULL_V1 zero-.git diff pullback, security/CAS guards & atomic Worktree apply
│   │   ├── claude-ssh-packer.mjs           # Diskless stdin_review diff/file packer, oversize & hardcoded-secret guard
│   │   ├── claude-ssh.mjs                  # OpenSSH arg builder, POSIX path mapper, remote PID kill & manual probe
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume runner, PID tracking & label formatting
│   │   ├── codex-client.mjs                # Zero-cost env probe, offline catalog, auth & safe npm installer
│   │   ├── codex-events.mjs                # JSONL event stream parser, 16MB LRU cache & path self-healing
│   │   ├── codex-external-archives.mjs     # Reversible per-project local soft-archive store (Codex & Claude sessions)
│   │   └── codex-external-sessions.mjs     # Scoped read-only discovery & preview of external ~/.codex/sessions
│   ├── fallback.mjs                        # Two-phase per-mode & global ultimate model/engine fallback engine (#92)
│   ├── install-guard.mjs                   # Dual-install detector & copyable manual removal guidance
│   ├── ls-client.mjs                       # Local ConversationService client & apt state directory resolution
│   ├── memory.mjs                          # Two-tier thin index, on-demand topics, locks & lossless migration
│   ├── migration.mjs                       # Cross-process atomic lossless state migration (project-threads -> apt)
│   ├── model-format.mjs                    # Two-tier model catalog, effort formatting & inherit resolution
│   ├── slash-commands.mjs                  # Inline / command & Skill discovery, catalog cache & trigger builder
│   ├── sqlite-migration.mjs                # Atomic lossless legacy registry/archive JSON -> apt.db WAL upgrade & backup
│   ├── store.mjs                           # Scoped registry, thr-NNN sequences, decisions, duration & batch actions
│   ├── tasks.mjs                           # Project-scoped Coordinator task list (tsk-NNN), thread links & SQLite 1:N ownership
│   ├── transcript.mjs                      # Transcript parser, 48MB LRU cache, async task/step & duration telemetry
│   ├── updater.mjs                         # Dual-channel update checker & safe fast-forward local updater
│   ├── version-drift.mjs                   # 41-file fingerprint, cross-process MCP drift & persistent reload detector
│   └── watchdog.mjs                        # Per-project non-blocking background patrol & stall recovery
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar manifest (APT)
│   ├── package.json
│   ├── main.mjs                            # Local API server (rev 41), compact state, install guard & probe routes
│   ├── index.html                          # Swarm-styled APT board, conflict/migration banners, settings & preview
│   ├── theme.css                           # --pt-* scoped design tokens (light & dark themes)
│   └── app.js                              # Live polling, slash menu, draft model, 3-engine & migration transition UI
└── tests/*.test.mjs                        # Zero-dependency Node.js test suite
```

### Testing

```bash
node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | License: [MIT License](./LICENSE)
