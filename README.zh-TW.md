<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    面向 <strong>Antigravity 2.0 Desktop</strong> 的多 Agent 平行工程工作台：以單一總控會話拆分任務、非同步編排子執行緒，並集中處理待確認決策。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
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

## 核心能力

| 能力模組 | 核心機制 |
| --- | --- |
| 🧭 **主控與子執行緒編排** | `/coord` 綁定常駐總控，非同步派發三類子執行緒：獨立 Git Worktree 編碼、唯讀排查與程式碼評審；結果自動回傳，人工確認後合併至主分支。 |
| 🧠 **專案知識庫與規則同步** | 維護常駐索引與按需主題兩級共享記憶，自動提取並同步專案規則至各子執行緒，約束模型輸出範圍、降低幻覺。 |
| 📥 **決策看板** | 集中展示需人工介入的阻塞項、合併與封存請求；每項提供快捷操作與自訂回覆入口。 |
| 📁 **任務檔案管理** | 依任務（`tsk-NNN`）自動維護關聯執行緒、執行時間軸與參考文件；支援背景增量更新及衝突 / 審核模式下的逐行 Diff 確認。 |
| ✅ **待辦與進度追蹤** | 跨任務彙整待辦事項，支援清單與甘特圖（階段 / 實測時間軸）檢視，與任務檔案及外部 `.md` 清單檔案雙向無損同步。 |
| ✨ **桌面側欄與互動體驗** | 寬螢幕分欄與窄側欄自適應；支援劃詞引用、圖片附件、已封存搜尋與正倒序、多語言切換及本機持久化偏好。 |
| 🤖 **三方模型與多引擎** | 整合 Antigravity、Codex CLI 與 Claude Code（本機與 SSH 遠端）；支援依執行緒類型設定預設引擎 / 模型及不可用時自動回退。 |

## 架構與核心工作流

<p align="center">
  <img src="./assets/workflow-zh-TW-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 架構與核心工作流" />
  <img src="./assets/workflow-zh-TW-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 架構與核心工作流" />
</p>
<p align="center"><sub>總控負責任務拆分、知識庫同步與執行緒編排；三軌子執行緒平行執行後將決策與進度回傳看板。</sub></p>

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

### MCP 總控工具（`apt_coordinator`，10 個）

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
| `manage_task_todos` | 對任務檔案 Markdown 待辦執行行級 CRUD（`list` / `insert` / `update` / `delete` / `batch`），依穩定鍵精確尋址。 |

### 核心協議、能力矩陣與安全邊界

- **協議與持久化**：基於 `v20` 生命週期鉤子（`PreInvocation` / `PreToolUse` / `Stop`，`DIRECTIVE_VERSION = 28`）與原生 `node:sqlite` WAL（`apt.db`），實行跨專案 Fail-Closed `thr-NNN` / `tsk-NNN` 隔離、14 項 `uiPrefs` 跨重啟 SSR 首幀持久化（`ui_prefs_persistence`）、雙層記憶智慧拆分與一鍵 AI 整理（`memory_tidy`）及 `v1.x -> v2.0.0` 跨程序原子遷移與雙裝衝突守衛（`lib/migration.mjs`、`lib/install-guard.mjs`）。
- **工作台與 API 契約（`API rev 52` / `63` 項能力）**：`sidecars/threads/main.mjs` 暴露 `63` 項 `SERVER_CAPABILITIES`，核心涵蓋總控任務與標籤（`#39`、`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`）、任務檔案與 Diff 審閱（`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`）、聚合待辦工作台（`task_todos_workbench`）、工作執行緒互動與封存喚回（`#40`、`#86`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`thread_unarchive`）、語言、記憶整理、提示詞掛載、技能管理、更新器與模型兜底（`ui_language_setting`、`model_fallback_settings`、`hot_reload_mcp`、`memory_tidy`、`update_dismiss_and_fallback`、`detached_bundle_update`、`controlled_sidecar_restart`、`prompt_mounts`、`prompt_mounts_model_filter`、`skills_panel`、`skills_manage`）及外部引擎與 SSH（`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`、`remote_access_gateway`、`remote_access_tailscale_serve`、`remote_access_streaming_and_attachments`、`remote_access_client_diagnostics`）。
- **多引擎、OpenSSH 三模式與外部工作階段**：支援 **Antigravity**（`update_steps` 與自動喚回）、**Codex CLI** 與 **Claude Code**，統一「外部工作階段」中心（`#73`，`external_sessions_hub` / `claude-external-sessions.mjs`）唯讀探索並軟封存本機 `~/.codex/sessions` 與 `~/.claude/projects`。Claude OpenSSH（`claude-ssh.mjs`）提供 `stdin_review` 無磁碟打包（`claude-ssh-packer.mjs`，後續追問自動重打包 `reviewContext` 並嚴格依主機 `per-host` 序列執行）、`remote_mirror` 增量隔離鏡像（`claude-ssh-mirror.mjs`，支援層 A `mirrorExcludePatterns` + `.aptmirrorignore` 過濾、層 B `secretScanExemptPaths` 豁免、`mirrorContentSecretScanMode` 掃描開關與受控寫回流）及 `remote_workspace` 路徑對映。
- **漂移監控與熱重載**：`lib/version-drift.mjs` 監控 `65` 個核心模組檔案，支援跨程序 MCP 執行快照比對、熱重啟待重載提醒及應用內 MCP 一鍵熱重載（`hot_reload_mcp`）。

### 3.x 與早期版本演進

- **v3.2.0-rc.2**（`dev` 先行版）：新增技能管理模組 Phase 1 與 Phase 2（`tsk-102` / `tsk-104`、`skills_panel`、`skills_manage`），複用「知識庫」分頁新增第 3 子分頁「技能」，提供多目錄與 Windows Junction 安全掃描、三引擎原生可見性標註、Worktree `.agents/.claude/.codex/skills` 同步、派發抽屜輕量橋接、外部目錄匯入（專案安全複製 / 全域複製或 Junction，雙路徑防自環）、`.disabled` 目錄級原子無損停用/啟用、軟連結/Junction 僅解綁入口安全刪除、`builtin`/`plugin` `403` 唯讀保護、`/` 選單快取連動及遠端雙角色 `403` 封鎖（`REMOTE_BLOCKED_ROUTES`）；新增第三方本機聚合 MCP（如 `agy-fast`）相容雙重護欄，在總控與唯讀檔案重新整理執行緒經 `PreToolUse` 攔截寫入/執行類第三方 MCP 工具（零 DB 開銷放行 `apt_coordinator` 與唯讀工具），並在 Worktree 提示詞與 `rules/AGENTS.md` 強制支援 `cwd` 的本機 MCP 工具明確傳入隔離 Worktree 絕對路徑；同步 `API rev 52`（`63` 項能力 / `65` 個漂移監控檔案）。
- **v3.2.0-rc.1**（`dev` 先行版）：新增外部提示詞掛載、模型萬用字元比對與依模型 / 角色單次生效峰值 Token 估算（`tsk-100`、`prompt_mounts`、`prompt_mounts_model_filter`）、知識庫薄索引與專題一鍵 AI 整理（`tsk-099`、`memory_tidy`、`DIRECTIVE_VERSION = 28`）、更新器代理適配與 403/429 回退 / 忽略策略 / 離線 `.bundle.gz` 獨立更新 Worker 及受控 Sidecar 重啟（`tsk-096`）、`manage_task_todos` MCP 工具（增至 10 工具）與檔案結構化 Delta 合併（`#97`）、伴侶軌道跨區域連動（`tsk-094`）、甘特左欄拖曳調寬與 14 項 `uiPrefs`（`tsk-095`）、Windows `atomic-fs` 寫入重試加固、iOS APTRemote 窄螢幕修正，以及 `API rev 50`（`61` 項能力 / `64` 個漂移監控檔案）。
- **v3.1.0**：新增內建可選遠端存取模組（`#95`：零預設開銷按需懶載入 `lib/remote/*`、Tailscale Serve 安全自動託管、12 MB 附件、Fail-Closed 206 即時串流、非同步分層 gzip、`sinceStamp` 99.86% 省流、端側去識別診斷日誌上報與原生 iOS 26 Liquid Glass 用戶端）、聚合「待辦」工作台（`#94`：清單 / 甘特雙檢視與外置 `.md` 清單雙向無損同步）、多專案並發防假未綁定與 13 鍵 `uiPrefs` 跨重啟 SSR 持久化（`#93`）、View D 衝突行級 Diff、分模式與全域兜底模型回退（`#92`）、並發與記憶體效能最佳化（`#90`/`#91`）、`API rev 45`（`55` 項能力 / `55` 項漂移監控檔案）及 10 語種 README 與 20 張工作流 SVG 重構。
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
├── mcp/server.mjs                          # Stdio MCP Server（apt_coordinator、10 工具）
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
│   ├── remote/                             # 可選遠端閘道、Tailscale、206 串流與去識別診斷
│   ├── slash-commands.mjs                  # 內嵌 / 指令與 Skill 掃描探索
│   ├── sqlite-migration.mjs                # JSON 至 apt.db WAL 無損遷移
│   ├── store.mjs                           # 專案隔離註冊表、thr-NNN、待決策與偏好持久化
│   ├── tasks.mjs                           # 總控任務（tsk-NNN）、檔案與待辦工作台同步
│   ├── transcript.mjs                      # 工作階段日誌解析、LRU 快取與時長遙測
│   ├── prompts.mjs                         # 外部提示詞掛載、模型比對與單次峰值 Token 預算
│   ├── release-bundle.mjs                  # 離線 .bundle.gz 打包與校驗
│   ├── skills.mjs                          # 多目錄技能掃描、匯入、.disabled 無損啟停與安全刪除
│   ├── task-todos.mjs                      # 統一 Markdown 待辦行級 CRUD 與穩定鍵尋址
│   ├── updater.mjs                         # 雙渠道版本檢查、熱重載與快進更新器
│   ├── update-worker.mjs                   # 獨立程序離線更新 Worker
│   ├── version-drift.mjs                   # 65 檔案啟動指紋與跨程序漂移偵測器
│   └── watchdog.mjs                        # 依專案獨立非阻塞背景看門狗巡檢
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 設定
│   ├── package.json
│   ├── main.mjs                            # 本機 API 服務（rev 52、63 項能力）
│   ├── index.html                          # APT 看板、任務檔案、待辦工作台與設定頁
│   ├── theme.css                           # 獨立 --pt-* 樣式表（深淺色主題）
│   ├── app.js                              # 即時輪詢、14 項 uiPrefs、三引擎與互動狀態
│   └── remote/                             # 零內嵌指令碼配對頁、遠端殼與橋接墊片
├── ios/APTRemote/                          # 原生 SwiftUI iOS 26 Liquid Glass 用戶端
└── tests/*.test.mjs                        # 零依賴 Node.js 自動化測試套件
```

### 執行測試

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

友情連結：[LINUX DO - 新的理想型社區](https://linux.do) | 開源協議：[MIT License](./LICENSE)
