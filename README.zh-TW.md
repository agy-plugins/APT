<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    管理你的注意力，讓 <strong>Antigravity 2.0 Desktop</strong> 的多 Agent 平行開發井然有序。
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

觀看 52 秒配音演示，快速了解總控任務派發、Worktree 隔離平行開發與待決策一鍵收口。

https://github.com/user-attachments/assets/2aebdcf9-6c44-4e5d-83f7-0d29c2e1d100

## 核心亮點

| 亮點 | 帶來的體驗 |
| --- | --- |
| 🧭 **總控專注決策** | 主窗常駐總控專攻拆解與拍板，支援一鍵喚起總控批次封存已合併的乾淨 Worktree，疊加 **`#93`** 6 專案並發首屏零降級與 `booting` 態防假「未綁定」閃屏。 |
| 📋 **總控任務與響應式雙欄（`#39`）** | **`v3.0.0`** 方案 C+D 工作台（左軌增寬至 `380px`、雙行省略、膠囊進度與 `26px` 摺疊）、**`v3.1.0-rc.2`** View D 衝突橫幅一鍵行級 Diff、**`v3.1.0-rc.3`** View D 下一步聚焦卡與 View B/已封存 `倒序/順序` 排序、`tsk-NNN` 延遲載入與雙按鈕歸檔。 |
| 🌿 **三軌隔離並行** | Worktree 改程式、唯讀零拷貝調研與獨立 Review 審查三軌並行，即時統計多輪執行時長。 |
| 🤖 **三引擎與外部會話** | 支援 Antigravity、**Codex CLI** 與 **Claude Code**（`#71`）三引擎，**`v3.1.0-rc.2`** 配備分模式與全域最終兜底回退（`#92`），支援外部會話探索與軟封存（`#32`、`#36`）。 |
| 📥 **待決策一鍵收口** | 完工自動彙總置頂，支援快捷按鈕、自訂指令、行內 `thr-NNN` 一鍵超連結預覽（含返回堆疊）與本地同步極速讀取（`#38`）。 |
| 👀 **風格 1 視覺與預覽（`#40`）** | 風格 1 柔霧細線（6 皮膚/19 處動效）、View D `0.00px` 對齊、**`v3.1.0-rc.2`** 三檔寬螢幕（`960px`/`1440px`/`Fill`）與 SSR `uiPrefs`、**`v3.1.0-rc.3`** **`#94`** **待辦**工作台（精修 A 清單 / 精修 D 甘特、外置 `.md` 清單掛載、`rev 41` / `13` 鍵 `uiPrefs`）、進度條直達檔案、`update_steps` 與 `/skills`。 |
| 🧠 **分層共享記憶** | 多專案獨立 `thr-NNN` 隔離、薄索引與按需專題、`legacy` AI 拆分，疊加 **`#90`/`#91`/`#93`** `/api/state` 零讀盤風暴、`ListConversations` 單飛與退避、`O(1)`/`O(K)` 及 `O(T + M)` 快取與防競態護欄。 |
| 🔄 **遷移、守衛與雙語更新** | v1.x 跨程序無損遷移、雙裝衝突守衛、首屏逾時恢復（`#38`）、跨程序 MCP 漂移與熱重啟待重載持久化（`#41`）及 1:1 中英更新日誌。 |

## 核心工作流

<p align="center">
  <img src="./assets/workflow-zh-TW-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
  <img src="./assets/workflow-zh-TW-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
</p>
<p align="center"><sub>你只管拍板，總控按需派發程式、唯讀與審查三軌並行執行緒，結果自動回流看板一鍵處理。</sub></p>

## 快速開始

> 零外部依賴——APT 外掛執行需 Node.js >= 22.13.0 以啟用原生 `node:sqlite` WAL（`apt.db`），鉤子指令碼（`run-hook.{sh,cmd}`）內建 `agy-node` 自動回退，無需 `npm install`。

**方式一：一鍵 `npx` 安裝（推薦）** —— 底層仍以完整 `.git` 複製至 `~/.gemini/config/plugins/apt`，完整保留內建雙渠道熱更新器，不引入任何執行期 `node_modules`。

```bash
npx @agy-tools/apt                 # 安裝穩定版（預設 main 分支）
npx @agy-tools/apt --channel dev   # 安裝先行版（dev 分支）
npx @agy-tools/apt doctor          # 環境診斷（git、Node >= 22.13.0 / agy-node 與雙裝守衛）
npx @agy-tools/apt status          # 唯讀狀態（版本、分支、updateChannel）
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
| 在 **Customizations → Plugins** 中啟用 **APT**。 | 在主對話輸入 `/coord`，固定為常駐專案總控。 | 點擊右上角邊欄 **`+`**，檢視進度、內嵌預覽並處理待決策。 |

<details>
<summary><strong>v1.x 升級至 v2.0.0 無損遷移說明</strong></summary>

1. **首次啟動跨程序原子無損遷移**：APT `v2.0.0` 首次啟動時，由 `lib/migration.mjs` 於父目錄加鎖（`.apt-state-migration.lock`），以嚴格唯讀方式完整備份 `~/.gemini/antigravity/project-threads/` 資料至 `~/.gemini/antigravity/apt/`，同步重寫 `registry.json` 中指向舊狀態目錄的 `codex-runs/` 與 `memories/` 路徑並校驗檔案數/大小/JSON 完整性，舊目錄保留為唯讀備份不刪不改。
2. **原地升級與全新目錄升級相容**：
   - 於既有 `~/.gemini/config/plugins/project-threads` 目錄直接 `git pull` 原地升級完全相容，守衛識別為 `legacy_dir_inplace`，絕不誤報紅字衝突。
   - 若另行新複製至 `~/.gemini/config/plugins/apt` 而舊目錄並存，看板頂欄、設定頁卡片及 MCP 工具回應會自動發出去重衝突提醒，並提供可複製的一鍵手動清理指令（外掛永不自動刪除任何目錄）。
3. **存量總控無縫過渡**：遷移前已綁定的老總控會話會在下次對話時一次性收到 `[APT v2.0 Migration Notice]`（提示已更名為 `apt_coordinator`），並於看板執行緒頁展示可「切換總控」（彈窗支援一鍵新建總控會話並切換）或「永久關閉」的過渡引導卡片。

</details>

<details>
<summary><strong>MCP 工具與底層機制（開發者參考）</strong></summary>

### MCP 總控工具（`apt_coordinator`，9 個）

| 工具名稱 | 作用說明 |
| --- | --- |
| `init_project_coordinator` | 將目前工作階段綁定為 `[Coordinator]`，註冊生命週期鉤子並初始化薄索引 `.agents/rules/project-memory.md` 與預設合併規範。 |
| `dispatch_thread` | 依 `threadType`（`worktree` / `readonly` / `review`）與執行引擎（可選 `engine`、`reasoningEffort`/`effort`、`sandboxMode`、`permissionMode`）透過 Antigravity `ConversationService`、獨立 `codex` CLI 或獨立 `claude` CLI 背景派發執行緒，依需建立隔離 Git Worktree 並推薦匹配專題。 |
| `list_threads` | 依專案作用域同步並列出活躍或已封存執行緒，顯示專案內 `thr-NNN` 編號、即時 `runState`、步驟進度、Git 狀態與最新摘要。 |
| `get_thread_detail` | 僅局部重新整理並查詢單一執行緒的中繼資料、Git 狀態與總結，支援專案內 `thr-NNN`（相容舊 `#N`）或會話 UUID。 |
| `send_thread_message` | 不切走左側總控工作階段，向既有工作執行緒背景傳送追問、糾偏或補充指令。 |
| `archive_thread` | 封存已完成或廢棄的執行緒，並於工作區乾淨且已合併（含 `cherry-pick` 等價提交）時安全移除 Worktree 與分支。 |
| `update_project_memory` | 讀取、列出、附加、重寫或刪除雙層共享記憶：薄索引（`.agents/rules/project-memory.md`，`<= 60` 行）與按需專題（`.agents/memory/<topic>.md`），自動同步至所有活躍 Worktree。 |
| `manage_decisions` | 登記（`add`）、列出（`list`）、解決（`resolve`）或忽略（`dismiss`）置頂於右側看板的 **待決策** 卡片，支援 1–3 個快捷按鈕與自訂指令直接回覆（`custom_reply`）。 |
| `manage_tasks` | 建立（`create`）、更新（`update`）、列出（`list`）、關聯/解除關聯執行緒（`link_thread` / `unlink_thread`）、完成（`complete`）、封存（`archive`）以及維護任務檔案與關聯文件（`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`）的依專案隔離總控任務（`tsk-NNN`）。 |

### 核心機制與工程約定

- **`v20` 協定、無損遷移與雙裝守衛（`#33`）**：由 `PreInvocation` / `PreToolUse` / `Stop` 鉤子守護；`lib/migration.mjs` 於 MCP / Sidecar / Hook 並發首啟下以原子鎖完成唯讀拷貝、符號連結拒跟、路徑重寫與全量驗證（配合 `loadRegistry()` 與 `codex-events.mjs` 執行期路徑兜底自癒）；`lib/install-guard.mjs` 精確區分單份正常安裝、原地升級（`legacy_dir_inplace` 零誤報）與雙裝衝突（`dual_install`），並透過 `POST /api/migration_notice_dismiss` 支援總控過渡卡片永久關閉。
- **總控任務清單與分組看板（`#39`）**：提供依專案隔離的 `tsk-NNN` 任務管理（`lib/tasks.mjs` 與第 9 個 MCP 工具 `manage_tasks`），支援 `create` / `update` / `list` / `link_thread` / `unlink_thread` / `complete` / `archive` 並由原生 `node:sqlite` WAL（`lib/db.mjs`）保障單事務原子一致性；Sidecar `API rev 41`（`51` 項 `SERVER_CAPABILITIES` 含 `coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`、`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`、`ui_language_setting` 、`hot_reload_mcp`、`thread_unarchive`、`model_fallback_settings`、`ui_prefs_persistence` 與 `task_todos_workbench`）新增分組/平鋪看板檢視、派發抽屜 `taskId` 綁定、任務管理彈窗（含多標籤 Chip 編輯器，`#76`）、已封存區跨狀態父任務標籤池、類 GitHub Issues 可搜尋標籤下拉彈層（支援 `label:`/`-label:`/`is:`/`task:` 限定符與雙處 `+N` 標籤縮略）及 15/20 視口懶載入分頁、封存關聯執行緒隨需載入，以及封存任務彈窗雙按鈕（**`僅歸檔任務`** vs **`歸檔任務並歸檔執行緒 (N)`**），經 Fail-Closed 即時 `GetConversation` `runState` 預檢（並行上限 6 與 `archive_thread` `forceWorktree: false`）安全清理乾淨已合併 Worktree 並保留未合併/有改動的 Worktree。 新增**任務全貌檔案抽屜（`#49`）**（SQLite `v2` + `.agents/tasks/<localId>.md`），提供「概覽 / 執行緒時間線 / 關聯文件」三頁籤檢視、可勾選路線圖待辦、執行緒直達跳轉與倉內受控 Markdown 內聯預覽。 支援背景唯讀 side 工作階段非同步整理檔案（`#52`），具備自動解析落盤、樂觀並行防覆蓋與靜默封存，零阻塞主總控工作階段。 檢視 D 待辦互動與 `[BOARD_TODO_ADVANCE]` 單選/多選推進（`#57`）支援直接勾選、新增、編輯與刪除路線圖待辦（含 SHA/行雜湊樂觀衝突恢復），並一鍵推送待辦給總控推進執行；雙層任務檔案自動更新（`#58`）於執行緒/任務里程碑觸發零 Token 冪等確定性時間線沉澱，並依單專案單事務並行鎖與冷卻節流調度背景 AI 自動整理（防遞迴、樂觀衝突保護與全域/專案設定及 `lastDossierAutoSync` 顯示）；可選「是否人工審核」開關（`#70`，全域預設關閉、支援專案級三態覆蓋）可將背景/手動整理及總控全量更新（`update_dossier`）的 AI 檔案候選稿暫存，並於檢視 D 以行級 Diff 審閱確認覆寫或捨棄（含內嵌舊基準二次確認），並於衝突提示與 Diff 審閱中清楚標示 `conflictSource` 衝突來源（`#79`），同時維持確定性時間線自動記錄。 側邊工作階段詳情（`#54`）對齊原生主框，新增上下文視窗圓環與 9 類明細浮層 / `tok/s`、劃詞浮動引用（`Ctrl+L` 與原生 `item.textBlock` 雙向互通）、雙引擎附件（`+` 選單含顯式從剪貼簿貼上圖片與加固選圖上傳時序、整螢幕貼上/拖曳及網頁/Office/BMP 防誤吸過濾、Worktree 檔案、安全媒體預覽與 View B 能力位自癒）、Worktree 一鍵合併請求、裸路徑/行號跳轉以及「已封存」統一外部工作階段（Codex 與 Claude Code）子頁籤（`#73`）與上任務下執行緒可摺疊版面。在此之上，`v2.4.0` 進一步帶來首頁 6 皮膚 `#goal-companion` 總控心情件與整卡情緒氛圍、輸入框行內藍色原子引用權杖、待決策標籤全層級摺疊自動展開定位、21 處統一摺疊微互動與三段正交動效偏好（正常/柔和/關閉），以及 Codex 非致命 `item.error` 隔離（`#55`）與 Coordinator 壓縮重注及防越權改碼護欄（`#56`）；`v2.6.0` 進一步為 `#goal-companion` 新增多任務平行聚焦與可摺疊迷你多軌清單，支援一鍵鎖定任意平行任務或未歸類活躍執行緒軌並保留全域告警與未掛靠待決策提示。
- **`v3.0.0` 全盤風格 1 柔霧細線視覺統一、方案 C+D 響應式工作台與 View D 對齊（`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`）**：全盤卡片、巢狀區塊、扁平懸停列、去框單據編號、微膠囊、分段切換槽與表單元件 1:1 統一為風格 1 柔霧細線視覺語言（深/淺雙主題與狀態著色開關四態對稱），同時 100% 保留 `#goal-companion` 6 套純 SVG 皮膚、迷你多軌清單與精確 `19` 處既有動效（`0` 處 `transition: all`）。工作執行緒區由 `ResizeObserver`（`>= 640px`）+ CSS `@container pt-threads` 雙驅動且維持單一 `.o2-th` 渲染源，實現窄螢幕（`< 640px`）非空狀態泳道與寬螢幕（`>= 640px`）全寬一體化主從雙欄無縫切換：左軌升級為方案 1 柔霧內嵌文字膠囊進度條（`18px` 原位保活）與 9–10 項固定高度（`min(640px, calc(100vh - 96px))`），右欄提供「活躍執行緒 | 已封存關聯執行緒」雙頁籤及頁籤列最右端隨需顯示的 `26px` 幽靈摺疊圖示（`dec-239`，寬螢幕隱藏冗餘總摺疊按鈕）。任務檔案 View D 經共享 `scrollbar-gutter: stable` 實現有無捲軸 `0.00px` 寬幅對齊、中性分段滑塊（`.pt-dossier-tabs`）與低噪待辦互動（區分方形完成框與圓形虛線批次推進框、靜息降噪拖曳手把與幽靈操作按鈕），並於實況速覽、知識庫、已封存與依標籤篩選浮層全盤統一盒內漸隱 `1px` 細分隔線。
- **`v3.1.0-rc.2` 6 專案並發首屏零降級根治（`#93`）、全前端 9 項 `uiPrefs` SSR 持久化（`API rev 40` / `50` 能力）、View D 衝突橫幅行級 Diff 與 `v3.1.0` 主線（`#92` / `#90` / `#91`）**：透過非同步快取覆寫 `/_sidecar/get-conversation-metadata` 消滅事件迴圈阻塞，建立 `ListConversations` 全域跨專案單飛合併與 `AbortSignal` 斷線退避機制，引入 0 活躍執行緒快路徑防誤降級，並於前端新增首屏 `booting` 態與 `focus` 防搶跑護欄徹底告別 6 專案並發下的假「未綁定總控」閃屏（`#93`）。將情緒伴侶皮膚、三檔版面寬度、動效、狀態底色、看板分組、3 處摺疊與設定分頁共 9 項全前端外觀與檢視偏好統一原子落盤 `settings.json.uiPrefs`，配合伺服器端 SSR 首幀直出防閃爍（`pt-client-boot` + `<html data-*>`）與既有使用者 `localStorage` 一次性自動遷移，外掛重新整理或更換連接埠不再重設。複用 `#70` 暫存與行級 Diff 引擎（含歷史衝突唯讀回退）為 View D 檔案衝突橫幅提供一鍵展開 Diff 對比，並疊加 `v3.1.0` 主線：`lib/fallback.mjs`（`41` 檔漂移監控）分模式與全域最終兜底回退（`#92`：7 重首輪快敗護欄、單次 Worktree 複用與回滾、雙向並行互斥、跨跳權限只緊不鬆、`claude_ssh_secret_detected` Fail-Closed 阻斷、`.o2-fb-pill` 與 View B 橫幅）、三檔寬螢幕版面（固定 `960px` / 寬幅彈性 `1440px` 預設 / 全寬鋪滿 `Fill`）配最高 `380px` 左軌與雙行標題、`#goal-companion` 進度條直達檔案與行內 `thr-NNN` 超連結預覽（保真返回堆疊），以及 `#90`/`#91` 全倉效能競態加固（`/api/state` 零讀盤風暴、`O(1)`/`O(K)` 封存摘要快取、`O(T + M)` 任務預索引與編輯器/封存防覆寫護欄）。
- **`v3.1.0-rc.3` 彙整「待辦」工作台（`#94` / `API rev 41` / `51` 能力 `task_todos_workbench`）、View D 升級、對稱排序與 13 鍵 `uiPrefs` 持久化**：頂欄新增第 4 個主 Tab **「待辦」** 彙整工作台（**`精修 A 清單 | 精修 D 階段/實測時間雙模式甘特`**），配合 `GET /api/task_todos`、嚴格 POST-only `POST /api/task_todos_action`、跨任務 `[BOARD_TODO_ADVANCE]` 批次推進與 `liveTaskRoadmapCache` + `scopeTodoSummaryCache` 保障冷降級零磁碟 I/O 下 `tasksDigest` 與 `#cnt-todos` 一致。支援白名單掛載工作區 `.md` 與 `<appDataDir>/brain/<uuid>/*.md` 多章節外部清單（略過圍欄程式碼區塊、保留行內連結/`thr-NNN`/優先級膠囊與 `Day 1..4` 子說明及位元組無損雙向寫回）。同步升級 View D 單任務檔案（純正 Style 1 無框「下一步聚焦」卡片 `.pt-dossier-next-card` 含活躍 `thr-NNN`/待決策 `dec-NNN` 膠囊與統一優先級顯示），並為 View B 任務詳情與「已封存」主面板新增預設倒序的 **`倒序 | 順序`** 對稱排序開關（含窄螢幕 `.pt-arch-sort-mini` 與缺失/非法時間戳記雙端沉底），全部接入 **13 鍵 `settings.json.uiPrefs`** 跨重啟 SSR 持久化（`todoViewMode`、`todoGanttMode`、`detailArchivedSortOrder`、`archivedSortOrder`），同時維持 `theme.css` 精確 `19` 處 `infinite` / `0` 處 `transition: all` 及全 10 份 README 零 `U+00B7` 中圓點與零 Unicode 三角/菱形。
- **依模式封存、批次清理與待決策收口**：唯讀與 Review 執行緒回報後可自主封存；Worktree 程式碼執行緒（位於 `../.worktrees/<repo>/<thread-slug>`）保留至使用者驗收通過後自動封存，並相容一般合併與 `cherry-pick` 清理。工作執行緒標題列提供總控級 **`一鍵封存`** 按鈕，經 `#pt-modal` 確認並由後端即時覆核後向總控發送結構化 `[BOARD_ACTION]` 批次清理乾淨已合併 Worktree；已封存頁籤新增 **`全部 / 待清理 Worktree`** 膠囊篩選器與即時計數（對無工作樹封存保持零 LS/Git 輪詢開銷）。顯式決策支援 `send_coordinator` / `archive_thread` / `dismiss` 快捷按鈕與內嵌 `custom_reply` 自訂指令回覆（具備冪等認領、忽略稽核欄位 `dismissReason` / `dismissSource` 與解決後 `merge_ready` 回彈抑制），並與 Worktree 自動提示依執行緒去重。當已封存的 Antigravity 工作執行緒被還原重跑時（`#86`），透過 `PreInvocation` / `Stop` Hook 與 12 秒節流 `ListConversations` 搭配增量 `transcript.jsonl` 兩段式對帳（嚴格以新步數成長或執行態攔截歷史誤復活，並自動遷移已退休總控與兜底已清理 Worktree 文案），自動將其喚回活躍態、補發 `[THREAD_COMPLETION_SYNC]` 回呼並更新關聯任務檔案，同時於已封存清單、任務卡與詳情抽屜提供僅 POST 的 **`恢復`** 入口（`POST /api/thread_unarchive`）。
- **雙層共享專案記憶與 AI 智慧拆分**：將 `.agents/rules/project-memory.md` 保持為常駐薄索引（`<= 60` 行 / `~4KB`），模組細節沉澱至按需 `.agents/memory/<topic>.md` 並於派發時依關鍵字自動推薦。支援存量單檔記憶一鍵無損升級（保留驗證通過的 `legacy` 封存與原子回滾，並明確封存彈窗僅重設本地狀態）、在 `legacy` 專題卡片一鍵觸發 **`智慧拆分`**（`[LEGACY_TOPIC_SPLIT_REQUEST]`，由總控語意拆分並自動清理舊封存）、受控預設合併規範以及跨程序檔案鎖保護。
- **Fail-Closed 隔離、背景看門狗與 `update_steps` 解鎖（`#40`）**：基於即時 `GetConversation` 中繼資料與 Git 主儲存庫根執行跨專案隔離（`get_thread_detail` / `send_thread_message` / `archive_thread` 預設強制檢核作用域，除非顯式傳入 `scope: "*"`；專案內 `thr-NNN` 與相容舊 `#N` 檢索均嚴格限定於目前專案）。內建依專案獨立運作的非阻塞背景看門狗（`lib/watchdog.mjs`），巡檢長時卡滯、非同步 `run_command` 任務與狀態失配並支援靜默、冷卻與原子認領去重；`dispatch_thread` 與後續續跑經 `SendUserCascadeMessage` 攜帶 `customAgentSpec`（`AGENT_SURFACE_CLI`）及具體 `plannerConfig` 硬護欄（遇欄位拒絕自動 fail-open 重試），為 Worker 執行緒精準解鎖 `update_steps` 即時進度清單且對 Coordinator 零污染。
- **三檔預設模型、斜線技能、時長遙測與前端效能（`#36`）**：兩級模型家族 + 思考檔位懸浮選擇器支援執行緒中途切模型，明確展示「下一則訊息生效」草稿態橫幅與一鍵還原，配合 `Extra High` 全鏈路正規化、三檔獨立預設模型（Worktree / 唯讀 / Review）與原生 **`inherit`（跟隨總控）**；內嵌預覽支援 `/` 斜線指令與 Skill 補全（`lib/slash-commands.mjs`、`#pt-slash-menu` 鍵控原地無閃爍高亮、`.is-kb-nav` 防靜止游標搶焦、`[pt-skill-trigger]` 觸發區塊注入及主視窗專屬命令接力橫幅）；零額外 RPC 顯示 Token 總計、壓縮線進度、壓縮次數以及多輪累計/執行中即時遞增/封存凍結時長統計。Swarm 風格看板採用 `--pt-*` 獨立權杖、結構化狀態摘要與卡片中繼資料徽章、`ReadProject` 真實專案名、防摺疊裁剪的 `.chat-stream` / `.trace-box` 版面、主看板輪詢捲動保活（`beginBoardScrollPreserve`）與鍵控原地 DOM 調和（`#o2-overview-top` / `#o2-threads-list`）、工作執行緒區可摺疊開關（`localStorage` 持久化且保持 `#o2-overview-top` 即時活躍）、大封存 15/20 筆/批懶載入與 `data-rel-ts` 原地相對時間更新、1:1 內嵌 **`Preview`** 抽屜（支援即時停止取消）與 **`Open ↗`** 彈出，設定頁支援 `自動 / 简体中文 / 繁體中文 / English` 介面語言選擇、首屏零閃屏注水與無重新整理防競態即時切換（同時保持工作執行緒對話語種跟隨使用者提問，`#78`），並配齊 10 語種共 20 張深淺色工作流 SVG。
- **獨立 Codex CLI / Claude Code 引擎、三模式 SSH 傳輸（`#72`、`#75`）、統一設定與外部工作階段維護空間（`#27`、`#30`-`#32`、`#34`、`#36`、`#71`、`#73`）**：脫離 Antigravity LS 於隔離 Git Worktree（或唯讀/審查作用域）調度 `codex exec` / `codex exec resume` 或 `claude -p` NDJSON（`lib/engines/`），於 Windows 下靜態解包 npm `.cmd`/`.js` shim 直連原生執行檔並優選真 CUI `node.exe` 消除黑框閃爍；`lib/engines/claude-{client,events,engine,ssh,ssh-mirror,ssh-mirror-pullback,ssh-packer}.mjs`（`#71`、`#72`、`#75`）完整提供 Worktree 權限模式（`bypassPermissions`/`acceptEdits`/`auto`，處於 `stdin_review`、`remote_mirror` 或非 Worktree 等不可選鎖定態時於設定頁與派發抽屜自動整塊隱藏並於切回時無損恢復）、唯讀/審查工具白名單鎖定、Windows Git Bash 與登入狀態探測（`/api/claude_probe`）、圖片附件投遞、子代理/`TodoWrite` 進度對應、費用與快取寫入遙測及可複製 `claude --resume`，並支援三模式 OpenSSH 傳輸（`stdin_review` 無碟 diff/檔案安全打包、密鑰/位元組上限預檢、`POST /api/claude_ssh_preview`、設定讀取儲存零隱式撥號與 Worktree/圖片停用；`remote_mirror` 單向增量 Git bundle/補丁遠端隔離快照同步，零共享掛載、零本機 `.git/` 寫入、解鎖全庫唯讀 `Read,Grep,Glob`、零外撥乾跑預演及 Worktree/圖片阻擋，並支援層 A 聯集鏡像排除（`mirrorExcludePatterns` 與倉根 `.aptmirrorignore`，同時略過打包與密鑰掃描）及層 B 僅限本機專案的精確路徑密鑰掃描豁免（`secretScanExemptPaths`，`#80`，硬禁敏感檔案並於預演高亮警示），並新增僅限本機 `settings.json` 生效的 `remote_mirror` 本文密鑰掃描顯式開關（`mirrorContentSecretScanMode`：`strict` / `off`，`#84`，絕不讀取 `.aptmirrorignore`、仍強制攔截 `.env`/私鑰/二進位與層 A 規則、為 `off` 時略過 clean OID 快取防投毒且不影響 `stdin_review`），並支援受控雙向 `remote_mirror` 程式碼編輯（`#82`：僅本機 `mirrorWriteMode` 支援 `off` / `review_patch` / `auto_apply`，以統一分段膠囊連動可寫態提示，開啟後解鎖 `createWorktree: true` 與 `Edit`/`Write` 鎖定 `acceptEdits` 且禁 `Bash`，遠端無 `.git`，經 `PT_PULL_V1` 安全回流至本機隔離 Worktree 並配套 View B 行級 Diff 審閱/衝突處置與 `GET /api/mirror_pullback_detail`、strict POST `POST /api/mirror_pullback_action`）；以及 `remote_workspace` 最長前綴主機至 POSIX 路徑映射、依主機（per-host）`serialOnly` 409 並行守衛、`stdin_review` 後續追問自動複用初始 `reviewContext` 重打包與顯式 `POST /api/claude_probe` 探測）；`lib/engines/codex-external-sessions.mjs`（`#32`）與 `lib/engines/claude-external-sessions.mjs`（`#73`）共同支撐統一「外部工作階段」維護空間（支援 `All | Codex | Claude` 篩選膠囊，且啟用 SSH 傳輸時嚴格僅限本機掃描、零隱式 SSH 撥號），依目前專案主倉與 Worktree 作用域安全發現並唯讀預覽未託管 `~/.codex/sessions` 與本機 `~/.claude/projects` 工作階段及可複製 `codex resume` / `claude --resume` 指令，而 `lib/engines/codex-external-archives.mjs`（`#36`、`#73`）將依引擎鍵隔離的本地可逆軟封存持久化至 SQLite `apt.db`（`external_codex_archives` 資料表，零修改 `~/.codex/` 與 `~/.claude/` 原生檔案與資料庫），配合鑑權後 `stamp` 增量短路及依目前篩選檢視批次封存/還原互動。設定頁採用零縫隙緊貼頂列的吸頂頁籤全寬不透明遮罩、統一分段膠囊與高對比純滑塊開關，頂部統一配置 `worktree` / `readonly` / `review` 的三引擎 `[引擎] + [模型] + [檔位]`，配合離線目錄兜底（`models_cache.json`、`~/.claude/settings.json`）、`worktree_removed` 隔離、`danger-full-access` 風險確認及白名單 `@openai/codex` 一鍵安裝（`POST /api/codex_install`）。
- **防卡重連降級、讀快路徑、可觀測性與雙語更新器（`#38`）**：精簡高頻 `/api/state` 載荷並設定 7 秒時間預算降級快照與首屏 `getWorkspaceUris` 逾時恢復卡（**`Retry Now`**），MCP `manage_decisions(list)` 走本地同步讀快路徑（零 LS RPC 與零 Git 子程序開銷），`sidecar.log` 記錄慢請求與程序異常診斷日誌；Transcript 與 Codex 事件快取設 48 MB / 256 與 16 MB / 128 雙上限，並由 `node:sqlite` WAL `apt.db`（`lib/db.mjs`、`lib/sqlite-migration.mjs`）接管狀態與無損遷移以淘汰舊檔鎖及 `sync-claims/` 目錄；雙渠道 **`stable`** / **`dev`** 安全 `--ff-only` 升級與 `lib/updater.mjs` 1:1 中英雙語 GitHub Release 日誌展示（含 SemVer 下界校驗與 `git_commit_fallback`），配合涵蓋 `41` 個核心檔案的 `lib/version-drift.mjs` 監控、`<meta name="pt-client-boot">` 雙向漂移偵測，以及 `v2.1.1`（`#41`）跨程序 MCP 執行快照（`runtime/mcp-<pid>.json`）與 Sidecar 熱重啟持久化 `pending-reload.json` 待重載提醒；進一步透過 `#81` 接入官方 `RefreshMcpServers` / `GetMcpServerStates` 實作應用程式內 MCP 熱重載（更新後自動 fail-open 熱重載，並於漂移橫幅與設定頁提供 `POST /api/hot_reload` 一鍵熱重載按鈕，搭配精確 `pluginRoot` 比對、在途工具防中斷守衛 `mcp-<pid>.inflight.json` 與有界快照輪詢，無須整頁重新載入視窗）。

</details>

<details>
<summary><strong>開發版安裝、目錄結構與測試</strong></summary>

### 開發版 / 先行版渠道（`dev`）

乾淨的 Git 安裝可直接於 Sidecar **設定 → 版本與更新** 中切換 **`stable`** / **`dev`**，亦可使用 CLI 或命令列：

```bash
# 一鍵安裝先行版（dev 渠道）
npx @agy-tools/apt --channel dev

# 或直接複製 dev 分支
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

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
│   └── workflow-*.svg                      # 全 10 語種 20 張深淺色自適應三軌工作流配圖
├── rules/AGENTS.md                         # Coordinator 與 Worktree 隔離規則
├── skills/coord/SKILL.md                   # /coord 技能工作流指引
├── mcp/server.mjs                          # Stdio MCP Server（apt-coordinator、9 工具、漂移與雙裝提醒）
├── scripts/
│   ├── hook-handler.mjs                    # 完成擷取、原子去重、遷移提示與 v20 指令續期
│   └── run-hook.{sh,cmd}                   # 跨平台生命週期鉤子啟動封裝腳本
├── lib/
│   ├── db.mjs                              # 原生 node:sqlite WAL 資料表、預編譯查詢、寫入事務、CAS 鎖與效能統計
│   ├── engines/
│   │   ├── index.mjs                       # 執行引擎註冊表、能力旗標與型別正規化
│   │   ├── antigravity-engine.mjs          # Antigravity LS 執行緒配接器
│   │   ├── claude-client.mjs               # Claude Code 環境探測、Git Bash 檢查、驗證與 settings.json 目錄
│   │   ├── claude-engine.mjs               # Claude Code `-p` NDJSON 執行器、PID 追蹤與權限校驗
│   │   ├── claude-events.mjs               # Claude stream-json 事件解析、子代理/TodoWrite 與費用遙測
│   │   ├── claude-external-sessions.mjs    # 外部原生 ~/.claude/projects 依作用域本機唯讀發現與預覽
│   │   ├── claude-ssh-mirror.mjs           # SSH remote_mirror 單向增量 Git bundle/補丁同步、零外撥預演與快照 GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # PT_PULL_V1 無 .git 受控 Diff 回流、安全/CAS 守衛與本機 Worktree 原子套用
│   │   ├── claude-ssh-packer.mjs           # SSH stdin_review 無碟 diff/檔案安全打包與硬編碼密鑰/上限預檢
│   │   ├── claude-ssh.mjs                  # OpenSSH 參數建構、POSIX 路徑映射、遠端 PID 終止與顯式連通探測
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume 執行器、PID 追蹤與標籤格式化
│   │   ├── codex-client.mjs                # 零計費環境探測、離線目錄、登入檢查與安全一鍵安裝
│   │   ├── codex-events.mjs                # JSONL 事件流解析、16MB LRU 快取與路徑兜底自癒
│   │   ├── codex-external-archives.mjs     # 外部原生 Codex 與 Claude 工作階段本地可逆軟封存儲存（依專案隔離）
│   │   └── codex-external-sessions.mjs     # 外部原生 ~/.codex/sessions 依作用域唯讀發現與預覽
│   ├── fallback.mjs                        # 雙階段分模式與全域最終兜底模型/引擎回退器（#92）
│   ├── install-guard.mjs                   # 外掛雙裝衝突偵測與安全手動解除安裝指令產生器
│   ├── ls-client.mjs                       # 本地 ConversationService 用戶端與 apt 狀態目錄解析
│   ├── memory.mjs                          # 雙層薄索引、按需專題記憶、併發鎖與存量無損升級
│   ├── migration.mjs                       # 跨程序原子無損遷移（project-threads -> apt）與過渡態管理
│   ├── model-format.mjs                    # 兩級模型目錄、思考檔位格式化與 inherit 解析
│   ├── slash-commands.mjs                  # 內嵌 / 指令與 Skill 掃描發現、快取與雙層觸發注入
│   ├── sqlite-migration.mjs                # 舊版 JSON 至 apt.db WAL 的跨程序原子無損遷移與備份校驗
│   ├── store.mjs                           # 專案隔離註冊表、thr-NNN 序號、待決策、時長與批次動作
│   ├── tasks.mjs                           # 專案隔離總控任務清單（tsk-NNN）、執行緒關聯與 SQLite 1:N 一致性
│   ├── transcript.mjs                      # 對話日誌解析、48MB LRU 快取、非同步任務與執行時長遙測
│   ├── updater.mjs                         # 雙渠道外掛版本檢查與安全快進本地更新器
│   ├── version-drift.mjs                   # 41 檔啟動指紋、跨程序 MCP 漂移與熱重啟待重載偵測器
│   └── watchdog.mjs                        # 依專案獨立非阻塞背景看門狗巡檢與卡滯恢復
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 檢視設定（APT）
│   ├── package.json
│   ├── main.mjs                            # 本地 API 服務（rev 41）、雙裝守衛、一鍵換綁與三引擎路由
│   ├── index.html                          # Swarm 風格 APT 看板、衝突/遷移引導卡片、設定頁與預覽抽屜
│   ├── theme.css                           # --pt-* 獨立命名空間樣式表（深淺色主題）
│   └── app.js                              # 即時輪詢、斜線選單、模型草稿態、三引擎與遷移引導互動
└── tests/*.test.mjs                        # 零依賴 Node.js 自動化測試套件
```

### 執行測試

```bash
node --test tests/*.test.mjs
```

</details>

---

友情連結：[LINUX DO - 新的理想型社區](https://linux.do) | 開源協議：[MIT License](./LICENSE)
