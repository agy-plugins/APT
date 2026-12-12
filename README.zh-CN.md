<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    管理你的注意力，让 <strong>Antigravity 2.0 Desktop</strong> 的多 Agent 并行开发井然有序。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-零依赖%20(Node.js%20ESM)-34D399?style=flat-square" alt="零依赖" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <strong>简体中文</strong> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 产品宣传片

观看 52 秒配音演示，快速了解总控任务派发、Worktree 隔离并行与待决策一键收口。

https://github.com/user-attachments/assets/5788d8fb-0544-4af1-8615-118e249cf1bc

## 核心亮点

| 亮点 | 带来的体验 |
| --- | --- |
| 🧭 **主控专注决策** | 主窗常驻总控专攻拆解与拍板，支持一键唤起总控批量归档已合入的干净 Worktree，叠加 **`#93`** 6 项目并发首屏零降级与 `booting` 态防假「未绑定」闪屏。 |
| 📋 **总控任务与响应式双栏（`#39`）** | **`v3.0.0`** 方案 C+D 工作台（左轨增宽至 `380px`、双行省略、胶囊进度与 `26px` 折叠）、**`v3.1.0-rc.2`** View D 冲突横幅一键行级 Diff、**`v3.1.0-rc.3`** View D 下一步聚焦卡与 View B/已归档 `倒序/顺序` 排序、`tsk-NNN` 懒加载与双按钮归档。 |
| 🌿 **三轨隔离并行** | Worktree 改代码、只读零拷贝调研与独立 Review 审查三轨并行，实时统计多轮运行时长。 |
| 🤖 **三引擎与外部会话** | 支持 Antigravity、**Codex CLI** 与 **Claude Code**（`#71`）三引擎，**`v3.1.0-rc.2`** 配备分模式与全局最终兜底回退（`#92`），支持外部会话发现与软归档（`#32`、`#36`）。 |
| 📥 **待决策一键收口** | 完工自动汇总置顶，支持快捷按钮、自定义指令、行内 `thr-NNN` 一键超链预览（含返回栈）与本地同步极速读取（`#38`）。 |
| 👀 **风格 1 视觉与预览（`#40`）** | 风格 1 柔雾细线（6 皮肤/19 处动效）、View D `0.00px` 对齐、**`v3.1.0-rc.2`** 三档宽屏（`960px`/`1440px`/`Fill`）与 SSR `uiPrefs`、**`v3.1.0-rc.3`** **`#94`** **待办**工作台（精修 A 清单 / 精修 D 甘特、外置 `.md` 清单挂载、`rev 41` / `13` 键 `uiPrefs`）、进度条跳档案、`update_steps` 与 `/skills`。 |
| 🧠 **分层共享记忆** | 多工程独立 `thr-NNN` 隔离、薄索引与按需专题、`legacy` AI 拆分，叠加 **`#90`/`#91`/`#93`** `/api/state` 零读盘风暴、`ListConversations` 单飞与退避、`O(1)`/`O(K)` 及 `O(T + M)` 缓存与防竞态护栏。 |
| 🔄 **迁移、守卫与双语更新** | v1.x 跨进程无损迁移、双装冲突守卫、首屏超时恢复（`#38`）、跨进程 MCP 漂移与热重启待重载持久化（`#41`）及 1:1 中英更新日志。 |

## 核心工作流

<p align="center">
  <img src="./assets/workflow-zh-CN-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
  <img src="./assets/workflow-zh-CN-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
</p>
<p align="center"><sub>你只管拍板，总控按需派发代码、只读与审查三轨并行线程，结果自动回流看板一键处理。</sub></p>

## 快速开始

> 零外部依赖——APT 插件运行需 Node.js >= 22.13.0 以启用原生 `node:sqlite` WAL（`apt.db`），钩子脚本（`run-hook.{sh,cmd}`）内置 `agy-node` 自动回退，无需 `npm install`。

**方式一：一键 `npx` 安装（推荐）** —— 底层仍以完整 `.git` 克隆至 `~/.gemini/config/plugins/apt`，完全保留内置双渠道热更新器，不引入任何运行期 `node_modules`。

```bash
npx @agy-tools/apt                 # 安装稳定版（默认 main 分支）
npx @agy-tools/apt --channel dev   # 安装先行版（dev 分支）
npx @agy-tools/apt doctor          # 环境诊断（git、Node >= 22.13.0 / agy-node 与双装守卫）
npx @agy-tools/apt status          # 只读状态（版本、分支、updateChannel）
```

<details>
<summary><strong>方式二：手动 <code>git clone</code></strong></summary>

```bash
# macOS / Linux（稳定版 main 分支）
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell（稳定版 main 分支）
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ 启用插件 | 2️⃣ 固定总控 | 3️⃣ 打开看板 |
| :---: | :---: | :---: |
| 在 **Customizations → Plugins** 中启用 **APT**。 | 在主对话输入 `/coord`，固定为常驻项目总控。 | 点击右上角边栏 **`+`**，查看进度、内联预览并处理待决策。 |

<details>
<summary><strong>v1.x 升级至 v2.0.0 无损迁移说明</strong></summary>

1. **首次启动跨进程原子无损迁移**：APT `v2.0.0` 首次启动时，由 `lib/migration.mjs` 在父目录加锁（`.apt-state-migration.lock`），以严格只读方式完整备份 `~/.gemini/antigravity/project-threads/` 数据至 `~/.gemini/antigravity/apt/`，同步重写 `registry.json` 中指向旧状态目录的 `codex-runs/` 与 `memories/` 路径并校验文件数/大小/JSON 完整性，旧目录保留为只读备份不删不改。
2. **原地升级与全新目录升级兼容**：
   - 在已有 `~/.gemini/config/plugins/project-threads` 目录直接 `git pull` 原地升级完全兼容，守卫识别为 `legacy_dir_inplace`，绝不误报红字冲突。
   - 若另外新克隆至 `~/.gemini/config/plugins/apt` 而旧目录并存，看板顶栏、设置页卡片及 MCP 工具响应会自动发出去重冲突提醒，并提供可复制的一键手动清理命令（插件永不自动删除任何目录）。
3. **存量总控无缝过渡**：迁移前已绑定的老总控会话会在下次对话时一次性收到 `[APT v2.0 Migration Notice]`（提示已更名为 `apt_coordinator`），并在看板线程页展示可「切换总控」（弹窗支持一键新建总控会话并切换）或「永久关闭」的过渡引导卡片。

</details>

<details>
<summary><strong>MCP 工具与底层机制（开发者参考）</strong></summary>

### MCP 总控工具（`apt_coordinator`，9 个）

| 工具名 | 作用说明 |
| --- | --- |
| `init_project_coordinator` | 将当前会话绑定为 `[Coordinator]`，注册生命周期钩子并初始化薄索引 `.agents/rules/project-memory.md` 与默认合入规范。 |
| `dispatch_thread` | 按 `threadType`（`worktree` / `readonly` / `review`）与执行引擎（可选 `engine`、`reasoningEffort`/`effort`、`sandboxMode`、`permissionMode`）通过 Antigravity `ConversationService`、独立 `codex` CLI 或独立 `claude` CLI 后台派发线程，按需创建隔离 Git Worktree 并推荐匹配专题。 |
| `list_threads` | 按项目作用域同步并列出活跃或已归档线程，展示项目内 `thr-NNN` 编号、实时 `runState`、步骤进度、Git 状态与最新摘要。 |
| `get_thread_detail` | 仅局部刷新并查询单个线程的元数据、Git 状态与总结，支持项目内 `thr-NNN`（兼容旧 `#N`）或会话 UUID。 |
| `send_thread_message` | 不切走左侧总控会话，向既有工作线程后台发送追问、纠偏或补充指令。 |
| `archive_thread` | 归档已完成或废弃的线程，并在工作区干净且已合并（含 `cherry-pick` 等价提交）时安全移除 Worktree 与分支。 |
| `update_project_memory` | 读取、列出、追加、重写或删除双层共享记忆：薄索引（`.agents/rules/project-memory.md`，`<= 60` 行）与按需专题（`.agents/memory/<topic>.md`），自动同步至所有活跃 Worktree。 |
| `manage_decisions` | 登记（`add`）、列出（`list`）、解决（`resolve`）或忽略（`dismiss`）置顶于右侧看板的 **待决策** 卡片，支持 1–3 个快捷按钮与自定义指令直接回复（`custom_reply`）。 |
| `manage_tasks` | 创建（`create`）、更新（`update`）、列出（`list`）、关联/解绑线程（`link_thread` / `unlink_thread`）、完成（`complete`）、归档（`archive`）以及维护任务档案与关联文档（`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`）的按项目隔离总控任务（`tsk-NNN`）。 |

### 核心机制与工程约定

- **`v20` 协议、无损迁移与双装守卫（`#33`）**：由 `PreInvocation` / `PreToolUse` / `Stop` 钩子守护；`lib/migration.mjs` 在 MCP / Sidecar / Hook 并发首启下以原子锁完成只读拷贝、符号链接拒跟、路径重写与全量校验（配合 `loadRegistry()` 与 `codex-events.mjs` 运行时路径兜底自愈）；`lib/install-guard.mjs` 精确区分单份正常安装、原地升级（`legacy_dir_inplace` 零误报）与双装冲突（`dual_install`），并通过 `POST /api/migration_notice_dismiss` 支持总控过渡卡片永久关闭。
- **总控任务清单与分组看板（`#39`）**：提供按项目隔离的 `tsk-NNN` 任务管理（`lib/tasks.mjs` 与第 9 个 MCP 工具 `manage_tasks`），支持 `create` / `update` / `list` / `link_thread` / `unlink_thread` / `complete` / `archive` 并由原生 `node:sqlite` WAL（`lib/db.mjs`）保障单事务原子一致性；Sidecar `API rev 41`（`51` 项 `SERVER_CAPABILITIES` 含 `coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`、`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`、`ui_language_setting` 、`hot_reload_mcp`、`thread_unarchive`、`model_fallback_settings`、`ui_prefs_persistence` 与 `task_todos_workbench`）新增分组/平铺看板视图、派发抽屉 `taskId` 绑定、任务管理弹窗（含多标签 Chip 编辑器，`#76`）、已归档区跨状态父任务标签池、类 GitHub Issues 可搜索标签下拉弹层（支持 `label:`/`-label:`/`is:`/`task:` 限定符与双处 `+N` 标签缩略）及 15/20 视口懒加载分页、归档关联线程按需加载，以及归档任务弹窗双按钮（**`仅归档任务`** vs **`归档任务并归档线程 (N)`**），经 Fail-Closed 实时 `GetConversation` `runState` 预检（并发上限 6 与 `archive_thread` `forceWorktree: false`）安全清理干净已合入 Worktree 并保留未合并/有改动的 Worktree。 新增**任务全貌档案抽屉（`#49`）**（SQLite `v2` + `.agents/tasks/<localId>.md`），提供「概览 / 线程时间线 / 关联文档」三页签视图、可勾选路线图待办、线程直达跳转与仓内受控 Markdown 内联预览。 支持后台只读 side 会话异步整理档案（`#52`），具备自动解析落盘、乐观并发防覆盖与静默归档，零阻塞主总控会话。 视图 D 待办交互与 `[BOARD_TODO_ADVANCE]` 单选/多选推进（`#57`）支持直接勾选、新增、编辑与删除路线图待办（带 SHA/行哈希乐观冲突恢复），并一键推送待办给总控推进执行；双层任务档案自动更新（`#58`）在线程/任务里程碑触发零 Token 幂等确定性时间线沉淀，并按单项目单事务并发锁与冷却节流调度后台 AI 自动整理（防递归、乐观冲突保护与全局/项目设置及 `lastDossierAutoSync` 展示）；可选「是否人工审核」开关（`#70`，全局默认关闭、支持项目级三态覆盖）可将后台/手动整理及总控全量更新（`update_dossier`）的 AI 档案候选稿暂存，并在视图 D 以行级 Diff 审阅确认覆盖或舍弃（含内联旧基准二次确认），并在冲突提示与 Diff 审阅中清晰标识 `conflictSource` 冲突来源（`#79`），同时保持确定性时间线自动记录。 侧边会话详情（`#54`）对齐原生主框，新增上下文窗口圆环与 9 类明细浮层 / `tok/s`、划词浮动引用（`Ctrl+L` 与原生 `item.textBlock` 双向互通）、双引擎附件（`+` 菜单含显式从剪贴板粘贴图片与加固选图上传时序、整屏粘贴/拖拽及网页/Office/BMP 防误吸过滤、Worktree 文件、安全媒体预览与 View B 能力位自愈）、Worktree 一键合入请求、裸路径/行号跳转以及「已归档」统一外部会话（Codex 与 Claude Code）子页签（`#73`）与上任务下线程可折叠布局。在此之上，`v2.4.0` 进一步带来首页 6 皮肤 `#goal-companion` 总控心情件与整卡情绪氛围、输入框行内蓝色原子引用令牌、待决策标签全层级折叠自动展开定位、21 处统一折叠微交互与三档正交动效偏好（正常/柔和/关闭），以及 Codex 非致命 `item.error` 隔离（`#55`）与 Coordinator 压缩重注及防越权改码护栏（`#56`）；`v2.6.0` 进一步为 `#goal-companion` 新增多任务并行聚焦与可折叠迷你多轨列表，支持一键锁定任意并行任务或未归类活跃线程轨并保留全局告警与未挂靠待决策提示。
- **`v3.0.0` 全盘风格 1 柔雾细线视觉统一、方案 C+D 响应式工作台与 View D 对齐（`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`）**：全盘卡片、嵌套块、扁平悬停行、去框单据编号、微胶囊、分段切换槽与表单控件 1:1 统一为风格 1 柔雾细线视觉语言（深/浅双主题与状态着色开关四态对称），同时 100% 保留 `#goal-companion` 6 套纯 SVG 皮肤、迷你多轨列表与精确 `19` 处既有动效（`0` 处 `transition: all`）。工作线程区由 `ResizeObserver`（`>= 640px`）+ CSS `@container pt-threads` 双驱动且保持单一 `.o2-th` 渲染源，实现窄屏（`< 640px`）非空状态泳道与宽屏（`>= 640px`）全宽一体化主从双栏无缝切换：左轨升级为方案 1 柔雾内嵌文字胶囊进度条（`18px` 原位保活）与 9–10 项固定高度（`min(640px, calc(100vh - 96px))`），右栏提供「活跃线程 | 已归档关联线程」双页签及页签栏最右端按需显示的 `26px` 幽灵折叠图标（`dec-239`，宽屏隐藏冗余总折叠按钮）。任务档案 View D 经共享 `scrollbar-gutter: stable` 实现有无滚动条 `0.00px` 宽幅对齐、中性分段滑块（`.pt-dossier-tabs`）与低噪待办交互（区分方形完成框与圆形虚线批量推进框、静息降噪拖拽手柄与幽灵操作按钮），并在实况速览、知识库、已归档与按标签筛选浮层全盘统一盒内渐隐 `1px` 细分割线。
- **`v3.1.0-rc.2` 6 项目并发首屏零降级根治（`#93`）、全前端 9 项 `uiPrefs` SSR 持久化（`API rev 40` / `50` 能力）、View D 冲突横幅行级 Diff 与 `v3.1.0` 主线（`#92` / `#90` / `#91`）**：通过异步缓存覆写 `/_sidecar/get-conversation-metadata` 消灭事件循环阻塞，建立 `ListConversations` 全局跨项目单飞合并与 `AbortSignal` 断连退避机制，引入 0 活跃线程快路径防误降级，并在前端新增首屏 `booting` 态与 `focus` 防抢跑护栏彻底告别 6 项目并发下的假「未绑定总控」闪屏（`#93`）。将情绪伴侣皮肤、三档布局宽度、动效、状态底色、看板分组、3 处折叠与设置 Tab 共 9 项全前端外观与视图偏好统一原子落盘 `settings.json.uiPrefs`，配合服务端 SSR 首帧直出防闪烁（`pt-client-boot` + `<html data-*>`）与老用户 `localStorage` 一次性自动迁移，插件刷新或换端口不再重置。复用 `#70` 暂存与行级 Diff 引擎（含历史冲突只读回退）为 View D 档案冲突横幅提供一键展开 Diff 对比，并叠加 `v3.1.0` 主线：`lib/fallback.mjs`（`41` 文件漂移监控）分模式与全局最终兜底回退（`#92`：7 重首轮快败护栏、单次 Worktree 复用与回滚、双向并发互斥、跨跳权限只紧不松、`claude_ssh_secret_detected` Fail-Closed 阻断、`.o2-fb-pill` 与 View B 横幅）、三档宽屏布局（固定 `960px` / 宽幅弹性 `1440px` 默认 / 全宽铺满 `Fill`）配最高 `380px` 左轨与双行标题、`#goal-companion` 进度条直达档案与行内 `thr-NNN` 超链接预览（保真返回栈），以及 `#90`/`#91` 全仓性能竞态加固（`/api/state` 零读盘风暴、`O(1)`/`O(K)` 归档摘要缓存、`O(T + M)` 任务预索引与编辑器/归档防覆写护栏）。
- **`v3.1.0-rc.3` 聚合「待办」工作台（`#94` / `API rev 41` / `51` 能力 `task_todos_workbench`）、View D 升级、对称排序与 13 键 `uiPrefs` 持久化**：顶栏新增第 4 个主 Tab **「待办」** 聚合工作台（**`精修 A 清单 | 精修 D 阶段/实测时间双模式甘特`**），配合 `GET /api/task_todos`、严格 POST-only `POST /api/task_todos_action`、跨任务 `[BOARD_TODO_ADVANCE]` 批量推进与 `liveTaskRoadmapCache` + `scopeTodoSummaryCache` 保障冷降级零磁盘 I/O 下 `tasksDigest` 与 `#cnt-todos` 一致。支持白名单挂载工作区 `.md` 与 `<appDataDir>/brain/<uuid>/*.md` 多章节外部清单（跳过围栏代码块、保留行内链接/`thr-NNN`/优先级胶囊与 `Day 1..4` 子说明及字节无损双向写回）。同步升级 View D 单任务档案（纯正 Style 1 无框「下一步聚焦」卡片 `.pt-dossier-next-card` 含活跃 `thr-NNN`/待决策 `dec-NNN` 胶囊与统一优先级展示），并为 View B 任务详情与「已归档」主面板新增默认倒序的 **`倒序 | 顺序`** 对称排序开关（含窄屏 `.pt-arch-sort-mini` 与缺失/非法时间戳双端沉底），全部接入 **13 键 `settings.json.uiPrefs`** 跨重启 SSR 持久化（`todoViewMode`、`todoGanttMode`、`detailArchivedSortOrder`、`archivedSortOrder`），同时维持 `theme.css` 精确 `19` 处 `infinite` / `0` 处 `transition: all` 及全 10 份 README 零 `U+00B7` 中圆点与零 Unicode 三角/菱形。
- **按模式归档、批量清理与待决策收口**：只读与 Review 线程汇报后可自主归档；Worktree 代码线程（位于 `../.worktrees/<repo>/<thread-slug>`）保留至用户验收通过后自动归档，并兼容常规合并与 `cherry-pick` 清理。工作线程标题栏提供总控级 **`一键归档`** 按钮，经 `#pt-modal` 确认并由服务端实时复核后向总控发送结构化 `[BOARD_ACTION]` 批量清理干净已合入 Worktree；已归档页签新增 **`全部 / 待清理 Worktree`** 胶囊筛选器与实时计数（对无工作树归档保持零 LS/Git 轮询开销）。显式决策支持 `send_coordinator` / `archive_thread` / `dismiss` 快捷按钮与内联 `custom_reply` 自定义指令回复（具备幂等认领、忽略审计字段 `dismissReason` / `dismissSource` 与解决后 `merge_ready` 回弹抑制），并与 Worktree 自动提示按线程去重。当已归档的 Antigravity 工作线程被还原重跑时（`#86`），通过 `PreInvocation` / `Stop` Hook 与 12 秒节流 `ListConversations` 配合增量 `transcript.jsonl` 两段式对账（严格以新步数增长或运行态拦截历史误复活，并自动迁移已退休总控与兜底已清理 Worktree 文案），自动将其唤回活跃态、补发 `[THREAD_COMPLETION_SYNC]` 回调并更新关联任务档案，同时在已归档列表、任务卡与详情抽屉提供仅 POST 的 **`恢复`** 入口（`POST /api/thread_unarchive`）。
- **双层共享项目记忆与 AI 智能拆分**：将 `.agents/rules/project-memory.md` 保持为常驻薄索引（`<= 60` 行 / `~4KB`），模块细节沉淀至按需 `.agents/memory/<topic>.md` 并在派发时按关键词自动推荐。支持存量单文件记忆一键无损升级（保留校验通过的 `legacy` 归档与原子回滚，并明确归档弹窗仅重置本地状态）、在 `legacy` 专题卡片一键触发 **`智能拆分`**（`[LEGACY_TOPIC_SPLIT_REQUEST]`，由总控语义拆分并自动清理旧归档）、受控默认合入规范以及跨进程文件锁保护。
- **Fail-Closed 隔离、后台看门狗与 `update_steps` 解锁（`#40`）**：基于实时 `GetConversation` 元数据与 Git 主仓库根执行跨项目隔离（`get_thread_detail` / `send_thread_message` / `archive_thread` 默认强制校验作用域，除非显式传 `scope: "*"`；项目内 `thr-NNN` 与兼容旧 `#N` 检索均严格限定于当前项目）。内置按项目独立运行的非阻塞后台看门狗（`lib/watchdog.mjs`），巡检长时卡滞、异步 `run_command` 任务与状态失配并支持静默、冷却与原子认领去重；`dispatch_thread` 与后续续跑经 `SendUserCascadeMessage` 携带 `customAgentSpec`（`AGENT_SURFACE_CLI`）及具体 `plannerConfig` 硬护栏（遇字段拒绝自动 fail-open 重试），为 Worker 线程精准解锁 `update_steps` 实时进度清单且对 Coordinator 零污染。
- **三档默认模型、斜杠技能、时长遥测与前端性能（`#36`）**：两级模型家族 + 思考档位悬浮选择器支持线程中途切模型，明确展示「下一条消息生效」草稿态横幅与一键还原，配合 `Extra High` 全链路归一化、三档独立默认模型（Worktree / 只读 / Review）与原生 **`inherit`（跟随总控）**；内联预览支持 `/` 斜杠指令与 Skill 补全（`lib/slash-commands.mjs`、`#pt-slash-menu` 键控原地无闪烁高亮、`.is-kb-nav` 防静止光标抢焦、`[pt-skill-trigger]` 触发块注入及主窗口专属命令接力横幅）；零额外 RPC 展示 Token 总量、压缩线进度、压缩次数以及多轮累计/运行中实时递增/归档冻结时长统计。Swarm 风格看板采用 `--pt-*` 独立令牌、结构化状态摘要与卡片元信息徽章、`ReadProject` 真实项目名、防折叠裁剪的 `.chat-stream` / `.trace-box` 布局、主看板轮询滚动保活（`beginBoardScrollPreserve`）与键控原地 DOM 调和（`#o2-overview-top` / `#o2-threads-list`）、工作线程区可折叠开关（`localStorage` 持久化且保持 `#o2-overview-top` 实时活跃）、大归档 15/20 条/批懒加载与 `data-rel-ts` 原地相对时间刷新、1:1 内联 **`Preview`** 抽屉（支持实时停止取消）与 **`Open ↗`** 弹出，设置页支持 `自动 / 简体中文 / 繁體中文 / English` 界面语言选择、首屏零闪屏注水与无刷新防竞态实时切换（同时保持工作线程对话语种跟随用户提问，`#78`），并配齐 10 语种共 20 张深浅色工作流 SVG。
- **独立 Codex CLI / Claude Code 引擎、三模式 SSH 传输（`#72`、`#75`）、统一设置与外部会话维护空间（`#27`、`#30`-`#32`、`#34`、`#36`、`#71`、`#73`）**：脱离 Antigravity LS 在隔离 Git Worktree（或只读/审查作用域）调度 `codex exec` / `codex exec resume` 或 `claude -p` NDJSON（`lib/engines/`），在 Windows 下静态解包 npm `.cmd`/`.js` shim 直连原生可执行文件并优选真 CUI `node.exe` 消除黑框闪烁；`lib/engines/claude-{client,events,engine,ssh,ssh-mirror,ssh-mirror-pullback,ssh-packer}.mjs`（`#71`、`#72`、`#75`）完整提供 Worktree 权限模式（`bypassPermissions`/`acceptEdits`/`auto`，处于 `stdin_review`、`remote_mirror` 或非 Worktree 等不可选锁定态时在设置页与派发抽屉自动整块隐藏并在切回时无损恢复）、只读/审查工具白名单锁定、Windows Git Bash 与认证环境探测（`/api/claude_probe`）、图片附件投递、子代理/`TodoWrite` 进度映射、费用与缓存写入遥测及可复制 `claude --resume`，并支持三模式 OpenSSH 传输（`stdin_review` 无盘 diff/文件安全打包、密钥/字节上限预检、`POST /api/claude_ssh_preview`、设置读取保存零隐式拨号与 Worktree/图片禁用；`remote_mirror` 单向增量 Git bundle/补丁远程隔离快照同步，零共享挂载、零宿主 `.git/` 写入、解锁全库只读 `Read,Grep,Glob`、零外拨干跑预演及 Worktree/图片拦截，并支持层 A 并集镜像排除（`mirrorExcludePatterns` 与仓根 `.aptmirrorignore`，同时跳过打包与密钥扫描）及层 B 仅限本地项目的精确路径密钥扫描豁免（`secretScanExemptPaths`，`#80`，硬禁敏感文件并在预演高亮警示），并新增仅限本机 `settings.json` 生效的 `remote_mirror` 正文密钥扫描显式开关（`mirrorContentSecretScanMode`：`strict` / `off`，`#84`，绝不读取 `.aptmirrorignore`、仍强制拦截 `.env`/私钥/二进制与层 A 规则、为 `off` 时跳过 clean OID 缓存防投毒且不影响 `stdin_review`），并支持受控双向 `remote_mirror` 代码编辑（`#82`：仅本机 `mirrorWriteMode` 支持 `off` / `review_patch` / `auto_apply`，以统一分段胶囊联动可写态提示，开启后解锁 `createWorktree: true` 与 `Edit`/`Write` 锁定 `acceptEdits` 且禁 `Bash`，远端无 `.git`，经 `PT_PULL_V1` 安全回流至本机隔离 Worktree 并配套 View B 行级 Diff 审阅/冲突处置与 `GET /api/mirror_pullback_detail`、strict POST `POST /api/mirror_pullback_action`）；以及 `remote_workspace` 最长前缀宿主机到 POSIX 路径映射、按主机（per-host）`serialOnly` 409 并发守卫、`stdin_review` 后续追问自动复用初始 `reviewContext` 重打包与显式 `POST /api/claude_probe` 探测）；`lib/engines/codex-external-sessions.mjs`（`#32`）与 `lib/engines/claude-external-sessions.mjs`（`#73`）共同支撑统一「外部会话」维护空间（支持 `All | Codex | Claude` 胶囊筛选，且当激活 SSH 传输时严格仅限本地扫描、零隐式 SSH 拨号），按当前工程主仓及 Worktree 作用域安全发现并只读预览未托管 `~/.codex/sessions` 与本机 `~/.claude/projects` 会话及可复制 `codex resume` / `claude --resume` 指令，而 `lib/engines/codex-external-archives.mjs`（`#36`、`#73`）将按引擎键隔离的本地可逆软归档持久化至 SQLite `apt.db`（`external_codex_archives` 表，零修改 `~/.codex/` 与 `~/.claude/` 原生文件与数据库），配合鉴权后 `stamp` 增量短路及按当前筛选视图批量归档/恢复交互。设置页采用零缝隙紧贴顶栏的吸顶页签全宽不透明遮罩、统一分段胶囊与高对比纯滑块开关，顶部统一配置 `worktree` / `readonly` / `review` 的三引擎 `[引擎] + [模型] + [档位]`，配合离线目录兜底（`models_cache.json`、`~/.claude/settings.json`）、`worktree_removed` 隔离、`danger-full-access` 风险确认及白名单 `@openai/codex` 一键安装（`POST /api/codex_install`）。
- **防卡重连降级、读快路径、可观测性与双语更新器（`#38`）**：精简高频 `/api/state` 载荷并设定 7 秒时间预算降级快照与首屏 `getWorkspaceUris` 超时恢复卡（**`Retry Now`**），MCP `manage_decisions(list)` 走本地同步读快路径（零 LS RPC 与零 Git 子进程开销），`sidecar.log` 记录慢请求与进程异常诊断日志；Transcript 与 Codex 事件缓存设 48 MB / 256 与 16 MB / 128 双上限，并由 `node:sqlite` WAL `apt.db`（`lib/db.mjs`、`lib/sqlite-migration.mjs`）接管状态与无损迁移以淘汰旧文件锁及 `sync-claims/` 目录；双渠道 **`stable`** / **`dev`** 安全 `--ff-only` 升级与 `lib/updater.mjs` 1:1 中英双语 GitHub Release 日志展示（含 SemVer 下界校验与 `git_commit_fallback`），配合覆盖 `41` 个核心文件的 `lib/version-drift.mjs` 监控、`<meta name="pt-client-boot">` 双向漂移检测，以及 `v2.1.1`（`#41`）跨进程 MCP 运行快照（`runtime/mcp-<pid>.json`）与 Sidecar 热重启持久化 `pending-reload.json` 待重载提醒；进一步通过 `#81` 接入官方 `RefreshMcpServers` / `GetMcpServerStates` 实现应用内 MCP 热重载（更新后自动 fail-open 热重载，并在漂移横幅与设置页提供 `POST /api/hot_reload` 一键热重载按钮，配合精确 `pluginRoot` 匹配、在途工具防中断守卫 `mcp-<pid>.inflight.json` 与有界快照轮询，无需整页重载窗口）。

</details>

<details>
<summary><strong>开发版安装、目录结构与测试</strong></summary>

### 开发版 / 先行版渠道（`dev`）

干净的 Git 安装可直接在 Sidecar **设置 → 版本与更新** 中切换 **`stable`** / **`dev`**，也可使用 CLI 或命令行：

```bash
# 一键安装先行版（dev 渠道）
npx @agy-tools/apt --channel dev

# 或直接克隆 dev 分支
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# 或将已有安装切换至 dev 分支
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### 目录结构

```text
apt/
├── plugin.json                             # Antigravity 2.0 插件清单
├── mcp_config.json                         # Coordinator MCP 工具服务声明
├── hooks.json                              # PreInvocation / PreToolUse / Stop 生命周期钩子
├── assets/
│   ├── logo.svg                            # 矢量插件与仓库 Logo
│   └── workflow-*.svg                      # 全 10 语种 20 张深浅色自适应三轨工作流配图
├── rules/AGENTS.md                         # Coordinator 与 Worktree 隔离规则
├── skills/coord/SKILL.md                   # /coord 技能工作流指引
├── mcp/server.mjs                          # Stdio MCP Server（apt-coordinator、9 工具、漂移与双装提醒）
├── scripts/
│   ├── hook-handler.mjs                    # 完成提取、原子去重、迁移提示与 v20 指令续期
│   └── run-hook.{sh,cmd}                   # 跨平台生命周期钩子启动封装脚本
├── lib/
│   ├── db.mjs                              # 原生 node:sqlite WAL 表结构、预编译查询、写事务、CAS 锁与性能统计
│   ├── engines/
│   │   ├── index.mjs                       # 执行引擎注册表、能力标志与类型归一化
│   │   ├── antigravity-engine.mjs          # Antigravity LS 线程适配器
│   │   ├── claude-client.mjs               # Claude Code 环境探测、Git Bash 检查、鉴权与 settings.json 目录
│   │   ├── claude-engine.mjs               # Claude Code `-p` NDJSON 执行器、PID 追踪与权限校验
│   │   ├── claude-events.mjs               # Claude stream-json 事件解析、子代理/TodoWrite 与费用遥测
│   │   ├── claude-external-sessions.mjs    # 外部原生 ~/.claude/projects 按作用域本地只读发现与预览
│   │   ├── claude-ssh-mirror.mjs           # SSH remote_mirror 单向增量 Git bundle/补丁同步、零外拨预演与快照 GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # PT_PULL_V1 无 .git 受控 Diff 回流、安全/CAS 守卫与本机 Worktree 原子应用
│   │   ├── claude-ssh-packer.mjs           # SSH stdin_review 无盘 diff/文件安全打包与硬编码密钥/上限预检
│   │   ├── claude-ssh.mjs                  # OpenSSH 参数构造、POSIX 路径映射、远程 PID 终止与显式连通探测
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume 执行器、PID 追踪与标签格式化
│   │   ├── codex-client.mjs                # 零计费环境探测、离线目录、登录检查与安全一键安装
│   │   ├── codex-events.mjs                # JSONL 事件流解析、16MB LRU 缓存与路径兜底自愈
│   │   ├── codex-external-archives.mjs     # 外部原生 Codex & Claude 会话本地可逆软归档存储（按项目隔离）
│   │   └── codex-external-sessions.mjs     # 外部原生 ~/.codex/sessions 按作用域只读发现与预览
│   ├── fallback.mjs                        # 双阶段分模式与全局最终兜底模型/引擎回退器（#92）
│   ├── install-guard.mjs                   # 插件双装冲突检测与安全手动卸载命令生成器
│   ├── ls-client.mjs                       # 本地 ConversationService 客户端与 apt 状态目录解析
│   ├── memory.mjs                          # 双层薄索引、按需专题记忆、并发锁与存量无损升级
│   ├── migration.mjs                       # 跨进程原子无损迁移（project-threads -> apt）与过渡态管理
│   ├── model-format.mjs                    # 两级模型目录、思考档位格式化与 inherit 解析
│   ├── slash-commands.mjs                  # 内联 / 指令与 Skill 扫描发现、缓存与双层触发注入
│   ├── sqlite-migration.mjs                # 旧版 JSON 至 apt.db WAL 的跨进程原子无损迁移与备份校验
│   ├── store.mjs                           # 工程隔离注册表、thr-NNN 序号、待决策、时长与批量动作
│   ├── tasks.mjs                           # 工程隔离总控任务列表（tsk-NNN）、线程关联与 SQLite 1:N 一致性
│   ├── transcript.mjs                      # 会话日志解析、48MB LRU 缓存、异步任务与运行时长遥测
│   ├── updater.mjs                         # 双渠道插件版本检查与安全快进本地更新器
│   ├── version-drift.mjs                   # 41 文件启动指纹、跨进程 MCP 漂移与热重启待重载检测器
│   └── watchdog.mjs                        # 按项目独立非阻塞后台看门狗巡检与卡滞恢复
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 视图配置（APT）
│   ├── package.json
│   ├── main.mjs                            # 本地 API 服务（rev 41）、双装守卫、一键换绑与三引擎路由
│   ├── index.html                          # Swarm 风格 APT 看板、冲突/迁移引导卡片、设置页与预览抽屉
│   ├── theme.css                           # --pt-* 独立命名空间样式表（深浅色主题）
│   └── app.js                              # 实时轮询、斜杠菜单、模型草稿态、三引擎与迁移引导交互
└── tests/*.test.mjs                        # 零依赖 Node.js 自动化测试套件
```

### 运行测试

```bash
node --test tests/*.test.mjs
```

</details>

---

友情链接：[LINUX DO - 新的理想型社区](https://linux.do) | 开源协议：[MIT License](./LICENSE)
