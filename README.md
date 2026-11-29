<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="Project Threads Logo" />

  <h1>Antigravity Project Threads</h1>

  <p>
    Protect your attention and keep parallel AI development calm and orderly in <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v1.3.3-38BDF8?style=flat-square" alt="Version v1.3.3" />
    <img src="https://img.shields.io/badge/dependencies-zero%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zero Dependencies" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a>
  </p>
</div>

---

## Highlights

| Feature | What You Get |
| --- | --- |
| 🧭 **Calm Coordinator** | Keep your main window focused on scoping and decisions, with one-click batch archiving for ready Worktrees. |
| 🌿 **3-Track Parallelism** | Run Worktree edits, zero-copy research, and cross-model reviews with live runtime duration and dedicated defaults. |
| 🤖 **Antigravity + Codex CLI** | Run tasks on Antigravity or external **Codex CLI** with unified per-mode defaults, offline catalog fallback, inline preview, and one-click setup. |
| 📥 **Pending Decisions** | Completed threads report back automatically; act with quick buttons or send custom instructions directly. |
| 👀 **Inline Preview & / Skills** | Inspect live steps, trigger `/skills` and commands, stop runs, or switch models with next-message draft cues while watchdog patrols stalls. |
| 🧠 **Layered Project Memory** | Strict per-project `thr-NNN` isolation with a lean index, on-demand topics, and one-click AI splitting for legacy memory. |
| 🔄 **Rebind & Drift Guard** | Switch Coordinators in one click, filter archived pending-cleanup Worktrees, update safely, and spot reload drift clearly. |

## Core Workflow

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="Antigravity Project Threads Core Workflow" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="Antigravity Project Threads Core Workflow" />
</p>
<p align="center"><sub>You decide, the Coordinator dispatches across Worktree, Read-Only, and Review tracks, and results flow back to the board for one-click action.</sub></p>

## Quick Start

> Zero external dependencies—runs natively on Antigravity 2.0's built-in Node.js ESM runtime (no `npm install`).

```bash
# macOS / Linux (stable main branch)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/project-threads
```

```powershell
# Windows PowerShell (stable main branch)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\project-threads"
```

| 1️⃣ Enable Plugin | 2️⃣ Pin Coordinator | 3️⃣ Open the Board |
| :---: | :---: | :---: |
| Enable **Project Threads** under **Customizations → Plugins**. | Type `/coord` in your main chat to pin it as the always-on Coordinator. | Click **`+`** in the top-right sidebar for live status, preview, and decisions. |

<details>
<summary><strong>MCP Tools & Technical Details</strong></summary>

### MCP Tools (`project-threads_coordinator`, 8 Tools)

| Tool | Purpose |
| --- | --- |
| `init_project_coordinator` | Bind the current session as `[Coordinator]`, attach lifecycle hooks, and initialize thin-index `.agents/rules/project-memory.md` with default merge/archive rules. |
| `dispatch_thread` | Spawn an isolated background thread (`worktree` / `readonly` / `review`) via Antigravity `ConversationService` or external `codex` CLI (`engine`, `reasoningEffort`, `sandboxMode`), creating a Git Worktree when needed and injecting matched topic recommendations. |
| `list_threads` | Sync and list active or archived threads scoped to the current project with per-project `thr-NNN` IDs, `runState`, step progress, Git status, and latest summary. |
| `get_thread_detail` | Refresh and inspect full metadata, Git status, and summary for a single thread by project-local `thr-NNN` (legacy `#N` supported) or conversation UUID. |
| `send_thread_message` | Send a follow-up instruction to an existing Worker Thread in the background without leaving `[Coordinator]`. |
| `archive_thread` | Archive a thread and safely remove its clean, merged (including `cherry-pick` equivalent) Git Worktree and branch. |
| `update_project_memory` | Read, list, append, replace, or delete two-tier memory: thin index (`.agents/rules/project-memory.md`, `<= 60` lines) and on-demand topic files (`.agents/memory/<topic>.md`), syncing active Worktrees automatically. |
| `manage_decisions` | Register (`add`), list (`list`), clear (`resolve`), or hide (`dismiss`) pinned **Pending Decisions** supporting 1–3 quick buttons and free-text custom instruction replies (`custom_reply`). |

### Architecture & Workflow Mechanics

- **Protocol `v18` & Coordinator Rebinding**: Guarded by `PreInvocation` / `PreToolUse` / `Stop` hooks. Rebinding (**`Switch`** / **`Switch to This`**) migrates active threads and pending explicit decisions without replaying stale idle callbacks, while retired sessions receive a retired notice and write guard.
- **Mode-Aware Archiving, Batch Cleanup & Decisions**: Read-only and Review threads can archive autonomously after reporting; Worktree threads remain open until user acceptance and recognize both regular merges and `cherry-pick` commits before removing clean Worktrees under `../.worktrees/<repo>/<thread-slug>`. A coordinator-level **`Archive Ready`** header button re-verifies clean, merged Worktrees on the server and dispatches a structured `[BOARD_ACTION]` batch archive request via `#pt-modal`, while the Archived card adds an **`All / Pending Worktree`** filter pill with live counts (zero LS/Git subprocess overhead for archived threads). Explicit decision cards support `send_coordinator`, `archive_thread`, `dismiss`, and inline `custom_reply` (with idempotent claiming and post-resolve `merge_ready` suppression), deduplicated against automatic Worktree hints.
- **Two-Tier Shared Project Memory & AI Splitting**: Keeps `.agents/rules/project-memory.md` as a concise thin index (`<= 60` lines / `~4KB`) with module details in on-demand `.agents/memory/<topic>.md` files matched by keywords on dispatch. Supports lossless one-click migration of legacy flat memory (preserving a verified `legacy` archive with atomic rollback and a clarified local-only archive modal), a **`Split with AI`** action on `legacy` topic cards (`[LEGACY_TOPIC_SPLIT_REQUEST]`) to decompose into semantic topics and clean up `legacy`, managed merge/archive conventions, and per-repo file locks.
- **Fail-Closed Isolation, Watchdog & Front-Loaded Live Steps**: Scopes threads, bindings, decisions, and memory via live `GetConversation` metadata and the Git repository root (`get_thread_detail`, `send_thread_message`, and `archive_thread` require project scope unless passing `scope: "*"`; project-local `thr-NNN` and legacy `#N` lookups are strictly scoped to the project). A per-project non-blocking background watchdog (`lib/watchdog.mjs`) patrols stalled runs, long background `run_command` tasks, and state mismatches with snooze, cooldown, and atomic claim dedup, while worker prompts front-load `update_steps` first-turn parallel step-checklist guidance for clearer live progress tracking.
- **3-Mode Models, Slash Skills, Duration Telemetry & Native Preview**: Two-tier model family + thinking effort selector with mid-thread model switching showing a **"Next message uses ..."** draft pill and one-click reset, unified **`Extra High`** normalization, three independent mode defaults (Worktree / Read-Only / Review), first-class **`inherit` (Follow Coordinator)** resolution, inline `/` slash command and Skill autocomplete (`lib/slash-commands.mjs`) with `[pt-skill-trigger]` injection and main-window handoff banners for host commands, and zero-extra-RPC token/compaction plus multi-turn, live-ticking, and archive-frozen runtime duration telemetry. The Swarm-styled board uses `--pt-*` scoped tokens, structured status chips and card metadata, real Antigravity project names via `ReadProject`, stabilized `.chat-stream` / `.trace-box` layouts, 1:1 inline **`Preview`** drawers with live stop/cancel control, **`Open ↗`** pop-out, and automatic `English / 简体中文 / 繁體中文` locale sync.
- **Independent Codex CLI Execution Engine, Unified Settings & Inline Preview (`#27`, `#30`, `#31`, `#34`)**: Runs outside Antigravity LS directly in isolated Git Worktrees (or read-only/review scopes) via local `codex exec` / `codex exec resume` (`lib/engines/`), statically unwrapping Windows npm `codex.js` shims directly to native `codex.exe` (`native-from-shim`) and preferring genuine CUI `node.exe` over GUI hosts (with 60s aligned probe caching) to eliminate console window flashes, while unifying step progress, usage telemetry, accurate turn/thinking duration, 1:1 inline **`Preview`** (with follow-up, live cancel/stop, `openInMain: false`, running follow-up guard with draft preservation, sessionless turn-1 retry fallback, redacted `turn-NNN.stderr.log` error surfacing, board error alerting, multi-file safe diff pills, head+tail command output with exit badges, sandbox badge, copyable `codex resume <sessionId>`, probe warm-up, empty-effort highlight, and Codex-scoped `/` slash filtering), Watchdog PID patrolling (`codex_process_failed` recovery), and Coordinator completion callbacks inside the same board. Uses a unified top **Default Worker Thread Models & Engines** card for per-mode (`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` atomic saves (`codex.modeModels.*`, backward compatible with `codex.defaultModel`), aligns `+ New` mode hints, and resolves a 3-tier zero-billing offline model catalog (`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`) without clobbering unsaved drafts on probe refresh. Enforces fail-closed `worktree_removed` isolation if a deleted Worktree thread receives a follow-up, locks `readonly`/`review` to `read-only` (explicit `#pt-modal` confirmation for `danger-full-access`), and provides `/api/codex_probe` guidance plus whitelisted `@openai/codex` one-click install (`POST /api/codex_install`, `shell: false`, strips host IPC credentials, and verifies `action === "codex_install"`).
- **Compact Polling, Memory Caps & Version-Drift Reload Guard**: Slims high-frequency `/api/state` payloads by omitting heavy `taskPrompt` / archived lists / memory bodies (with on-demand fetching and lazy UI rendering), enforces a 48 MB + 256-entry Transcript LRU cache, a 16 MB + 128-entry Codex events LRU cache, and automatic `sync-claims/` cleanup, and pairs safe dual-channel **`stable`** (`origin/main` / `vX.Y.Z`) / **`dev`** (`origin/dev` pre-releases) updates (`--ff-only`, never `git reset --hard`) with 25-file `lib/version-drift.mjs` monitoring (including `lib/engines/*.mjs`) and `<meta name="pt-client-boot">` bidirectional reload drift detection that surfaces a persistent board reload banner and deduplicated MCP reload notices.

</details>

<details>
<summary><strong>Dev Channel, Project Structure & Testing</strong></summary>

### Development & Pre-Release Channel (`dev`)

You can switch between **`stable`** and **`dev`** inside Sidecar **Settings → Version & Updates** (for clean Git installs), or use Git directly:

```bash
# Clone dev branch directly
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/project-threads

# Or switch an existing install to dev
cd ~/.gemini/config/plugins/project-threads && git fetch origin && git checkout dev && git pull
```

### Project Structure

```text
project-threads/
├── plugin.json                 # Antigravity 2.0 plugin manifest
├── mcp_config.json             # Coordinator MCP server registration
├── hooks.json                  # PreInvocation / PreToolUse / Stop lifecycle hooks
├── assets/
│   ├── logo.svg                # Vector plugin & repository logo
│   └── workflow-*.svg          # Theme-aware trilingual 3-track workflow diagrams
├── rules/AGENTS.md             # Persistent Coordinator & Worktree isolation rules
├── skills/coord/SKILL.md       # /coord skill workflow instructions
├── mcp/server.mjs              # Stdio MCP server (8 orchestration tools & drift notice)
├── scripts/
│   ├── hook-handler.mjs        # Completion extraction, atomic dedup, retired guard & v18 sync
│   └── run-hook.{sh,cmd}       # Cross-platform hook launcher wrappers
├── lib/
│   ├── engines/
│   │   ├── index.mjs           # Execution engine registry, capability flags & normalization
│   │   ├── antigravity-engine.mjs # Antigravity LS thread execution adapter
│   │   ├── codex-engine.mjs    # Codex CLI exec/resume runner, PID tracking & label formatting
│   │   ├── codex-client.mjs    # Zero-cost env probe, offline catalog, auth & safe npm installer
│   │   └── codex-events.mjs    # JSONL event stream parser, 16MB LRU cache & telemetry
│   ├── ls-client.mjs           # Local ConversationService / LanguageServerService client
│   ├── memory.mjs              # Two-tier thin index, on-demand topics, locks & lossless migration
│   ├── model-format.mjs        # Two-tier model catalog, effort formatting & inherit resolution
│   ├── slash-commands.mjs      # Inline / command & Skill discovery, catalog cache & trigger builder
│   ├── store.mjs               # Scoped registry, thr-NNN sequences, decisions, duration & batch actions
│   ├── transcript.mjs          # Transcript parser, 48MB LRU cache, async task/step & duration telemetry
│   ├── updater.mjs             # Dual-channel update checker & safe fast-forward local updater
│   ├── version-drift.mjs       # 25-file startup fingerprint & version-drift reload detector
│   └── watchdog.mjs            # Per-project non-blocking background patrol & stall recovery
├── sidecars/threads/
│   ├── sidecar.json            # Auxiliary Pane Sidecar manifest
│   ├── package.json
│   ├── main.mjs                # Local API server (rev 15), compact state, drift check & Codex routes
│   ├── index.html              # Swarm-styled board, Pending Decisions, drift banner, filters & preview
│   ├── theme.css               # --pt-* scoped design tokens (light & dark themes)
│   └── app.js                  # Live polling, slash menu, draft model, Codex settings, batch archive & i18n
└── tests/*.test.mjs            # Zero-dependency Node.js test suite
```

### Testing

```bash
node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | License: [MIT License](./LICENSE) © 2026 [ShawnJim](https://github.com/ShawnJim)
