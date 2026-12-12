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

## 3.x 七大核心能力

| 核心能力 | 带来的体验 |
| --- | --- |
| 🧭 **主控线程与任务拆分管理** | **核心能力**：主窗常驻总控专注拆解与编排，异步调度多 Agent 子线程在独立 Git Worktree 改码、只读调研与独立审查三轨并行，完成任务推进与安全合入闭环。 |
| 🧠 **知识库自动提炼项目规则** | 双层共享项目记忆（常驻薄索引 + 按需主题库），跨线程自动沉淀、拆分并同步项目约定，避免主控幻觉与重复踩坑。 |
| 📥 **决策** | 集中收敛需要人工拍板的阻塞问题、合入与归档确认，支持快捷按钮、自定义指令与内联预览，大幅减少来回切换的心力损耗。 |
| 📁 **任务档案管理** | View D 单任务全貌档案，自动沉淀处理时间线与关联文档，支持后台 AI 增量整理与行级 Diff 审阅，长周期复杂任务脉络清晰不丢失。 |
| ✅ **待办** | 顶栏聚合待办工作台支持清单与甘特双视图（含阶段推进与实测时间轴），同时打通任务档案与外置 `.md` 清单双向同步，进度一目了然。 |
| ✨ **顺手易用的 UI** | 柔雾细线设计、三档宽屏与窄边栏自适应、情绪伴侣进度反馈、划词引用与图片附件、归档检索与双向排序、多语言及 13 项视图偏好跨重启持久化。 |
| 🤖 **三方模型支持** | 统一编排 Antigravity、Codex CLI 与 Claude Code（支持本地及 SSH 远程镜像/无盘审查），配备分模式默认路由与双阶段自动回退兜底。 |

## 核心工作流

<p align="center">
  <img src="./assets/workflow-zh-CN-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
  <img src="./assets/workflow-zh-CN-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 核心工作流" />
</p>
<p align="center"><sub>你只管拍板，总控按需派发代码、只读与审查三轨并行线程，结果自动回流看板一键处理。</sub></p>

## 快速开始

> 零外部依赖——需 Node.js >= 22.13.0 启用原生 `node:sqlite` WAL（`apt.db`），钩子内置 `agy-node` 自动回退，无需 `npm install`。

**方式一：一键 `npx` 安装（推荐）** —— 克隆完整 `.git` 至 `~/.gemini/config/plugins/apt`，保留内置双渠道热更新器，无任何运行期 `node_modules`。

```bash
npx @agy-tools/apt                 # 安装稳定版（main 分支）
npx @agy-tools/apt --channel dev   # 安装先行版（dev 分支）
npx @agy-tools/apt doctor          # 环境诊断（git / Node / 双装守卫）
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

### MCP 总控工具（`apt_coordinator`，9 个）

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

### 核心协议、能力矩阵与安全边界

- **协议与持久化**：基于 `v20` 生命周期钩子（`PreInvocation` / `PreToolUse` / `Stop`）与原生 `node:sqlite` WAL（`apt.db`），实行跨项目 Fail-Closed `thr-NNN` / `tsk-NNN` 隔离、13 项 `uiPrefs` 跨重启 SSR 首帧持久化（`ui_prefs_persistence`）、双层记忆智能拆分及 `v1.x -> v2.0.0` 跨进程原子迁移与双装冲突守卫（`lib/migration.mjs`、`lib/install-guard.mjs`）。
- **工作台与 API 契约（`API rev 41` / `51` 项能力）**：`sidecars/threads/main.mjs` 暴露 `51` 项 `SERVER_CAPABILITIES`，核心涵盖总控任务与标签（`#39`、`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`）、任务档案与 Diff 审阅（`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`）、聚合待办工作台（`task_todos_workbench`）、工作线程交互与归档唤回（`#40`、`#86`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`thread_unarchive`）、语言与模型兜底（`ui_language_setting`、`model_fallback_settings`、`hot_reload_mcp`）及外部引擎与 SSH（`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`）。
- **多引擎、OpenSSH 三模式与外部会话**：支持 **Antigravity**（`update_steps` 与自动唤回）、**Codex CLI** 与 **Claude Code**，统一「外部会话」中心（`#73`，`external_sessions_hub` / `claude-external-sessions.mjs`）只读发现并软归档本地 `~/.codex/sessions` 与 `~/.claude/projects`。Claude OpenSSH（`claude-ssh.mjs`）提供 `stdin_review` 无盘打包（`claude-ssh-packer.mjs`，后续追问自动重打包 `reviewContext` 并严格按主机串行）、`remote_mirror` 增量隔离镜像（`claude-ssh-mirror.mjs`，支持层 A `mirrorExcludePatterns` + `.aptmirrorignore` 过滤、层 B `secretScanExemptPaths` 豁免、`mirrorContentSecretScanMode` 扫描开关与受控写回流）及 `remote_workspace` 路径映射。
- **漂移监控与热重载**：`lib/version-drift.mjs` 监控 `41` 个核心模块文件，支持跨进程 MCP 运行快照对比、热重启待重载提醒及应用内 MCP 一键热重载（`hot_reload_mcp`）。

### 3.x 与早期版本演进

- **v3.1.x**：新增聚合「待办」工作台（清单 / 甘特双视图与外部 `.md` 同步）、13 键 `uiPrefs` 跨重启 SSR 持久化、分模式与全局模型回退、多项目并发首屏零降级及 View D 冲突行级 Diff。
- **v3.0.0**：全盘 Style 1 柔雾细线视觉统一、响应式 C+D 主从工作台（窄屏泳道 / 宽屏双栏）及 View D 精准对齐。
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
├── mcp/server.mjs                          # Stdio MCP Server（apt_coordinator、9 工具）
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
│   ├── slash-commands.mjs                  # 内联 / 指令与 Skill 扫描发现
│   ├── sqlite-migration.mjs                # JSON 至 apt.db WAL 无损迁移
│   ├── store.mjs                           # 工程隔离注册表、thr-NNN、待决策与偏好持久化
│   ├── tasks.mjs                           # 总控任务（tsk-NNN）、档案与待办工作台同步
│   ├── transcript.mjs                      # 会话日志解析、LRU 缓存与时长遥测
│   ├── updater.mjs                         # 双渠道版本检查、热重载与快进更新器
│   ├── version-drift.mjs                   # 41 文件启动指纹与跨进程漂移检测器
│   └── watchdog.mjs                        # 按项目独立非阻塞后台看门狗巡检
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 配置
│   ├── package.json
│   ├── main.mjs                            # 本地 API 服务（rev 41、51 项能力）
│   ├── index.html                          # APT 看板、任务档案、待办工作台与设置页
│   ├── theme.css                           # --pt-* 柔雾细线设计语言（深浅色主题）
│   └── app.js                              # 实时轮询、13 项 uiPrefs、三引擎与交互状态
└── tests/*.test.mjs                        # 零依赖 Node.js 自动化测试套件
```

### 运行测试

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

友情链接：[LINUX DO - 新的理想型社区](https://linux.do) | 开源协议：[MIT License](./LICENSE)
