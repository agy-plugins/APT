<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    面向 <strong>Antigravity 2.0 Desktop</strong> 的多 Agent 并行工程工作台：以单一总控会话拆分任务、异步编排子线程，并集中处理待确认决策。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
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

52 秒配音演示：总控拆分并派发任务，子线程在隔离 Git Worktree 中并行执行，待确认事项集中于右侧看板处理。

https://github.com/user-attachments/assets/5788d8fb-0544-4af1-8615-118e249cf1bc

## 核心能力

| 能力模块 | 核心机制 |
| --- | --- |
| 🧭 **主控与子线程编排** | `/coord` 绑定常驻总控，异步派发三类子线程：独立 Git Worktree 编码、只读排查与代码评审；结果自动回传，人工确认后合入主分支。 |
| 🧠 **项目知识库与规则同步** | 维护常驻索引与按需主题两级共享记忆，自动提取并同步项目规则至各子线程，约束模型输出范围、降低幻觉。 |
| 📥 **决策看板** | 集中展示需人工介入的阻塞项、合入与归档请求；每项提供快捷操作与自定义回复入口。 |
| 📁 **任务档案管理** | 按任务（`tsk-NNN`）自动维护关联线程、执行时间线与参考文档；支持后台增量更新及冲突 / 审核模式下的逐行 Diff 确认。 |
| ✅ **待办与进度追踪** | 跨任务聚合待办事项，支持清单与甘特图（阶段 / 实测时间轴）视图，与任务档案及外部 `.md` 清单文件双向无损同步。 |
| ✨ **桌面侧栏与交互体验** | 宽屏分栏与窄侧栏自适应；支持划词引用、图片附件、已归档搜索与正倒序、多语言切换及本地持久化偏好。 |
| 🤖 **三方模型与多引擎** | 集成 Antigravity、Codex CLI 与 Claude Code（本地与 SSH 远程）；支持按线程类型配置默认引擎 / 模型及不可用时自动回退。 |

## 架构与核心工作流

<p align="center">
  <img src="./assets/workflow-zh-CN-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 架构与核心工作流" />
  <img src="./assets/workflow-zh-CN-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 架构与核心工作流" />
</p>
<p align="center"><sub>总控负责任务拆分、知识库同步与线程编排；三轨子线程并行执行后将决策与进度回传看板。</sub></p>

## 快速开始

> 零运行期依赖，无需 `npm install`。需要 Node.js >= 22.13.0（内置 `node:sqlite`）；当系统 Node 版本不足时，Hook 自动回退至 `agy-node`。

**方式一：`npx` 安装（推荐）** —— 将插件克隆至 `~/.gemini/config/plugins/apt`，支持在看板设置页直接检查并应用更新。

```bash
npx @agy-tools/apt                 # 安装稳定版（main 分支）
npx @agy-tools/apt --channel dev   # 安装先行版（dev 分支）
npx @agy-tools/apt doctor          # 环境诊断（git / Node / 重复安装检查）
npx @agy-tools/apt status          # 查看版本、分支与更新渠道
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
| 在 **Customizations → Plugins** 中启用 **APT**。 | 在主对话输入 `/coord` 固定为常驻项目总控。 | 点击右上角边栏 **`+`** 查看进度、档案与待办。 |

<details>
<summary><strong>底层技术参考与协议契约（开发者参考）</strong></summary>

### MCP 总控工具（`apt_coordinator`，10 个）

| 工具名 | 作用说明 |
| --- | --- |
| `init_project_coordinator` | 将当前会话绑定为 `[Coordinator]`，注册生命周期钩子并初始化薄索引 `.agents/rules/project-memory.md` 与默认合入规范。 |
| `dispatch_thread` | 按 `threadType`（`worktree` / `readonly` / `review`）与引擎参数通过 Antigravity、`codex` 或 `claude` 后台派发线程，按需创建隔离 Git Worktree。 |
| `list_threads` | 按项目作用域同步并列出活跃或已归档线程，展示 `thr-NNN` 编号、实时 `runState`、步骤进度、Git 状态与最新摘要。 |
| `get_thread_detail` | 局部刷新并查询单个线程的元数据、Git 状态与总结，支持项目内 `thr-NNN`（兼容旧 `#N`）或会话 UUID。 |
| `send_thread_message` | 不离开左侧总控会话，向既有工作线程后台发送追问、纠偏或补充指令。 |
| `archive_thread` | 归档已完成或废弃线程，并在工作区干净且已合并（含 `cherry-pick` 等价提交）时安全移除 Worktree 与分支。 |
| `update_project_memory` | 维护双层共享记忆：薄索引（`.agents/rules/project-memory.md`，`<= 60` 行）与按需专题（`.agents/memory/<topic>.md`），自动同步活跃 Worktree。 |
| `manage_decisions` | 登记、列出、解决或忽略置顶于看板的 **待决策** 卡片，支持快捷按钮与自定义指令直接回复（`custom_reply`）。 |
| `manage_tasks` | 创建、更新、关联线程、完成与归档按项目隔离的总控任务（`tsk-NNN`），并维护任务档案与关联文档。 |
| `manage_task_todos` | 对任务档案 Markdown 待办执行行级 CRUD（`list` / `insert` / `update` / `delete` / `batch`），按稳定键精确寻址。 |

### 核心协议、能力矩阵与安全边界

- **协议与持久化**：基于 `v20` 生命周期钩子（`PreInvocation` / `PreToolUse` / `Stop`，`DIRECTIVE_VERSION = 28`）与原生 `node:sqlite` WAL（`apt.db`），实行跨项目 Fail-Closed `thr-NNN` / `tsk-NNN` 隔离、14 项 `uiPrefs` 跨重启 SSR 首帧持久化（`ui_prefs_persistence`）、双层记忆智能拆分与一键 AI 整理（`memory_tidy`）及 `v1.x -> v2.0.0` 跨进程原子迁移与双装冲突守卫（`lib/migration.mjs`、`lib/install-guard.mjs`）。
- **工作台与 API 契约（`API rev 52` / `63` 项能力）**：`sidecars/threads/main.mjs` 暴露 `63` 项 `SERVER_CAPABILITIES`，核心涵盖总控任务与标签（`#39`、`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`）、任务档案与 Diff 审阅（`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`）、聚合待办工作台（`task_todos_workbench`）、工作线程交互与归档唤回（`#40`、`#86`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`thread_unarchive`）、语言、记忆整理、提示词挂载、技能管理、更新器与模型兜底（`ui_language_setting`、`model_fallback_settings`、`hot_reload_mcp`、`memory_tidy`、`update_dismiss_and_fallback`、`detached_bundle_update`、`controlled_sidecar_restart`、`prompt_mounts`、`prompt_mounts_model_filter`、`skills_panel`、`skills_manage`）及外部引擎与 SSH（`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`、`remote_access_gateway`、`remote_access_tailscale_serve`、`remote_access_streaming_and_attachments`、`remote_access_client_diagnostics`）。
- **多引擎、OpenSSH 三模式与外部会话**：支持 **Antigravity**（`update_steps` 与自动唤回）、**Codex CLI** 与 **Claude Code**，统一「外部会话」中心（`#73`，`external_sessions_hub` / `claude-external-sessions.mjs`）只读发现并软归档本地 `~/.codex/sessions` 与 `~/.claude/projects`。Claude OpenSSH（`claude-ssh.mjs`）提供 `stdin_review` 无盘打包（`claude-ssh-packer.mjs`，后续追问自动重打包 `reviewContext` 并严格按主机串行）、`remote_mirror` 增量隔离镜像（`claude-ssh-mirror.mjs`，支持层 A `mirrorExcludePatterns` + `.aptmirrorignore` 过滤、层 B `secretScanExemptPaths` 豁免、`mirrorContentSecretScanMode` 扫描开关与受控写回流）及 `remote_workspace` 路径映射。
- **漂移监控与热重载**：`lib/version-drift.mjs` 监控 `65` 个核心模块文件，支持跨进程 MCP 运行快照对比、热重启待重载提醒及应用内 MCP 一键热重载（`hot_reload_mcp`）。

### 3.x 与早期版本演进

- **v3.2.0-rc.2**（`dev` 先行版）：新增技能管理模块 Phase 1 与 Phase 2（`tsk-102` / `tsk-104`、`skills_panel`、`skills_manage`），复用「知识库」页签新增第 3 子页签「技能」，提供多目录与 Windows Junction 安全扫描、三引擎原生可见性标注、Worktree `.agents/.claude/.codex/skills` 同步、派发抽屉轻量桥接、外部目录导入（项目安全复制 / 全局复制或 Junction，双路径防自环）、`.disabled` 目录级原子无损卸载/加载、软链/Junction 仅解绑入口安全删除、`builtin`/`plugin` `403` 只读保护、`/` 菜单缓存联动及远程双角色 `403` 封锁（`REMOTE_BLOCKED_ROUTES`）；新增第三方本地聚合 MCP（如 `agy-fast`）兼容双重护栏，在总控与只读档案刷新线程经 `PreToolUse` 拦截写/执行类第三方 MCP 工具（零 DB 开销放行 `apt_coordinator` 与只读工具），并在 Worktree 提示词与 `rules/AGENTS.md` 强制支持 `cwd` 的本地 MCP 工具显式传入隔离 Worktree 绝对路径；同步 `API rev 52`（`63` 项能力 / `65` 个漂移监控文件）。
- **v3.2.0-rc.1**（`dev` 先行版）：新增外部提示词挂载、模型通配匹配与按模型 / 角色单次生效峰值 Token 估算（`tsk-100`、`prompt_mounts`、`prompt_mounts_model_filter`）、知识库薄索引与专题一键 AI 整理（`tsk-099`、`memory_tidy`、`DIRECTIVE_VERSION = 28`）、更新器代理适配与 403/429 回退 / 忽略策略 / 离线 `.bundle.gz` 独立更新 Worker 及受控 Sidecar 重启（`tsk-096`）、`manage_task_todos` MCP 工具（增至 10 工具）与档案结构化 Delta 合并（`#97`）、伴侣轨道跨区域联动（`tsk-094`）、甘特左栏拖拽调宽与 14 项 `uiPrefs`（`tsk-095`）、Windows `atomic-fs` 写入重试加固、iOS APTRemote 窄屏修复，以及 `API rev 50`（`61` 项能力 / `64` 个漂移监控文件）。
- **v3.1.0**：新增内置可选远程访问模块（`#95`：零默认开销按需懒加载 `lib/remote/*`、Tailscale Serve 安全自动托管、12 MB 附件、Fail-Closed 206 实时串流、异步分层 gzip、`sinceStamp` 99.86% 省流、端侧脱敏诊断日志上报与原生 iOS 26 Liquid Glass 客户端）、聚合「待办」工作台（`#94`：清单 / 甘特双视图与外置 `.md` 清单双向无损同步）、多项目并发防假未绑定与 13 键 `uiPrefs` 跨重启 SSR 持久化（`#93`）、View D 冲突行级 Diff、分模式与全局兜底模型回退（`#92`）、并发与内存性能优化（`#90`/`#91`）、`API rev 45`（`55` 项能力 / `55` 项漂移监控文件）及 10 语种 README 与 20 张工作流 SVG 重构。
- **v3.0.0**：统一全盘视觉风格与卡片样式，提供响应式 C+D 主从工作台（窄屏泳道 / 宽屏双栏）及任务档案布局对齐。
- **v2.x & v1.x**：确立 `v20` 协议、9 工具 `apt_coordinator`、SQLite WAL `apt.db`、双层记忆、Codex / Claude 多引擎与 SSH 传输，以及 `v1.x -> v2.0.0` 无损迁移（旧状态目录只读保留）。

</details>

<details>
<summary><strong>开发版安装、目录结构与测试</strong></summary>

### 先行版渠道（`dev`）

干净的 Git 安装可在 Sidecar **设置 → 版本与更新** 中切换 **`stable`** / **`dev`**，或使用命令行：

```bash
npx @agy-tools/apt --channel dev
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
│   └── workflow-*.svg                      # 全 10 语种 20 张深浅色自适应工作流配图
├── rules/AGENTS.md                         # Coordinator 与 Worktree 隔离规则
├── skills/coord/SKILL.md                   # /coord 技能工作流指引
├── mcp/server.mjs                          # Stdio MCP Server（apt_coordinator、10 工具）
├── scripts/
│   ├── hook-handler.mjs                    # 完成提取、原子去重与 v20 指令续期
│   └── run-hook.{sh,cmd}                   # 跨平台生命周期钩子封装脚本
├── lib/
│   ├── db.mjs                              # 原生 node:sqlite WAL 存储与事务锁
│   ├── engines/
│   │   ├── index.mjs                       # 执行引擎注册表与能力标志
│   │   ├── antigravity-engine.mjs          # Antigravity LS 线程适配器
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # 本地 ~/.claude/projects 只读发现与预览
│   │   ├── claude-ssh.mjs                  # OpenSSH 参数构造、路径映射与探测
│   │   ├── claude-ssh-packer.mjs           # SSH stdin_review 无盘 diff/文件安全打包
│   │   ├── claude-ssh-mirror.mjs           # SSH remote_mirror 增量快照同步与 GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # PT_PULL_V1 受控 Diff 回流与原子应用
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # 双阶段分模式与全局模型/引擎回退器
│   ├── install-guard.mjs                   # 插件双装冲突检测与安全清理指引
│   ├── ls-client.mjs                       # 本地 ConversationService 客户端
│   ├── memory.mjs                          # 双层共享项目记忆与并发锁
│   ├── migration.mjs                       # v1.x -> v2.0.0 跨进程原子无损迁移
│   ├── model-format.mjs                    # 模型目录、思考档位与 inherit 解析
│   ├── remote/                             # 可选远程网关、Tailscale、206 串流与脱敏诊断
│   ├── slash-commands.mjs                  # 内联 / 指令与 Skill 扫描发现
│   ├── sqlite-migration.mjs                # JSON 至 apt.db WAL 无损迁移
│   ├── store.mjs                           # 工程隔离注册表、thr-NNN、待决策与偏好持久化
│   ├── tasks.mjs                           # 总控任务（tsk-NNN）、档案与待办工作台同步
│   ├── transcript.mjs                      # 会话日志解析、LRU 缓存与时长遥测
│   ├── prompts.mjs                         # 外部提示词挂载、模型通配与单次峰值 Token 预算
│   ├── release-bundle.mjs                  # 离线 .bundle.gz 打包与校验
│   ├── skills.mjs                          # 多目录技能扫描、导入、.disabled 无损启停与安全删除
│   ├── task-todos.mjs                      # 统一 Markdown 待办行级 CRUD 与稳定键寻址
│   ├── updater.mjs                         # 双渠道版本检查、热重载与快进更新器
│   ├── update-worker.mjs                   # 独立进程离线更新 Worker
│   ├── version-drift.mjs                   # 65 文件启动指纹与跨进程漂移检测器
│   └── watchdog.mjs                        # 按项目独立非阻塞后台看门狗巡检
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 配置
│   ├── package.json
│   ├── main.mjs                            # 本地 API 服务（rev 52、63 项能力）
│   ├── index.html                          # APT 看板、任务档案、待办工作台与设置页
│   ├── theme.css                           # 独立 --pt-* 样式表（深浅色主题）
│   ├── app.js                              # 实时轮询、14 项 uiPrefs、三引擎与交互状态
│   └── remote/                             # 零内联脚本配对页、远程壳与桥接垫片
├── ios/APTRemote/                          # 原生 SwiftUI iOS 26 Liquid Glass 客户端
└── tests/*.test.mjs                        # 零依赖 Node.js 自动化测试套件
```

### 运行测试

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

友情链接：[LINUX DO - 新的理想型社区](https://linux.do) | 开源协议：[MIT License](./LICENSE)
