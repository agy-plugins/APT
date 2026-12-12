<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    面向 <strong>Antigravity 2.0 Desktop</strong> 的多 Agent 平行工程工作台：以單一總控會話拆分任務、非同步編排子執行緒，並集中處理待確認決策。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-零依賴%20(Node.js%20ESM)-34D399?style=flat-square" alt="零依賴" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <strong>繁體中文</strong> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 產品宣傳片

52 秒配音示範：總控拆分並派發任務，子執行緒在隔離 Git Worktree 中平行執行，待確認事項集中於右側看板處理。

https://github.com/user-attachments/assets/2aebdcf9-6c44-4e5d-83f7-0d29c2e1d100

## 3.x 七大核心能力

| 核心能力 | 功能說明 |
| --- | --- |
| 🧭 **主控執行緒與任務拆分（核心）** | 透過 `/coord` 將主會話綁定為常駐總控，負責需求拆分與子 Agent 非同步編排。程式碼修改執行緒運行在獨立 Git Worktree 分支，調研與審查執行緒以唯讀模式執行；任務完成後自動回報，經人工確認後合併至目標分支。 |
| 🧠 **知識庫與專案規則同步** | 自動提煉專案規範、架構約束與歷史經驗，維護雙層共享記憶（常駐精簡索引與按需主題文件）。新建子執行緒自動繼承專案規則，降低主控與子 Agent 幻覺。 |
| 📥 **待決策佇列** | 將阻塞確認、分支合併與執行緒封存等人工決策項集中置頂於看板，提供 1–3 個快捷操作選項並支援補充自訂指令，降低上下文切換與判斷成本。 |
| 📁 **任務檔案管理** | 為每個任務（`tsk-NNN`）建立結構化檔案，自動記錄關聯執行緒、執行時間軸與外部文件；支援背景 AI 增量整理，開啟審閱或產生衝突時提供行級 Diff 對比確認。 |
| ✅ **待辦與進度管理** | 頂欄「待辦」工作台彙整跨任務待辦項，支援清單與甘特圖（階段 / 實測時間軸）雙檢視切換，並與任務檔案及外部 `.md` 清單檔案雙向無損同步。 |
| ✨ **自適應側欄與高效互動** | 支援寬螢幕分欄與窄側邊欄自適應配置；提供劃詞引用、圖片附件、封存檢索與正倒序切換、多語言介面，以及跨重啟持久化的檢視與面板偏好。 |
| 🤖 **多引擎與三方模型支援** | 統一排程 Antigravity、Codex CLI 與 Claude Code（支援本機及 SSH 遠端執行）；支援依執行緒類型設定預設引擎與模型，並在服務不可用時自動回退至備用模型。 |

## 核心工作流

<p align="center">
  <img src="./assets/workflow-zh-TW-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
  <img src="./assets/workflow-zh-TW-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
</p>
<p align="center"><sub>人工聚焦關鍵決策；總控非同步編排編碼、唯讀調研與程式碼審查執行緒，執行結果回傳至看板統一處理。</sub></p>

## 快速開始

> 零執行期依賴，無需 `npm install`。需要 Node.js >= 22.13.0（內建 `node:sqlite`）；當系統 Node 版本不足時，Hook 自動回退至 `agy-node`。

**方式一：`npx` 安裝（推薦）** —— 將外掛複製至 `~/.gemini/config/plugins/apt`，支援在看板設定頁直接檢查並套用更新。

```bash
npx @agy-tools/apt                 # 安裝穩定版（main 分支）
npx @agy-tools/apt --channel dev   # 安裝先行版（dev 分支）
npx @agy-tools/apt doctor          # 環境診斷（git / Node / 重複安裝檢查）
npx @agy-tools/apt status          # 檢視版本、分支與更新渠道
```

<details>
<summary><strong>方式二：手動 <code>git clone</code></strong></summary>

```bash
# macOS / Linux（穩定版 main 分支）
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell（穩定版 main 分支）
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ 啟用外掛 | 2️⃣ 固定總控 | 3️⃣ 開啟看板 |
| :---: | :---: | :---: |
| 在 **Customizations → Plugins** 中啟用 **APT**。 | 在主對話輸入 `/coord` 固定為常駐專案總控。 | 點擊右上角邊欄 **`+`** 檢視進度、檔案與待辦。 |

<details>
<summary><strong>底層技術參考與協議契約（開發者參考）</strong></summary>

### MCP 總控工具（`apt_coordinator`，9 個）

| 工具名 | 作用說明 |
| --- | --- |
| `init_project_coordinator` | 將目前工作階段綁定為 `[Coordinator]`，註冊生命週期鉤子並初始化薄索引 `.agents/rules/project-memory.md` 與預設合併規範。 |
| `dispatch_thread` | 依 `threadType`（`worktree` / `readonly` / `review`）與引擎參數透過 Antigravity、`codex` 或 `claude` 背景派發執行緒，按需建立隔離 Git Worktree。 |
| `list_threads` | 依專案作用域同步並列出活躍或已封存執行緒，展示 `thr-NNN` 編號、即時 `runState`、步驟進度、Git 狀態與最新摘要。 |
| `get_thread_detail` | 局部重新整理並查詢單一執行緒的中繼資料、Git 狀態與總結，支援專案內 `thr-NNN`（相容舊 `#N`）或工作階段 UUID。 |
| `send_thread_message` | 不離開左側總控工作階段，向既有工作執行緒背景傳送追問、糾偏或補充指令。 |
| `archive_thread` | 封存已完成或廢棄執行緒，並在工作區乾淨且已合併（含 `cherry-pick` 等價提交）時安全移除 Worktree 與分支。 |
| `update_project_memory` | 維護雙層共享記憶：薄索引（`.agents/rules/project-memory.md`，`<= 60` 行）與按需專題（`.agents/memory/<topic>.md`），自動同步活躍 Worktree。 |
| `manage_decisions` | 登記、列出、解決或忽略置頂於看板的 **待決策** 卡片，支援快捷按鈕與自訂指令直接回覆（`custom_reply`）。 |
| `manage_tasks` | 建立、更新、關聯執行緒、完成與封存依專案隔離的總控任務（`tsk-NNN`），並維護任務檔案與關聯文件。 |

### 核心協議、能力矩陣與安全邊界

- **協議與持久化**：基於 `v20` 生命週期鉤子（`PreInvocation` / `PreToolUse` / `Stop`）與原生 `node:sqlite` WAL（`apt.db`），實行跨專案 Fail-Closed `thr-NNN` / `tsk-NNN` 隔離、13 項 `uiPrefs` 跨重啟 SSR 首幀持久化（`ui_prefs_persistence`）、雙層記憶智慧拆分及 `v1.x -> v2.0.0` 跨程序原子遷移與雙裝衝突守衛（`lib/migration.mjs`、`lib/install-guard.mjs`）。
- **工作台與 API 契約（`API rev 41` / `51` 項能力）**：`sidecars/threads/main.mjs` 暴露 `51` 項 `SERVER_CAPABILITIES`，核心涵蓋總控任務與標籤（`#39`、`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`）、任務檔案與 Diff 審閱（`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`）、聚合待辦工作台（`task_todos_workbench`）、工作執行緒互動與封存喚回（`#40`、`#86`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`thread_unarchive`）、語言與模型兜底（`ui_language_setting`、`model_fallback_settings`、`hot_reload_mcp`）及外部引擎與 SSH（`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`）。
- **多引擎、OpenSSH 三模式與外部工作階段**：支援 **Antigravity**（`update_steps` 與自動喚回）、**Codex CLI** 與 **Claude Code**，統一「外部工作階段」中心（`#73`，`external_sessions_hub` / `claude-external-sessions.mjs`）唯讀探索並軟封存本機 `~/.codex/sessions` 與 `~/.claude/projects`。Claude OpenSSH（`claude-ssh.mjs`）提供 `stdin_review` 無磁碟打包（`claude-ssh-packer.mjs`，後續追問自動重打包 `reviewContext` 並嚴格依主機 `per-host` 序列執行）、`remote_mirror` 增量隔離鏡像（`claude-ssh-mirror.mjs`，支援層 A `mirrorExcludePatterns` + `.aptmirrorignore` 過濾、層 B `secretScanExemptPaths` 豁免、`mirrorContentSecretScanMode` 掃描開關與受控寫回流）及 `remote_workspace` 路徑對映。
- **漂移監控與熱重載**：`lib/version-drift.mjs` 監控 `41` 個核心模組檔案，支援跨程序 MCP 執行快照比對、熱重啟待重載提醒及應用內 MCP 一鍵熱重載（`hot_reload_mcp`）。

### 3.x 與早期版本演進

- **v3.1.x**：新增聚合「待辦」工作台（清單 / 甘特雙檢視與外部 `.md` 同步）、13 鍵 `uiPrefs` 跨重啟 SSR 持久化、分模式與全域模型回退、多專案並發首屏零降級及 View D 衝突行級 Diff。
- **v3.0.0**：統一全盤視覺風格與卡片樣式，提供響應式 C+D 主從工作台（窄螢幕泳道 / 寬螢幕雙欄）及任務檔案版面配置對齊。
- **v2.x & v1.x**：確立 `v20` 協議、9 工具 `apt_coordinator`、SQLite WAL `apt.db`、雙層記憶、Codex / Claude 多引擎與 SSH 傳輸，以及 `v1.x -> v2.0.0` 無損遷移（舊狀態目錄唯讀保留）。

</details>

<details>
<summary><strong>開發版安裝、目錄結構與測試</strong></summary>

### 先行版渠道（`dev`）

乾淨的 Git 安裝可在 Sidecar **設定 → 版本與更新** 中切換 **`stable`** / **`dev`**，或使用命令列：

```bash
npx @agy-tools/apt --channel dev
# 或將既有安裝切換至 dev 分支
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### 目錄結構

```text
apt/
├── plugin.json                             # Antigravity 2.0 外掛清單
├── mcp_config.json                         # Coordinator MCP 工具服務宣告
├── hooks.json                              # PreInvocation / PreToolUse / Stop 生命週期鉤子
├── assets/
│   ├── logo.svg                            # 向量外掛與儲存庫 Logo
│   └── workflow-*.svg                      # 全 10 語種 20 張深淺色自適應工作流配圖
├── rules/AGENTS.md                         # Coordinator 與 Worktree 隔離規則
├── skills/coord/SKILL.md                   # /coord 技能工作流指引
├── mcp/server.mjs                          # Stdio MCP Server（apt_coordinator、9 工具）
├── scripts/
│   ├── hook-handler.mjs                    # 完成擷取、原子去重與 v20 指令續期
│   └── run-hook.{sh,cmd}                   # 跨平台生命週期鉤子封裝指令碼
├── lib/
│   ├── db.mjs                              # 原生 node:sqlite WAL 儲存與交易鎖
│   ├── engines/
│   │   ├── index.mjs                       # 執行引擎註冊表與能力旗標
│   │   ├── antigravity-engine.mjs          # Antigravity LS 執行緒配接器
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # 本機 ~/.claude/projects 唯讀探索與預覽
│   │   ├── claude-ssh.mjs                  # OpenSSH 參數建構、路徑對映與探測
│   │   ├── claude-ssh-packer.mjs           # SSH stdin_review 無磁碟 diff/檔案安全打包
│   │   ├── claude-ssh-mirror.mjs           # SSH remote_mirror 增量快照同步與 GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # PT_PULL_V1 受控 Diff 回流與原子套用
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # 雙階段分模式與全域模型/引擎回退器
│   ├── install-guard.mjs                   # 外掛雙裝衝突偵測與安全清理指引
│   ├── ls-client.mjs                       # 本機 ConversationService 用戶端
│   ├── memory.mjs                          # 雙層共享專案記憶與並發鎖
│   ├── migration.mjs                       # v1.x -> v2.0.0 跨程序原子無損遷移
│   ├── model-format.mjs                    # 模型目錄、思考檔位與 inherit 解析
│   ├── slash-commands.mjs                  # 內嵌 / 指令與 Skill 掃描探索
│   ├── sqlite-migration.mjs                # JSON 至 apt.db WAL 無損遷移
│   ├── store.mjs                           # 專案隔離註冊表、thr-NNN、待決策與偏好持久化
│   ├── tasks.mjs                           # 總控任務（tsk-NNN）、檔案與待辦工作台同步
│   ├── transcript.mjs                      # 工作階段日誌解析、LRU 快取與時長遙測
│   ├── updater.mjs                         # 雙渠道版本檢查、熱重載與快進更新器
│   ├── version-drift.mjs                   # 41 檔案啟動指紋與跨程序漂移偵測器
│   └── watchdog.mjs                        # 依專案獨立非阻塞背景看門狗巡檢
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 設定
│   ├── package.json
│   ├── main.mjs                            # 本機 API 服務（rev 41、51 項能力）
│   ├── index.html                          # APT 看板、任務檔案、待辦工作台與設定頁
│   ├── theme.css                           # 獨立 --pt-* 樣式表（深淺色主題）
│   └── app.js                              # 即時輪詢、13 項 uiPrefs、三引擎與互動狀態
└── tests/*.test.mjs                        # 零依賴 Node.js 自動化測試套件
```

### 執行測試

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

友情連結：[LINUX DO - 新的理想型社區](https://linux.do) | 開源協議：[MIT License](./LICENSE)
