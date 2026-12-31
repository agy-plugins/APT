<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    A multi-agent parallel engineering workspace for <strong>Antigravity 2.0 Desktop</strong>: split work from a single Coordinator session, orchestrate background worker threads, and centralize pending decisions.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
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

52-second narrated demo: the Coordinator splits and dispatches tasks, worker threads execute in isolated Git Worktrees, and pending decisions appear in the side board.

https://github.com/user-attachments/assets/cb8a6e1f-eb79-4ec9-bb1b-42531a631f74

## Core Capabilities

| Module | Core Mechanism |
| --- | --- |
| 🧭 **Coordinator & Thread Orchestration** | Pin a persistent Coordinator via `/coord` to dispatch three worker tracks asynchronously: isolated Git Worktree edits, read-only investigation, and code review; results return for human-approved merges. |
| 🧠 **Knowledge Base & Rule Sync** | Maintains a two-tier shared memory (always-loaded index and on-demand topic files), automatically extracting and injecting project rules into worker threads to bound context and reduce hallucination. |
| 📥 **Decision Board** | Centralizes blockers, merge approvals, and archive requests requiring human input, with quick actions and custom reply support for each item. |
| 📁 **Task Dossier Management** | Automatically maintains per-task (`tsk-NNN`) linked threads, execution timelines, and attached docs, supporting background incremental updates and line-by-line diff review on conflicts or approval mode. |
| ✅ **Todos & Progress Tracking** | Aggregates cross-task todo items in List and Gantt (Phase / Actual Timeline) views, synchronized losslessly in both directions with task dossiers and external `.md` checklists. |
| ✨ **Desktop Sidebar & Interaction** | Adapts between wide split layouts and narrow sidebars, supporting inline text quotes, image attachments, archive search and bidirectional sorting, multi-language UI, and locally persisted preferences. |
| 🤖 **Multi-Engine & Third-Party Models** | Integrates Antigravity, Codex CLI, and Claude Code (local and remote over SSH), with per-thread-type default engine/model routing and automatic fallback on unavailability. |

## Architecture & Core Workflow

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) Architecture & Core Workflow" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) Architecture & Core Workflow" />
</p>
<p align="center"><sub>The Coordinator decomposes tasks, syncs knowledge rules, and orchestrates three parallel worker tracks; results and pending decisions surface on the board for review.</sub></p>

## Quick Start

> Zero runtime dependencies (`npm install` not required). Requires Node.js >= 22.13.0 (built-in `node:sqlite`); hooks automatically fall back to `agy-node` if system Node is older.

**Option 1: `npx` install (recommended)** — Clones the plugin into `~/.gemini/config/plugins/apt` with built-in update checks and installation from the board Settings page.

```bash
npx @agy-tools/apt                 # Stable channel (default main branch)
npx @agy-tools/apt --channel dev   # Pre-release channel (dev branch)
npx @agy-tools/apt doctor          # Environment diagnostics (git, Node, duplicate installs)
npx @agy-tools/apt status          # Version, branch, and update channel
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
| Enable **APT** under **Customizations → Plugins**. | Type `/coord` in your main chat to pin it as the always-on Coordinator. | Click **`+`** in the top-right sidebar for live status, dossiers, and todos. |

<details>
<summary><strong>Technical Reference & Protocol Contracts (Developer Guide)</strong></summary>

### MCP Coordinator Tools (`apt_coordinator`, 10 Tools)

| Tool | Purpose |
| --- | --- |
| `init_project_coordinator` | Bind the current session as `[Coordinator]`, attach lifecycle hooks, and initialize thin-index `.agents/rules/project-memory.md` with default merge rules. |
| `dispatch_thread` | Spawn an isolated background thread (`worktree` / `readonly` / `review`) via Antigravity, `codex`, or `claude` CLI with optional Git Worktree isolation. |
| `list_threads` | Sync and list active or archived threads scoped to the project with per-project `thr-NNN` IDs, live `runState`, step progress, Git status, and latest summary. |
| `get_thread_detail` | Refresh and inspect metadata, Git status, and summary for a single thread by project-local `thr-NNN` (legacy `#N` supported) or conversation UUID. |
| `send_thread_message` | Send a follow-up instruction to an existing Worker Thread in the background without leaving `[Coordinator]`. |
| `archive_thread` | Archive a finished or retired thread and safely remove its clean, merged (including `cherry-pick` equivalent) Git Worktree and branch. |
| `update_project_memory` | Manage two-tier shared memory: thin index (`.agents/rules/project-memory.md`, `<= 60` lines) and on-demand topic files (`.agents/memory/<topic>.md`), syncing active Worktrees automatically. |
| `manage_decisions` | Register, list, resolve, or dismiss pinned **Pending Decisions** supporting quick action buttons and inline custom instructions (`custom_reply`). |
| `manage_tasks` | Create, update, link threads, complete, and archive project-scoped Coordinator tasks (`tsk-NNN`), and maintain Task Dossiers and linked docs. |
| `manage_task_todos` | Perform row-level CRUD (`list` / `insert` / `update` / `delete` / `batch`) on task dossier markdown todos with stable key targeting. |

### Core Protocol, Capability Matrix & Security Boundaries

- **Protocol & Persistence**: Powered by `v20` lifecycle hooks (`PreInvocation` / `PreToolUse` / `Stop`, `DIRECTIVE_VERSION = 28`) and native `node:sqlite` WAL (`apt.db`), enforcing fail-closed `thr-NNN` / `tsk-NNN` project isolation, 14-key `uiPrefs` SSR persistence across restarts (`ui_prefs_persistence`), AI-assisted two-tier memory splitting & one-click tidy (`memory_tidy`), and cross-process atomic `v1.x -> v2.0.0` migration with dual-install guards (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Workbench & API Contract (`API rev 52` / `63` Capabilities)**: `sidecars/threads/main.mjs` exposes `63` `SERVER_CAPABILITIES`, spanning Coordinator tasks & labels (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Task Dossiers & Diff approval (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), the aggregated Todos workbench (`task_todos_workbench`), thread controls & auto-revival (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), localization, memory tidy, prompt mounts, skills, updater & fallback (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`, `memory_tidy`, `update_dismiss_and_fallback`, `detached_bundle_update`, `controlled_sidecar_restart`, `prompt_mounts`, `prompt_mounts_model_filter`, `skills_panel`, `skills_manage`), plus third-party engines & SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `remote_access_gateway`, `remote_access_tailscale_serve`, `remote_access_streaming_and_attachments`, `remote_access_client_diagnostics`).
- **Multi-Engine, Tri-Mode OpenSSH & External Sessions**: Runs **Antigravity** (`update_steps` & auto-revival), **Codex CLI**, and **Claude Code** locally or remotely, with a unified **External Sessions** hub (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) for read-only local discovery and soft-archiving of `~/.codex/sessions` and `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) provides diskless `stdin_review` packing (`claude-ssh-packer.mjs` with follow-up `reviewContext` re-packing and per-host concurrency guards), incremental `remote_mirror` snapshots (`claude-ssh-mirror.mjs` with Layer A `mirrorExcludePatterns` + `.aptmirrorignore`, Layer B `secretScanExemptPaths`, `mirrorContentSecretScanMode` toggle, zero-dial preview, and controlled write pullback), and `remote_workspace` path mapping.
- **Drift Monitor & Hot Reload**: `lib/version-drift.mjs` watches `65` core module files, powering cross-process MCP snapshot detection, persistent reload notices, and in-app MCP hot-reload (`hot_reload_mcp`).

### 3.x & Legacy Evolution

- **v3.2.0-rc.2** (`dev` prerelease): Skills management Phase 1 & 2 (`tsk-102` / `tsk-104`, `skills_panel`, `skills_manage`) adding the third "Skills" subtab under Library, multi-directory & Windows Junction safe scan, 3-engine native visibility badges, Worktree `.agents/.claude/.codex/skills` sync, dispatch drawer bridge, external folder import (project safe copy / global copy or Junction with self-loop protection), `.disabled` directory-level atomic lossless toggle, unlink-only safe delete for symlinks/Junctions, `builtin`/`plugin` `403` read-only protection, `/` slash menu cache sync, and remote `403` block (`REMOTE_BLOCKED_ROUTES`); dual compatibility guardrails for third-party local aggregated MCP servers (e.g., `agy-fast`) blocking write/exec tools via `PreToolUse` in Coordinator and read-only dossier refresh threads while enforcing explicit Worktree absolute `cwd` paths; plus `API rev 52` (`63` capabilities / `65` drift-watched files).
- **v3.2.0-rc.1** (`dev` prerelease): External Prompt Mounts with model-pattern filtering and effective single-turn peak token estimation across models and roles (`tsk-100`, `prompt_mounts`, `prompt_mounts_model_filter`), one-click AI tidy for two-tier shared memory thin index and topic files (`tsk-099`, `memory_tidy`, `DIRECTIVE_VERSION = 28`), dual-track updater with proxy adapter, 403/429 fallback, dismiss/auto-check policy, detached `.bundle.gz` update worker, and controlled Sidecar restart (`tsk-096`), unified `manage_task_todos` MCP tool (10 tools) with structured delta Rebase-on-Latest dossier merge (`#97`), Companion track sync across decisions/overview/threads (`tsk-094`), Gantt left-column resize & 14-key `uiPrefs` (`tsk-095`), Windows atomic-fs retry hardening, iOS APTRemote narrow-layout polish, and `API rev 50` (`61` capabilities / `64` drift-watched files).
- **v3.1.0**: Built-in optional Remote Access module (`#95`: zero default overhead, lazy-loaded `lib/remote/*`, Tailscale Serve safe auto-hosting, 12 MB attachments, Fail-Closed 206 streaming, async tiered gzip, `sinceStamp` 99.86% bandwidth reduction, sanitized client diagnostics upload & native iOS 26 Liquid Glass client), aggregated Todos workbench (`#94`: List / Gantt dual views & bidirectional external `.md` sync), multi-project zero-flash cold start & 13-key `uiPrefs` SSR persistence (`#93`), View D conflict line-level Diff, per-mode & global model fallback (`#92`), concurrency & memory performance hardening (`#90`/`#91`), `API rev 45` (`55` capabilities / `55` drift-watched files), and 10-language README + 20 workflow SVG refresh.
- **v3.0.0**: Unified visual styling across the board, responsive C+D master-detail workbench (narrow swimlanes / wide split rail), and Task Dossier layout alignment.
- **v2.x & v1.x**: `v20` protocol, 9-tool `apt_coordinator`, SQLite WAL `apt.db`, layered memory, Codex / Claude multi-engine & SSH transport, and lossless `v1.x -> v2.0.0` migration (legacy state directory preserved read-only).

</details>

<details>
<summary><strong>Dev Channel, Project Structure & Testing</strong></summary>

### Development & Pre-Release Channel (`dev`)

Switch between **`stable`** and **`dev`** inside Sidecar **Settings → Version & Updates** (for clean Git installs), or via CLI / Git:

```bash
npx @agy-tools/apt --channel dev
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
│   └── workflow-*.svg                      # 20 theme-aware light/dark workflow SVGs across all 10 languages
├── rules/AGENTS.md                         # Persistent Coordinator & Worktree isolation rules
├── skills/coord/SKILL.md                   # /coord skill workflow instructions
├── mcp/server.mjs                          # Stdio MCP server (apt_coordinator, 10 tools)
├── scripts/
│   ├── hook-handler.mjs                    # Completion extraction, dedup & v20 sync
│   └── run-hook.{sh,cmd}                   # Cross-platform hook launcher wrappers
├── lib/
│   ├── db.mjs                              # Native node:sqlite WAL schema & transaction lock
│   ├── engines/
│   │   ├── index.mjs                       # Execution engine registry & capability flags
│   │   ├── antigravity-engine.mjs          # Antigravity LS thread execution adapter
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # Scoped local read-only ~/.claude/projects hub
│   │   ├── claude-ssh.mjs                  # OpenSSH arg builder, path mapper & manual probe
│   │   ├── claude-ssh-packer.mjs           # Diskless stdin_review diff/file packer
│   │   ├── claude-ssh-mirror.mjs           # Incremental remote_mirror snapshot sync & GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Controlled PT_PULL_V1 diff pullback & apply
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # Two-phase per-mode & global ultimate fallback
│   ├── install-guard.mjs                   # Dual-install detector & safe removal guidance
│   ├── ls-client.mjs                       # Local ConversationService client
│   ├── memory.mjs                          # Two-tier thin index, on-demand topics & locks
│   ├── migration.mjs                       # Cross-process atomic v1.x -> v2.0.0 migration
│   ├── model-format.mjs                    # Two-tier model catalog, effort & inherit parser
│   ├── remote/                             # Optional remote gateway, Tailscale, 206 stream & diagnostics
│   ├── slash-commands.mjs                  # Inline / command & Skill discovery
│   ├── sqlite-migration.mjs                # Atomic lossless JSON -> apt.db WAL migration
│   ├── store.mjs                           # Scoped registry, thr-NNN, decisions & uiPrefs
│   ├── tasks.mjs                           # Coordinator tasks (tsk-NNN), dossiers & Todos sync
│   ├── transcript.mjs                      # Transcript parser, LRU cache & duration telemetry
│   ├── prompts.mjs                         # Mounted external prompts, model filters & peak tokens
│   ├── release-bundle.mjs                  # Offline .bundle.gz packager & verifier
│   ├── skills.mjs                          # Multi-dir Skills scan, import, .disabled toggle & safe delete
│   ├── task-todos.mjs                      # Unified markdown todo CRUD & key targeting
│   ├── updater.mjs                         # Dual-channel update checker, hot reload & updater
│   ├── update-worker.mjs                   # Detached offline bundle update worker
│   ├── version-drift.mjs                   # 65-file fingerprint & cross-process drift monitor
│   └── watchdog.mjs                        # Per-project non-blocking background patrol
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar manifest
│   ├── package.json
│   ├── main.mjs                            # Local API server (rev 52, 63 capabilities)
│   ├── index.html                          # APT board, dossiers, Todos workbench & settings
│   ├── theme.css                           # --pt-* scoped design tokens (light & dark themes)
│   ├── app.js                              # Live polling, 14 uiPrefs, 3 engines & UI state
│   └── remote/                             # Zero-inline-script pairing, shell & preload shim
├── ios/APTRemote/                          # Native SwiftUI iOS 26 Liquid Glass client
└── tests/*.test.mjs                        # Zero-dependency Node.js test suite
```

### Testing

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | License: [MIT License](./LICENSE)
