<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="Project Threads Logo" />

  <h1>Antigravity Project Threads</h1>

  <p>
    管理你的注意力，讓 <strong>Antigravity 2.0 Desktop</strong> 的多 Agent 平行開發井然有序。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v1.3.3-38BDF8?style=flat-square" alt="Version v1.3.3" />
    <img src="https://img.shields.io/badge/dependencies-零依賴%20(Node.js%20ESM)-34D399?style=flat-square" alt="零依賴" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <strong>繁體中文</strong>
  </p>
</div>

---

## 核心亮點

| 亮點 | 帶來的體驗 |
| --- | --- |
| 🧭 **總控專注決策** | 主窗常駐總控專攻拆解與拍板，支援一鍵喚起總控批次封存已合併的乾淨 Worktree。 |
| 🌿 **三軌隔離並行** | Worktree 改程式、唯讀零拷貝調研與獨立 Review 審查三軌並行，即時統計多輪執行時長。 |
| 🤖 **雙引擎自由調度** | 支援 Antigravity 與獨立 **Codex CLI** 雙執行引擎，頂部統一設定引擎/模型/檔位，支援離線目錄兜底與內嵌預覽。 |
| 📥 **待決策一鍵收口** | 完工自動彙總置頂，支援快捷按鈕一鍵回應或直接輸入自訂指令。 |
| 👀 **內嵌預覽與 / 技能** | 側欄 1:1 預覽與 `/` 補全 Skill，支援中止執行、切模型「下則生效」還原與看門狗巡檢。 |
| 🧠 **分層共享記憶** | 多專案獨立 `thr-NNN` 隔離，薄索引配按需專題知識庫，支援 `legacy` 一鍵 AI 智慧拆分。 |
| 🔄 **換綁與漂移守護** | 一鍵換綁總控、依待清理 Worktree 篩選封存、雙渠道安全升級並於頂欄明確提示版本漂移。 |

## 核心工作流

<p align="center">
  <img src="./assets/workflow-zh-TW-light.svg#gh-light-mode-only" width="100%" alt="Antigravity Project Threads 核心工作流" />
  <img src="./assets/workflow-zh-TW-dark.svg#gh-dark-mode-only" width="100%" alt="Antigravity Project Threads 核心工作流" />
</p>
<p align="center"><sub>你只管拍板，總控按需派發程式、唯讀與審查三軌並行執行緒，結果自動回流看板一鍵處理。</sub></p>

## 快速開始

> 零外部依賴，直接基於 Antigravity 2.0 內建 Node.js ESM 執行，無需 `npm install`。

```bash
# macOS / Linux（穩定版 main 分支）
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/project-threads
```

```powershell
# Windows PowerShell（穩定版 main 分支）
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\project-threads"
```

| 1️⃣ 啟用外掛 | 2️⃣ 固定總控 | 3️⃣ 開啟看板 |
| :---: | :---: | :---: |
| 在 **Customizations → Plugins** 中啟用 **Project Threads**。 | 在主對話輸入 `/coord`，固定為常駐專案總控。 | 點擊右上角邊欄 **`+`**，檢視進度、內嵌預覽並處理待決策。 |

<details>
<summary><strong>MCP 工具與底層機制（開發者參考）</strong></summary>

### MCP 總控工具（`project-threads_coordinator`，8 個）

| 工具名稱 | 作用說明 |
| --- | --- |
| `init_project_coordinator` | 將目前工作階段綁定為 `[Coordinator]`，註冊生命週期鉤子並初始化薄索引 `.agents/rules/project-memory.md` 與預設合併規範。 |
| `dispatch_thread` | 依 `threadType`（`worktree` / `readonly` / `review`）與執行引擎（可選 `engine`、`reasoningEffort`、`sandboxMode`）透過 Antigravity `ConversationService` 或獨立 `codex` CLI 背景派發執行緒，依需建立隔離 Git Worktree 並推薦匹配專題。 |
| `list_threads` | 依專案作用域同步並列出活躍或已封存執行緒，顯示專案內 `thr-NNN` 編號、即時 `runState`、步驟進度、Git 狀態與最新摘要。 |
| `get_thread_detail` | 僅局部重新整理並查詢單一執行緒的中繼資料、Git 狀態與總結，支援專案內 `thr-NNN`（相容舊 `#N`）或會話 UUID。 |
| `send_thread_message` | 不切走左側總控工作階段，向既有工作執行緒背景傳送追問、糾偏或補充指令。 |
| `archive_thread` | 封存已完成或廢棄的執行緒，並於工作區乾淨且已合併（含 `cherry-pick` 等價提交）時安全移除 Worktree 與分支。 |
| `update_project_memory` | 讀取、列出、附加、重寫或刪除雙層共享記憶：薄索引（`.agents/rules/project-memory.md`，`<= 60` 行）與按需專題（`.agents/memory/<topic>.md`），自動同步至所有活躍 Worktree。 |
| `manage_decisions` | 登記（`add`）、列出（`list`）、解決（`resolve`）或忽略（`dismiss`）置頂於右側看板的 **待決策** 卡片，支援 1–3 個快捷按鈕與自訂指令直接回覆（`custom_reply`）。 |

### 核心機制與工程約定

- **`v18` 協議與總控換綁**：由 `PreInvocation` / `PreToolUse` / `Stop` 鉤子守護；看板 **`切換總控`** / **`換綁目前`** 平滑遷移本專案活躍執行緒與顯式待決策（避免觸發歷史閒置執行緒回呼雪崩），退場舊總控收到提示並攔截過期單執行緒寫入操作。
- **依模式封存、批次清理與待決策收口**：唯讀與 Review 執行緒回報後可自主封存；Worktree 程式碼執行緒（位於 `../.worktrees/<repo>/<thread-slug>`）保留至使用者驗收通過後自動封存，並相容一般合併與 `cherry-pick` 清理。工作執行緒標題列提供總控級 **`一鍵封存`** 按鈕，經 `#pt-modal` 確認並由後端即時覆核後向總控發送結構化 `[BOARD_ACTION]` 批次清理乾淨已合併 Worktree；已封存頁籤新增 **`全部 / 待清理 Worktree`** 膠囊篩選器與即時計數（對無工作樹封存保持零 LS/Git 輪詢開銷）。顯式決策支援 `send_coordinator` / `archive_thread` / `dismiss` 快捷按鈕與內嵌 `custom_reply` 自訂指令回覆（具備冪等認領與解決後 `merge_ready` 回彈抑制），並與 Worktree 自動提示依執行緒去重。
- **雙層共享專案記憶與 AI 智慧拆分**：將 `.agents/rules/project-memory.md` 保持為常駐薄索引（`<= 60` 行 / `~4KB`），模組細節沉澱至按需 `.agents/memory/<topic>.md` 並於派發時依關鍵字自動推薦。支援存量單檔記憶一鍵無損升級（保留驗證通過的 `legacy` 封存與原子回滾，並明確封存彈窗僅重設本地狀態）、在 `legacy` 專題卡片一鍵觸發 **`智慧拆分`**（`[LEGACY_TOPIC_SPLIT_REQUEST]`，由總控語意拆分並自動清理舊封存）、受控預設合併規範以及跨程序檔案鎖保護。
- **Fail-Closed 隔離、背景看門狗與前置步驟引導**：基於即時 `GetConversation` 中繼資料與 Git 主儲存庫根執行跨專案隔離（`get_thread_detail` / `send_thread_message` / `archive_thread` 預設強制檢核作用域，除非顯式傳入 `scope: "*"`；專案內 `thr-NNN` 與相容舊 `#N` 檢索均嚴格限定於目前專案）。內建依專案獨立運作的非阻塞背景看門狗（`lib/watchdog.mjs`），巡檢長時卡滯、非同步 `run_command` 任務與狀態失配並支援靜默、冷卻與原子認領去重；`buildWorkerPrompt` 頂部前置 `update_steps` 首輪並行引導，讓即時進度清單更穩定可見。
- **三檔預設模型、斜線技能、時長遙測與原生預覽**：兩級模型家族 + 思考檔位懸浮選擇器支援執行緒中途切模型，明確展示「下一則訊息生效」草稿態橫幅與一鍵還原，配合 `Extra High` 全鏈路正規化、三檔獨立預設模型（Worktree / 唯讀 / Review）與原生 **`inherit`（跟隨總控）**；內嵌預覽支援 `/` 斜線指令與 Skill 補全（`lib/slash-commands.mjs`、`[pt-skill-trigger]` 觸發區塊注入及主視窗專屬命令接力橫幅）；零額外 RPC 顯示 Token 總計、壓縮線進度、壓縮次數以及多輪累計/執行中即時遞增/封存凍結時長統計。Swarm 風格看板採用 `--pt-*` 獨立權杖、結構化狀態摘要與卡片中繼資料徽章、`ReadProject` 真實專案名、防摺疊裁剪的 `.chat-stream` / `.trace-box` 版面、1:1 內嵌 **`Preview`** 抽屜（支援即時停止取消）與 **`Open ↗`** 彈出，介面自動跟隨 `English / 简体中文 / 繁體中文`。
- **獨立 Codex CLI 外部執行引擎、統一設定與內嵌預覽（`#27`、`#30`、`#31`、`#34`）**：脫離 Antigravity LS 直接在隔離 Git Worktree（或唯讀/審查作用域）中調度本機 `codex exec` / `codex exec resume`（`lib/engines/`），於 Windows 下靜態解包 npm `codex.js` shim 直連原生 `codex.exe`（`native-from-shim`）並優先選用真 CUI `node.exe`（配合前後端 60s 探針快取對齊）根治主控台黑框閃爍，並於同一看板統一追蹤步驟進度、遙測用量、精確輪次/思考時長、1:1 內嵌 **`Preview`**（支援追問、即時取消、`openInMain: false`、執行態追問禁發保護與草稿零遺失、首輪無 `sessionId` 退化續跑、脫敏 `turn-NNN.stderr.log` 尾行報錯回顯與看板錯誤告警、多檔安全 Diff 藥丸與 `file:///` 連結、命令首尾輸出保留與非零結束碼徽章、沙盒徽章、複製 `codex resume <sessionId>`、探針預熱、空檔位高亮與 Codex `/` 斜線過濾）、看門狗 PID 巡檢（`codex_process_failed` 異常退出識別）與總控完成回呼。設定頁頂部統一「預設工作執行緒模型與執行引擎」卡片為 `worktree` / `readonly` / `review` 提供 `[引擎] + [模型] + [檔位]` 原子儲存（新增 `codex.modeModels.*` 並相容舊 `codex.defaultModel`），去重下方 Codex 執行態卡片並對齊 `+ 新增` 模式預設提示；後端落地三層零計費離線模型目錄兜底（`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`），重探重新整理目錄時不覆寫未儲存草稿。對已刪 Worktree 追問強制觸發 `worktree_removed` fail-closed 隔離保護（嚴禁回退主倉），`readonly` / `review` 鎖定 `read-only`（`danger-full-access` 須經 `#pt-modal` 風險彈窗確認），並提供 `/api/codex_probe` 缺失/登入引導與固定參數白名單的一鍵安裝 `@openai/codex`（`POST /api/codex_install`，停用 `shell`、剝離宿主 IPC 憑證並檢核 `action === "codex_install"`）。
- **載荷瘦身、記憶體上限與版本漂移守護**：精簡高頻輪詢 `/api/state` 載荷（剔除大塊 `taskPrompt` / 封存全量與記憶正文，按需延遲載入與延遲算繪）、為 Transcript 與 Codex 事件 LRU 快取分別設立 48 MB / 256 條目與 16 MB / 128 條目雙上限及 `sync-claims/` 自動清理；雙渠道更新器支援 **`stable`**（`origin/main` / `vX.Y.Z`）與 **`dev`**（`origin/dev` 先行版）安全 `--ff-only` 升級（絕不執行 `git reset --hard`），配合涵蓋 `25` 個核心檔案（含 `lib/engines/*.mjs`）的 `lib/version-drift.mjs` 監控與 `<meta name="pt-client-boot">` 雙向版本漂移偵測，於主看板頂欄常駐提示重載橫幅（跨重開保留更新態）並在 MCP 回應中去重附帶重載提示。

</details>

<details>
<summary><strong>開發版安裝、目錄結構與測試</strong></summary>

### 開發版 / 先行版渠道（`dev`）

乾淨的 Git 安裝可直接於 Sidecar **設定 → 版本與更新** 中切換 **`stable`** / **`dev`**，亦可使用命令列：

```bash
# 直接複製 dev 分支
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/project-threads

# 或將既有安裝切換至 dev 分支
cd ~/.gemini/config/plugins/project-threads && git fetch origin && git checkout dev && git pull
```

### 目錄結構

```text
project-threads/
├── plugin.json                 # Antigravity 2.0 外掛清單
├── mcp_config.json             # Coordinator MCP 工具服務宣告
├── hooks.json                  # PreInvocation / PreToolUse / Stop 生命週期鉤子
├── assets/
│   ├── logo.svg                # 向量外掛與儲存庫 Logo
│   └── workflow-*.svg          # 深淺色自適應三語三軌工作流配圖
├── rules/AGENTS.md             # Coordinator 與 Worktree 隔離規則
├── skills/coord/SKILL.md       # /coord 技能工作流指引
├── mcp/server.mjs              # Stdio MCP Server（8 個總控編排工具與漂移提醒）
├── scripts/
│   ├── hook-handler.mjs        # 完成擷取、原子去重、舊總控保護與 v18 指令續期
│   └── run-hook.{sh,cmd}       # 跨平台生命週期鉤子啟動封裝腳本
├── lib/
│   ├── engines/
│   │   ├── index.mjs           # 執行引擎註冊表、能力旗標與型別正規化
│   │   ├── antigravity-engine.mjs # Antigravity LS 執行緒配接器
│   │   ├── codex-engine.mjs    # Codex CLI exec/resume 執行器、PID 追蹤與標籤格式化
│   │   ├── codex-client.mjs    # 零計費環境探測、離線目錄、登入檢查與安全一鍵安裝
│   │   └── codex-events.mjs    # JSONL 事件流解析、16MB LRU 快取與時長/用量遙測
│   ├── ls-client.mjs           # 本地 ConversationService / LanguageServerService 用戶端
│   ├── memory.mjs              # 雙層薄索引、按需專題記憶、併發鎖與存量無損升級
│   ├── model-format.mjs        # 兩級模型目錄、思考檔位格式化與 inherit 解析
│   ├── slash-commands.mjs      # 內嵌 / 指令與 Skill 掃描發現、快取與雙層觸發注入
│   ├── store.mjs               # 專案隔離註冊表、thr-NNN 序號、待決策、時長與批次動作
│   ├── transcript.mjs          # 對話日誌解析、48MB LRU 快取、非同步任務與執行時長遙測
│   ├── updater.mjs             # 雙渠道外掛版本檢查與安全快進本地更新器
│   ├── version-drift.mjs       # 25 檔啟動指紋與版本漂移重載偵測器
│   └── watchdog.mjs            # 依專案獨立非阻塞背景看門狗巡檢與卡滯恢復
├── sidecars/threads/
│   ├── sidecar.json            # Auxiliary Pane Sidecar 檢視設定
│   ├── package.json
│   ├── main.mjs                # 本地 API 服務（rev 15）、精簡狀態載荷與 Codex 探測/安裝路由
│   ├── index.html              # Swarm 風格看板、漂移橫幅、篩選器、設定頁與預覽抽屜
│   ├── theme.css               # --pt-* 獨立命名空間樣式表（深淺色主題）
│   └── app.js                  # 即時輪詢、斜線選單、模型草稿態、Codex 引擎設定與三語
└── tests/*.test.mjs            # 零依賴 Node.js 自動化測試套件
```

### 執行測試

```bash
node --test tests/*.test.mjs
```

</details>

---

友情連結：[LINUX DO - 新的理想型社區](https://linux.do) | 開源協議：[MIT License](./LICENSE) © 2026 [ShawnJim](https://github.com/ShawnJim)
