<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    <strong>Antigravity 2.0 Desktop</strong> 向けのマルチエージェント並列エンジニアリングワークスペース：単一の Coordinator セッションでタスクを分割し、バックグラウンドのワーカースレッドをオーケストレーションし、保留中の意思決定を集約して処理できます。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
    <img src="https://img.shields.io/badge/dependencies-ゼロ依存%20(Node.js%20ESM)-34D399?style=flat-square" alt="ゼロ依存" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <strong>日本語</strong> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 製品紹介動画

52 秒の音声デモ：Coordinator がタスクを分割して割り当て、ワーカースレッドが隔離された Git Worktree で並列実行し、保留中の意思決定がサイドボードに集約されます。

https://github.com/user-attachments/assets/9b7a960d-8965-416e-9efa-b4894208fde5

## コア機能

| モジュール | コア機構 |
| --- | --- |
| 🧭 **Coordinator とスレッドオーケストレーション** | `/coord` で常駐 Coordinator を割り当て、独立した Git Worktree 編集、読み取り専用調査、コードレビューの 3 種類のワーカースレッドを非同期実行します。結果は自動返却され、承認後にマージできます。 |
| 🧠 **プロジェクト知識ベースと規約同期** | 常時読込の索引とオンデマンドトピックの 2 層共有メモリを維持し、プロジェクト規約を抽出して各ワーカースレッドへ同期することで出力範囲を制約しハルシネーションを抑えます。 |
| 📥 **意思決定ボード** | 人の判断を要するブロッカー、マージ、アーカイブ要求を一箇所に表示し、各項目にクイック操作と自由入力による返信先を備えます。 |
| 📁 **タスク記録管理** | タスク（`tsk-NNN`）ごとに関連スレッド、実行タイムライン、参照ドキュメントを自動維持し、バックグラウンド増分更新や競合およびレビュー時の行単位 Diff 確認に対応します。 |
| ✅ **Todo と進捗追跡** | タスク横断で Todo 項目を集約し、リストとガントチャート（フェーズ、実測タイムライン）を切り替えながら、タスク記録および外部 `.md` チェックリストと双方向にロスレス同期します。 |
| ✨ **デスクトップサイドバーと操作体験** | ワイド分割と狭幅サイドバーに自動適応し、選択テキスト引用、画像添付、アーカイブ検索および昇順と降順の切替、多言語切替、ローカル設定の永続化を提供します。 |
| 🤖 **サードパーティモデルとマルチエンジン** | Antigravity、Codex CLI、Claude Code（ローカルおよび SSH リモート）を統合し、スレッド種別ごとの既定エンジン、モデル設定と利用不可時の自動フォールバックに対応します。 |

## アーキテクチャとコアワークフロー

<p align="center">
  <img src="./assets/workflow-ja-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) アーキテクチャとコアワークフロー" />
  <img src="./assets/workflow-ja-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) アーキテクチャとコアワークフロー" />
</p>
<p align="center"><sub>Coordinator がタスク分割、知識ベース同期、スレッドオーケストレーションを担い、並列実行後の判断事項と進捗をボードへ集約します。</sub></p>

## クイックスタート

> ランタイム依存なし（`npm install` 不要）。Node.js >= 22.13.0（組み込み `node:sqlite`）が必要で、システムの Node が古い場合、フックは自動で `agy-node` にフォールバックします。

**方法 1：`npx` インストール（推奨）** — プラグインを `~/.gemini/config/plugins/apt` にクローンし、ボードの設定ページから更新の確認と適用を行えます。

```bash
npx @agy-tools/apt                 # 安定版をインストール（main ブランチ）
npx @agy-tools/apt --channel dev   # 先行版をインストール（dev ブランチ）
npx @agy-tools/apt doctor          # 環境診断（git、Node、重複インストール検査）
npx @agy-tools/apt status          # バージョン、ブランチ、更新チャンネル確認
```

<details>
<summary><strong>方法 2：手動 <code>git clone</code></strong></summary>

```bash
# macOS / Linux（安定版 main ブランチ）
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell（安定版 main ブランチ）
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ プラグインを有効化 | 2️⃣ Coordinator を固定 | 3️⃣ ボードを開く |
| :---: | :---: | :---: |
| **Customizations → Plugins** で **APT** を有効にします。 | メインチャットで `/coord` を入力し常駐 Coordinator に固定します。 | 右上サイドバーの **`+`** で進捗、タスク記録、Todo を確認します。 |

<details>
<summary><strong>技術リファレンス＆プロトコル契約（開発者向け）</strong></summary>

### MCP Coordinator ツール（`apt_coordinator`、10 ツール）

| ツール名 | 役割 |
| --- | --- |
| `init_project_coordinator` | 現在のセッションを `[Coordinator]` にバインドし、ライフサイクルフックと軽量インデックス `.agents/rules/project-memory.md` を初期化します。 |
| `dispatch_thread` | `threadType`（`worktree` / `readonly` / `review`）とエンジン設定に基づき、Antigravity、`codex`、または `claude` CLI 経由で分離スレッドをバックグラウンド起動します。 |
| `list_threads` | プロジェクト単位で `thr-NNN` ID、`runState`、ステップ進捗、Git 状態、最新要約を同期して一覧表示します。 |
| `get_thread_detail` | 単一スレッドのメタデータ、Git 状態、要約をローカル `thr-NNN`（旧 `#N` 互換）または UUID で部分更新・取得します。 |
| `send_thread_message` | 左側の `[Coordinator]` を離れずに、既存のワーカースレッドへ追加指示や軌道修正を送信します。 |
| `archive_thread` | スレッドをアーカイブし、クリーンかつマージ済み（`cherry-pick` 等価含む）の Git Worktree とブランチを安全に削除します。 |
| `update_project_memory` | 2 層共有メモリ（`.agents/rules/project-memory.md` `<= 60` 行と `.agents/memory/<topic>.md`）を読み書き・削除し、稼働中 Worktree へ自動同期します。 |
| `manage_decisions` | ボード上部に固定される **保留中の決定** の登録、一覧、解決、非表示を行い、クイックボタンと自由返信（`custom_reply`）に対応します。 |
| `manage_tasks` | プロジェクト分離された Coordinator タスク（`tsk-NNN`）の作成、更新、スレッド紐付け、完了、アーカイブ、タスク記録および関連ドキュメントを管理します。 |
| `manage_task_todos` | タスク記録の Markdown Todo に対し、安定キー指定で行単位 CRUD（`list` / `insert` / `update` / `delete` / `batch`）を実行します。 |

### コアプロトコル、機能マトリクス＆セキュリティ境界

- **プロトコルと永続化**：`v20` ライフサイクルフック（`PreInvocation` / `PreToolUse` / `Stop`、`DIRECTIVE_VERSION = 28`）およびネイティブ `node:sqlite` WAL（`apt.db`）を基盤に、Fail-Closed の `thr-NNN` / `tsk-NNN` プロジェクト分離、14 項目 `uiPrefs` の再起動跨ぎ SSR 永続化（`ui_prefs_persistence`）、AI トピック分割とワンクリック整理（`memory_tidy`）、`v1.x -> v2.0.0` プロセス間ロスレス原子移行と二重導入ガード（`lib/migration.mjs`、`lib/install-guard.mjs`）を実施します。
- **ワークベンチと API 契約（`API rev 52` / `63` 機能）**：`sidecars/threads/main.mjs` が `63` 個の `SERVER_CAPABILITIES` を公開し、タスク＆ラベル（`#39`、`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`）、タスク記録＆Diff 承認（`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`）、統合 Todo ワークベンチ（`task_todos_workbench`）、スレッド操作＆自動復帰（`#40`、`#86`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`thread_unarchive`）、UI 言語、メモリ整理、プロンプトマウント、スキル管理、更新機能、フォールバック（`ui_language_setting`、`model_fallback_settings`、`hot_reload_mcp`、`memory_tidy`、`update_dismiss_and_fallback`、`detached_bundle_update`、`controlled_sidecar_restart`、`prompt_mounts`、`prompt_mounts_model_filter`、`skills_panel`、`skills_manage`）、外部エンジン＆SSH（`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`、`remote_access_gateway`、`remote_access_tailscale_serve`、`remote_access_streaming_and_attachments`、`remote_access_client_diagnostics`）を網羅します。
- **マルチエンジン、3 モード OpenSSH＆外部セッション**：**Antigravity**（`update_steps` と自動復帰）、**Codex CLI**、**Claude Code** を統合実行し、**外部セッション**ハブ（`#73`、`external_sessions_hub` / `claude-external-sessions.mjs`）でローカル `~/.codex/sessions` と `~/.claude/projects` を安全に読み取り専用プレビュー・ソフトアーカイブします。Claude OpenSSH（`claude-ssh.mjs`）はディスクレス `stdin_review` パッキング（`claude-ssh-packer.mjs`、後続ターンでの `reviewContext` 再パックとホスト単位 per-host 直列化）、増分 `remote_mirror` スナップショット（`claude-ssh-mirror.mjs`、Layer A `mirrorExcludePatterns` + `.aptmirrorignore`、Layer B `secretScanExemptPaths`、`mirrorContentSecretScanMode` 切替、制御された書き戻し）、および `remote_workspace` パスマッピングを提供します。
- **ドリフト監視とホットリロード**：`lib/version-drift.mjs` が `65` 個のコアモジュールを監視し、プロセス間 MCP スナップショット比較、再起動待ちリロード通知、アプリ内 MCP ホットリロード（`hot_reload_mcp`）を実行します。

### 3.x および旧バージョンの歩み

- **v3.2.0-rc.2**（`dev` 先行版）：スキル管理モジュール Phase 1／2（`tsk-102`／`tsk-104`、`skills_panel`、`skills_manage`）を追加し、知識ベース配下の第 3 サブタブ「スキル」、複数ディレクトリ＆Windows Junction 安全スキャン、3 エンジン可視性ラベル、Worktree `.agents/.claude/.codex/skills` 同期、ディスパッチドロワー連携、外部フォルダ取込（プロジェクト安全コピー／グローバルコピーまたは Junction、自己ループ防止）、`.disabled` ディレクトリ単位の原子的ロスレス切替、シンボリックリンク／Junction のリンク解除のみ安全削除、`builtin`／`plugin` `403` 読取専用保護、`/` メニューキャッシュ連動、リモート `403` 遮断（`REMOTE_BLOCKED_ROUTES`）を実装；さらにサードパーティ製ローカル集約 MCP（`agy-fast` 等）互換の二重ガード（総控および読取専用記録更新スレッドの `PreToolUse` による書込／実行ツール遮断と、Worktree プロンプト／`rules/AGENTS.md` での絶対パス `cwd` 明示強制）、および `API rev 52`（`63` 機能／`65` 監視対象ファイル）を収録。
- **v3.2.0-rc.1**（`dev` 先行版）：外部プロンプトマウント、モデルパターン一致、モデル／ロール別の単一ターン有効ピーク Token 推定（`tsk-100`、`prompt_mounts`、`prompt_mounts_model_filter`）、2 層知識ベース索引とトピックのワンクリック AI 整理（`tsk-099`、`memory_tidy`、`DIRECTIVE_VERSION = 28`）、プロキシ対応と 403/429 フォールバック／非表示ポリシー／オフライン `.bundle.gz` 分離更新 Worker／制御付き Sidecar 再起動（`tsk-096`）、`manage_task_todos` MCP ツール（10 ツールへ拡張）と構造化 Delta マージ（`#97`）、コンパニオントラックの横断連動（`tsk-094`）、ガント左列幅ドラッグ調整と 14 種 `uiPrefs`（`tsk-095`）、Windows `atomic-fs` 強化、iOS APTRemote 狭幅レイアウト修正、および `API rev 50`（`61` 機能／`64` 監視対象ファイル）を収録。
- **v3.1.0**：内蔵オプションのリモートアクセス機能（`#95`：既定負荷ゼロの遅延読込 `lib/remote/*`、Tailscale Serve 安全自動ホスト、12 MB 添付、Fail-Closed 206 ストリーミング、非同期階層 gzip、`sinceStamp` による通信量 99.86% 削減、クライアント側匿名化診断ログ送信、ネイティブ iOS 26 Liquid Glass クライアント）、統合 Todo ワークベンチ（`#94`：リスト／ガント 2 ビューおよび外部 `.md` チェックリスト双方向ロスレス同期）、複数プロジェクト並列起動時の偽未バインド防止と 13 キー `uiPrefs` SSR 永続化（`#93`）、View D 競合行単位 Diff、モード別および全体モデルフォールバック（`#92`）、並列処理とメモリ性能の最適化（`#90`／`#91`）、`API rev 45`（`55` 機能／`55` 監視対象ファイル）、ならびに 10 言語 README と 20 枚のワークフロー SVG 刷新を収録。
- **v3.0.0**：ボード全体の見た目とカードスタイルを統一し、レスポンシブ C+D ワークベンチ（狭幅スイムレーン／広幅 2 カラム）およびタスク記録ページのレイアウト整列を実装。
- **v2.x & v1.x**：`v20` プロトコル、9 ツール `apt_coordinator`、SQLite WAL `apt.db`、2 層メモリ、Codex / Claude マルチエンジンと SSH 転送、および `v1.x -> v2.0.0` 無損失移行（旧状態ディレクトリは読み取り専用保持）を確立。

</details>

<details>
<summary><strong>開発チャンネル、プロジェクト構成＆テスト</strong></summary>

### 先行版チャンネル（`dev`）

クリーンな Git 環境では Sidecar の **設定 → バージョンと更新** から **`stable`** / **`dev`** を切り替えられるほか、CLI や Git でも導入可能です：

```bash
npx @agy-tools/apt --channel dev
# または既存インストールを dev ブランチへ切替
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### プロジェクト構成

```text
apt/
├── plugin.json                             # Antigravity 2.0 プラグインマニフェスト
├── mcp_config.json                         # Coordinator MCP サーバー登録設定
├── hooks.json                              # PreInvocation / PreToolUse / Stop フック
├── assets/
│   ├── logo.svg                            # ベクターロゴ
│   └── workflow-*.svg                      # 全 10 言語 20 枚のライト/ダーク対応ワークフロー SVG
├── rules/AGENTS.md                         # 常駐 Coordinator & Worktree 分離ルール
├── skills/coord/SKILL.md                   # /coord スキルガイド
├── mcp/server.mjs                          # Stdio MCP サーバー（apt_coordinator、10 ツール）
├── scripts/
│   ├── hook-handler.mjs                    # 完了抽出、重複排除、v20 同期
│   └── run-hook.{sh,cmd}                   # クロスプラットフォームフックラッパー
├── lib/
│   ├── db.mjs                              # ネイティブ node:sqlite WAL とトランザクションロック
│   ├── engines/
│   │   ├── index.mjs                       # 実行エンジンレジストリ＆機能フラグ
│   │   ├── antigravity-engine.mjs          # Antigravity LS スレッドアダプタ
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # ローカル ~/.claude/projects 読み取り専用ハブ
│   │   ├── claude-ssh.mjs                  # OpenSSH 引数生成、パス変換、手動プローブ
│   │   ├── claude-ssh-packer.mjs           # ディスクレス stdin_review パッカー
│   │   ├── claude-ssh-mirror.mjs           # 増分 remote_mirror スナップショット同期＆GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # 制御付き PT_PULL_V1 Diff 書き戻し
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # 2 段階モード別・全体フォールバックエンジン
│   ├── install-guard.mjs                   # 二重導入検出＆安全削除ガイド
│   ├── ls-client.mjs                       # ローカル ConversationService クライアント
│   ├── memory.mjs                          # 2 層軽量インデックス、トピックメモリ＆ロック
│   ├── migration.mjs                       # v1.x -> v2.0.0 プロセス間原子移行
│   ├── model-format.mjs                    # 2 段階モデルカタログ＆ inherit 解決
│   ├── remote/                             # 任意導入リモートゲートウェイ、Tailscale、206 配信と診断
│   ├── slash-commands.mjs                  # インライン / コマンド＆スキル検出
│   ├── sqlite-migration.mjs                # JSON から apt.db WAL へのロスレス移行
│   ├── store.mjs                           # プロジェクト別レジストリ、thr-NNN、決定＆設定保存
│   ├── tasks.mjs                           # タスク（tsk-NNN）、タスク記録＆Todo 同期
│   ├── transcript.mjs                      # トランスクリプト解析、LRU キャッシュ＆実行時間計測
│   ├── prompts.mjs                         # 外部プロンプトマウント、モデル一致、ピーク Token 推定
│   ├── release-bundle.mjs                  # オフライン .bundle.gz パッケージ生成と検証
│   ├── skills.mjs                          # 複数ディレクトリスキル検出、取込、.disabled 切替＆安全削除
│   ├── task-todos.mjs                      # 統一 Markdown Todo 行単位 CRUD と安定キー指定
│   ├── updater.mjs                         # デュアルチャンネル更新、ホットリロード＆アップデーター
│   ├── update-worker.mjs                   # 分離プロセス更新 Worker
│   ├── version-drift.mjs                   # 65 ファイル指紋＆プロセス間ドリフト監視
│   └── watchdog.mjs                        # プロジェクト単位の非ブロッキング監視パトロール
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 構成
│   ├── package.json
│   ├── main.mjs                            # ローカル API サーバー（rev 52、63 機能）
│   ├── index.html                          # APT ボード、タスク記録、Todo ワークベンチ＆設定 UI
│   ├── theme.css                           # --pt-* スコープデザインシステム（ライト＆ダーク）
│   ├── app.js                              # ライブポーリング、14 種 uiPrefs、3 エンジン状態管理
│   └── remote/                             # インラインスクリプト排除のペアリング、シェルとシム
├── ios/APTRemote/                          # ネイティブ SwiftUI iOS 26 Liquid Glass クライアント
└── tests/*.test.mjs                        # ゼロ依存 Node.js 自動テストスイート
```

### テスト実行

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

コミュニティ: [LINUX DO](https://linux.do) | ライセンス: [MIT License](./LICENSE)
