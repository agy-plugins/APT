<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    あなたの集中力を守り、<strong>Antigravity 2.0 Desktop</strong> 上での並行 AI 開発を穏やかで整然と保ちます。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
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

52秒の音声ナレーション付きデモで、Coordinator によるディスパッチ、Worktree 分離並列実行、保留中の決定の処理フローをご紹介します。

https://github.com/user-attachments/assets/9b7a960d-8965-416e-9efa-b4894208fde5

## 3.x の 7 大コア機能

| コア機能 | 得られる体験 |
| --- | --- |
| 🧭 **Coordinator スレッド＆タスク分割管理** | **中核機能**：メイン画面に常駐する Coordinator が設計と分割を担い、独立 Git Worktree 編集、読み取り専用調査、独立レビューの 3 トラックへ非同期ディスパッチし、推進から安全なマージまで一貫管理します。 |
| 🧠 **ナレッジベースによる規約の自動抽出** | 2 層共有プロジェクトメモリ（常駐の軽量インデックス + オンデマンドトピック）がスレッド横断でプロジェクト規約を自動蓄積・分割・同期し、認識ズレや同じミスの再発を防ぎます。 |
| 📥 **意思決定（Decisions）** | 判断が必要なブロッカーやマージ・アーカイブ確認を一箇所に集約し、クイックボタンや自由指示、インラインプレビューで即応でき、切り替え負荷を大きく削減します。 |
| 📁 **タスクドシエ管理** | View D 単一タスク統合ドシエが進行タイムラインと関連ドキュメントを自動蓄積し、バックグラウンド AI 増分整理と行単位 Diff レビューにより長期タスクの文脈を失いません。 |
| ✅ **Todo ワークベンチ** | 上部タブの統合 Todo がリストとガントの 2 ビュー（フェーズ進行と実測タイムライン）を提供し、タスクドシエと外部 `.md` チェックリストを双方向同期します。 |
| ✨ **心地よく使いやすい UI** | 柔らかな細線デザイン、3 段階幅と狭幅サイドバー適応、コンパニオン進捗表示、選択引用と画像添付、アーカイブ検索＆双方向ソート、多言語・13 種の表示設定永続化に対応します。 |
| 🤖 **3 エンジンモデル対応** | Antigravity、Codex CLI、Claude Code（ローカル、SSH リモートミラー、ディスクレスレビュー）を統合オーケストレーションし、モード別既定ルーティングと 2 段階自動フォールバックを備えます。 |

## コアワークフロー

<p align="center">
  <img src="./assets/workflow-ja-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) コアワークフロー" />
  <img src="./assets/workflow-ja-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) コアワークフロー" />
</p>
<p align="center"><sub>あなたが意思決定を行い、Coordinator が Worktree・読み取り専用・レビューの各トラックへディスパッチし、結果がボードへ戻ってワンクリックで処理できます。</sub></p>

## クイックスタート

> 外部依存ゼロ。ネイティブ `node:sqlite` WAL（`apt.db`）向けに Node.js >= 22.13.0 が必要で、フックは `agy-node` 自動フォールバックを内蔵し `npm install` は不要です。

**方法 1：ワンクリック `npx` インストール（推奨）** — `~/.gemini/config/plugins/apt` へ完全な `.git` 履歴をクローンし、内蔵デュアルチャンネルホットアップデーターをそのまま維持します（実行時 `node_modules` ゼロ）。

```bash
npx @agy-tools/apt                 # 安定版をインストール（main ブランチ）
npx @agy-tools/apt --channel dev   # 先行版をインストール（dev ブランチ）
npx @agy-tools/apt doctor          # 環境診断（git / Node / 二重導入ガード）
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
| **Customizations → Plugins** で **APT** を有効にします。 | メインチャットで `/coord` を入力し常駐 Coordinator に固定します。 | 右上サイドバーの **`+`** で進捗、ドシエ、Todo を確認します。 |

<details>
<summary><strong>技術リファレンス＆プロトコル契約（開発者向け）</strong></summary>

### MCP Coordinator ツール（`apt_coordinator`、9 ツール）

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
| `manage_tasks` | プロジェクト分離された Coordinator タスク（`tsk-NNN`）の作成、更新、スレッド紐付け、完了、アーカイブ、ドシエおよび関連ドキュメントを管理します。 |

### コアプロトコル、機能マトリクス＆セキュリティ境界

- **プロトコルと永続化**：`v20` ライフサイクルフック（`PreInvocation` / `PreToolUse` / `Stop`）およびネイティブ `node:sqlite` WAL（`apt.db`）を基盤に、Fail-Closed の `thr-NNN` / `tsk-NNN` プロジェクト分離、13 項目 `uiPrefs` の再起動跨ぎ SSR 永続化（`ui_prefs_persistence`）、AI トピック分割、`v1.x -> v2.0.0` プロセス間ロスレス原子移行と二重導入ガード（`lib/migration.mjs`、`lib/install-guard.mjs`）を実施します。
- **ワークベンチと API 契約（`API rev 41` / `51` 機能）**：`sidecars/threads/main.mjs` が `51` 個の `SERVER_CAPABILITIES` を公開し、タスク＆ラベル（`#39`、`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`）、タスクドシエ＆Diff 承認（`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`）、統合 Todo ワークベンチ（`task_todos_workbench`）、スレッド操作＆自動復帰（`#40`、`#86`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`thread_unarchive`）、UI 言語＆フォールバック（`ui_language_setting`、`model_fallback_settings`、`hot_reload_mcp`）、外部エンジン＆SSH（`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`）を網羅します。
- **マルチエンジン、3 モード OpenSSH＆外部セッション**：**Antigravity**（`update_steps` と自動復帰）、**Codex CLI**、**Claude Code** を統合実行し、**外部セッション**ハブ（`#73`、`external_sessions_hub` / `claude-external-sessions.mjs`）でローカル `~/.codex/sessions` と `~/.claude/projects` を安全に読み取り専用プレビュー・ソフトアーカイブします。Claude OpenSSH（`claude-ssh.mjs`）はディスクレス `stdin_review` パッキング（`claude-ssh-packer.mjs`、後続ターンでの `reviewContext` 再パックとホスト単位 per-host 直列化）、増分 `remote_mirror` スナップショット（`claude-ssh-mirror.mjs`、Layer A `mirrorExcludePatterns` + `.aptmirrorignore`、Layer B `secretScanExemptPaths`、`mirrorContentSecretScanMode` 切替、制御された書き戻し）、および `remote_workspace` パスマッピングを提供します。
- **ドリフト監視とホットリロード**：`lib/version-drift.mjs` が `41` 個のコアモジュールを監視し、プロセス間 MCP スナップショット比較、再起動待ちリロード通知、アプリ内 MCP ホットリロード（`hot_reload_mcp`）を実行します。

### 3.x および旧バージョンの歩み

- **v3.1.x**：統合 Todo ワークベンチ（リスト／ガント 2 ビューと外部 `.md` 同期）、13 キー `uiPrefs` SSR 永続化、モード別・全体モデルフォールバック、6 プロジェクト並列時の初回ゼロ縮退、View D 競合行単位 Diff を追加。
- **v3.0.0**：全面 Style 1 細線デザイン統一、レスポンシブ C+D マスター・ディテール作業台（狭幅スイムレーン／広幅 2 カラム）、View D `0.00px` 整列を達成。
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
├── mcp/server.mjs                          # Stdio MCP サーバー（apt_coordinator、9 ツール）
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
│   ├── slash-commands.mjs                  # インライン / コマンド＆スキル検出
│   ├── sqlite-migration.mjs                # JSON から apt.db WAL へのロスレス移行
│   ├── store.mjs                           # プロジェクト別レジストリ、thr-NNN、決定＆設定保存
│   ├── tasks.mjs                           # タスク（tsk-NNN）、ドシエ＆Todo 同期
│   ├── transcript.mjs                      # トランスクリプト解析、LRU キャッシュ＆実行時間計測
│   ├── updater.mjs                         # デュアルチャンネル更新、ホットリロード＆アップデーター
│   ├── version-drift.mjs                   # 41 ファイル指紋＆プロセス間ドリフト監視
│   └── watchdog.mjs                        # プロジェクト単位の非ブロッキング監視パトロール
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 構成
│   ├── package.json
│   ├── main.mjs                            # ローカル API サーバー（rev 41、51 機能）
│   ├── index.html                          # APT ボード、ドシエ、Todo ワークベンチ＆設定 UI
│   ├── theme.css                           # --pt-* 細線デザインシステム（ライト＆ダーク）
│   └── app.js                              # ライブポーリング、13 種 uiPrefs、3 エンジン状態管理
└── tests/*.test.mjs                        # ゼロ依存 Node.js 自動テストスイート
```

### テスト実行

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

コミュニティ: [LINUX DO](https://linux.do) | ライセンス: [MIT License](./LICENSE)
