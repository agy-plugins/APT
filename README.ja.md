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

## 主な特長

| 機能 | 得られる体験 |
| --- | --- |
| 🧭 **落ち着いた Coordinator** | メインウィンドウをスコープ設計と意思決定に集中させ、マージ済み Worktree の一括アーカイブに加え **`#93`** 6 プロジェクト並列時の初回ゼロ縮退（`booting` 状態・フォーカス競合防止）を実現します。 |
| 📋 **Coordinator タスク一覧 (`#39`)** | **`v3.0.0`** C+D 作業台（左レール最大 `380px`、2 行省略、カプセル進捗、`26px` 折畳み）、**`v3.1.0-rc.2`** View D 競合バナー行単位 Diff、**`v3.1.0-rc.3`** View D 次の一手フォーカスカード＆View B/アーカイブ `降順/昇順` ソート、`tsk-NNN` 遅延読込と二重アーカイブ。 |
| 🌿 **3 トラック並列実行** | Worktree でのコード編集、ゼロコピーの読み取り専用リサーチ、モデル横断レビューをリアルタイムの実行時間や専用デフォルト設定と並行実行できます。 |
| 🤖 **Antigravity + Codex + Claude Code** | Antigravity、**Codex CLI**、**Claude Code**（`#71`）でモード別デフォルト、**`v3.1.0-rc.2`** モード別＆グローバル最終フォールバック（`#92`）、外部セッション検出とソフトアーカイブ（`#32`、`#36`）を利用可能。 |
| 📥 **保留中の決定（Pending Decisions）** | 完了スレッドが自動報告し、クイックボタン、自由指示、行内 `thr-NNN` ワンクリックプレビュー遷移（戻りスタック付）とローカル高速読取（`#38`）で即応します。 |
| 👀 **Style 1 UI & プレビュー (`#40`)** | Style 1 細線（6 スキン/19 アニメーション）、View D `0.00px` 整列、**`v3.1.0-rc.2`** 3 段階幅（`960px`/`1440px`/`Fill`）＆ SSR `uiPrefs`、**`v3.1.0-rc.3`** **`#94`** **Todo** ワークベンチ（精修 A 一覧 / 精修 D ガント、外部 `.md` マウント、`rev 41` / `13` 種 `uiPrefs`）、進捗バー直通ドシエ、`update_steps`、`/skills`。 |
| 🧠 **階層型プロジェクトメモリ** | 厳密な `thr-NNN` 分離、軽量インデックス、オンデマンドトピック、AI 分割に加え、**`#90`/`#91`/`#93`** `/api/state` 読込ストーム解消、`ListConversations` 単飛とバックオフ、`O(1)`/`O(K)`・`O(T + M)` キャッシュを実装。 |
| 🔄 **移行・ガード & バイリンガル更新** | v1.x ロスレス移行、二重導入ガード、タイムアウト復旧（`#38`）、プロセス間 MCP ドリフト検出と再起動耐性リロード通知（`#41`）、1:1 英中対訳 Release Notes を備えます。 |

## コアワークフロー

<p align="center">
  <img src="./assets/workflow-ja-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) コアワークフロー" />
  <img src="./assets/workflow-ja-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) コアワークフロー" />
</p>
<p align="center"><sub>あなたが意思決定を行い、Coordinator が Worktree・読み取り専用・レビューの各トラックへディスパッチし、結果がボードへ戻ってワンクリックで処理できます。</sub></p>

## クイックスタート

> 外部依存ゼロ。APT プラグイン実行にはネイティブ `node:sqlite` WAL（`apt.db`）向けに Node.js >= 22.13.0 が必要です。フックスクリプト（`run-hook.{sh,cmd}`）は `agy-node` 自動フォールバックを備え、`npm install` は不要です。

**方法 1: ワンクリック `npx` インストール（推奨）** — `~/.gemini/config/plugins/apt` へ完全な `.git` 履歴付きでクローンし、内蔵デュアルチャンネルホットアップデーターをそのまま維持しつつ、実行時 `node_modules` を一切導入しません。

```bash
npx @agy-tools/apt                 # 安定版をインストール（既定 main ブランチ）
npx @agy-tools/apt --channel dev   # 先行版をインストール（dev ブランチ）
npx @agy-tools/apt doctor          # 環境診断（git、Node >= 22.13.0 / agy-node、二重導入ガード）
npx @agy-tools/apt status          # 読み取り専用ステータス（バージョン、ブランチ、updateChannel）
```

<details>
<summary><strong>方法 2: 手動 <code>git clone</code></strong></summary>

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
| **Customizations → Plugins** で **APT** を有効にします。 | メインチャットで `/coord` を入力し、常駐 Coordinator として固定します。 | 右上サイドバーの **`+`** をクリックしてライブ状況、プレビュー、決定事項を確認します。 |

<details>
<summary><strong>v1.x から v2.0.0 へのアップグレード & 移行ガイド</strong></summary>

1. **設定不要のステート移行**: APT `v2.0.0` の初回起動時、`lib/migration.mjs` がプロセス間アトミックロック（`.apt-state-migration.lock`）を取得し、`~/.gemini/antigravity/project-threads/` から `~/.gemini/antigravity/apt/` へ永続状態を読み取り専用でコピーします（`registry.json` 内の `codex-runs/` や `memories/` パスを書き換え、ファイル数・サイズ・JSON 整合性を検証し、旧ディレクトリは読み取り専用バックアップとしてそのまま保持します）。
2. **インプレース更新 vs クリーンディレクトリ更新**:
   - 既存の `~/.gemini/config/plugins/project-threads` 内で `git pull` を実行するインプレース更新は、誤った競合警告を出さずにそのまま動作します（`legacy_dir_inplace`）。
   - `~/.gemini/config/plugins/project-threads` が残った状態で `~/.gemini/config/plugins/apt` へ新規クローンした場合、二重インストールガードがヘッダー、設定カード、MCP 通知で警告し、コピー可能な手動削除コマンドを提示します（APT がプラグインディレクトリを自動削除することはありません）。
3. **既存 Coordinator の移行案内**: v1.x でバインド済みの既存 Coordinator は、`apt_coordinator` への変更を伝える 1 回限りの `[APT v2.0 Migration Notice]` を受け取ります。また Threads パネルには、Coordinator を切り替える（リバインドモーダル内からワンクリックで新規 Coordinator を作成して切り替えることも可能）か、恒久的に非表示にできる移行バナーが表示されます。

</details>

<details>
<summary><strong>MCP ツールと技術詳細</strong></summary>

### MCP ツール（`apt_coordinator`、9 ツール）

| ツール | 目的 |
| --- | --- |
| `init_project_coordinator` | 現在のセッションを `[Coordinator]` としてバインドし、ライフサイクルフックを登録して、デフォルトのマージ/アーカイブ規約を備えた軽量インデックス `.agents/rules/project-memory.md` を初期化します。 |
| `dispatch_thread` | Antigravity `ConversationService`、外部 `codex` CLI、または `claude` CLI（`engine`、`reasoningEffort`、`sandboxMode`、`permissionMode`）経由で隔離されたバックグラウンドスレッド（`worktree` / `readonly` / `review`）を起動し、必要に応じて Git Worktree を作成して一致するトピック推薦を注入します。 |
| `list_threads` | 現在のプロジェクトスコープに限定してアクティブまたはアーカイブ済みのスレッドを同期・一覧表示し、プロジェクト内 `thr-NNN` ID、`runState`、ステップ進捗、Git 状態、最新サマリーを返します。 |
| `get_thread_detail` | プロジェクトローカルの `thr-NNN`（従来の `#N` もサポート）または会話 UUID を指定して、単一スレッドの完全なメタデータ、Git 状態、サマリーを更新・照会します。 |
| `send_thread_message` | `[Coordinator]` を離れることなく、既存のワーカースレッドへバックグラウンドで追加指示を送信します。 |
| `archive_thread` | スレッドをアーカイブし、クリーンかつマージ済み（`cherry-pick` 相当のコミットを含む）の Git Worktree とブランチを安全に削除します。 |
| `update_project_memory` | 2 層共有メモリの読み取り・一覧・追記・置換・削除を行います。軽量インデックス（`.agents/rules/project-memory.md`、`<= 60` 行）とオンデマンドトピックファイル（`.agents/memory/<topic>.md`）を管理し、アクティブな Worktree へ自動同期します。 |
| `manage_decisions` | 1〜3 個のクイックボタンおよび自由記述のカスタム指示返信（`custom_reply`）に対応した、ピン留めされた **Pending Decisions** の登録（`add`）・一覧（`list`）・解決（`resolve`）・非表示（`dismiss`）を行います。 |
| `manage_tasks` | プロジェクト単位で分離された Coordinator タスク（`tsk-NNN`）を作成（`create`）・更新（`update`）・一覧（`list`）・スレッド紐付け/解除（`link_thread` / `unlink_thread`）・完了（`complete`）・アーカイブ（`archive`）し、タスクドシエと関連ドキュメント（`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`）も管理します。 |

### アーキテクチャとワークフロー機構

- **プロトコル `v20`、アトミック移行 & 二重導入ガード（`#33`）**: `PreInvocation` / `PreToolUse` / `Stop` フックで保護されます。`lib/migration.mjs` は `project-threads` 状態から `apt` へのプロセス間アトミック・ロスレス移行をステージング検証、破損時ロールバック、`loadRegistry()` / `codex-events.mjs` での実行時自己修復とともに実行します。`lib/install-guard.mjs` は `~/.gemini/config/plugins/` を走査してクリーンな単一導入、無害な `legacy_dir_inplace`、競合する `dual_install` を自動削除なしで判別し、既存 Coordinator には 1 回限りの `apt_coordinator` 通知と非表示化可能なボード移行カード（`POST /api/migration_notice_dismiss`）を提供します。
- **Coordinator タスク一覧 & グループ表示（`#39`）**: プロジェクト単位で分離された `tsk-NNN` タスク管理（`lib/tasks.mjs` および第 9 MCP ツール `manage_tasks`）により、`create` / `update` / `list` / `link_thread` / `unlink_thread` / `complete` / `archive` とネイティブ `node:sqlite` WAL（`lib/db.mjs`）による単一トランザクション整合性を提供します。Sidecar `API rev 41`（`coordinator_tasks`、`coordinator_task_labels`、`coordinator_task_archive_threads`、`coordinator_task_dossier`、`task_dossier_background_refresh`、`task_dossier_todo_edit`、`task_dossier_todo_advance`、`task_dossier_todo_reorder`、`task_dossier_review_approval`、`thread_context_detail`、`thread_message_quotes`、`thread_attachments`、`thread_worktree_merge_request`、`claude_engine`、`claude_ssh_transport`、`claude_ssh_remote_mirror`、`claude_ssh_mirror_filters`、`claude_ssh_mirror_content_scan_toggle`、`claude_ssh_remote_mirror_write`、`external_sessions_hub`、`ui_language_setting`、`hot_reload_mcp`、`thread_unarchive`、`model_fallback_settings`、`ui_prefs_persistence`、`task_todos_workbench` を含む 51 機能フラグ）はグループ/フラット切替、ディスパッチドロワーでの `taskId` 紐付け、タスクモーダル（多ラベル Chip エディタ付、`#76`）、状態横断の親タスクラベルプールと GitHub Issues 風検索可能ラベルドロップダウン（`label:`/`-label:`/`is:`/`task:` 修飾子と `+N` 省略表示対応）による統合アーカイブ検索および 15/20 件単位の遅延読込、アーカイブ済み関連スレッドのオンデマンド読込に加え、**`Archive Task Only`** / **`Archive Task & Threads (N)`** の 2 ボタンによるタスクアーカイブモーダルを備え、Fail-Closed のリアルタイム `GetConversation` `runState` 事前検証（同時実行上限 6、`archive_thread` `forceWorktree: false`）を通じてクリーンかつマージ済みの Worktree のみを安全に削除し、未マージ・変更あり・実行中の Worktree を保護します。 さらに **Task Dossier ドロワー（`#49`）**（SQLite `v2` + `.agents/tasks/<localId>.md`）により、概要・スレッドタイムライン・関連ドキュメントの 3 タブ表示、チェック可能なロードマップ ToDo、安全なリポジトリ内 Markdown インラインプレビューを提供します。 さらにバックグラウンドの読み取り専用 side セッションによる非同期ドシエ更新（`#52`）は、楽観的競合保護と自動サイレントアーカイブを備え、メインの Coordinator を一切ブロックしません。 View D 対話型 ToDo 編集および単一/複数選択 `[BOARD_TODO_ADVANCE]` 推進（`#57`）により、楽観的 SHA/行ハッシュ競合復旧付きでロードマップ項目をトグル・追加・編集・削除し、未完了 ToDo を Coordinator へ直接送信できます。さらに二層タスクドシエ自動更新（`#58`）により、マイルストーン時のゼロトークン冪等タイムライン記録と、単一トランザクション並列ロック・クールダウン調整・設定画面付きバックグラウンド AI 自動整理を統合しています。また任意の `requireReview` 設定（`#70`、グローバル既定オフ・プロジェクト別 3 状態上書き）により、バックグラウンド/手動更新および Coordinator 全体更新（`update_dossier`）の AI ドシエ候補を一時保存し、View D で行単位 Diff を確認してインライン旧ベース確認付きで上書きまたは破棄でき、決定的タイムライン記録はそのまま自動追記され、競合バナー・Diff には `conflictSource` の変更元バッジ（`#79`）を明示します。 View B スレッド詳細（`#54`）はコンテキストウィンドウ円グラフと 9 分類内訳 / `tok/s`、選択テキスト引用（`Ctrl+L` / ネイティブ `item.textBlock`）、デュアルエンジン添付（`+` メニューでの明示的なクリップボード画像貼付とファイル選択タイミング強化、画面全体の貼付/D&D と Web/Office/BMP 誤取得フィルタ、Worktree ファイル、および View B 機能フラグ自己修復）、Worktree マージ依頼ボタン、ファイルパス/行番号ジャンプ、およびアーカイブタブの統合外部セッション（Codex & Claude Code）サブ切替（`#73`）と折りたたみ可能な上タスク/下スレッド配置を追加しています。さらに `v2.4.0` では、6 種の SVG スキンとカード全体のムード連動を備えた `#goal-companion` コンパニオン、入力欄内の青いアトミック引用チップ、決定バッジからの多階層自動展開ジャンプ、統一された 21 箇所の折りたたみ微細アニメーションとモーション設定（`normal` / `soft` / `off`）、Codex 非致命 `item.error` 分離（`#55`）および Coordinator 圧縮再注入と誤編集防止ガード（`#56`）を追加し、`v2.6.0` では `#goal-companion` に折りたたみ可能なミニマルチトラック一覧を備えたマルチタスク並列フォーカスを追加して、全体の警告シグナルと未紐付けの保留中決定を保ったまま任意のアクティブタスクまたは未分類スレッドトラックをピン留めできるようにしています。
- **`v3.0.0` 全面 Style 1 細線ビジュアル統一・レスポンシブ C+D ワークベンチ & View D 整列 (`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: カード、入れ子ブロック、フラットなホバー行、枠なし等幅 ID、マイクロピル、セグメント切替トラック、フォーム要素を Style 1 の柔らかな細線言語へ 1:1 統一（ライト/ダークおよび `statusTint` オン/オフの 4 状態で対称）しつつ、`#goal-companion` の 6 種 SVG スキン・ミニマルチトラック一覧・厳密な `19` 箇所の `infinite` アニメーション（`transition: all` は `0` 箇所）を 100% 保持します。ワーカースレッド領域は `ResizeObserver`（`>= 640px`）と CSS `@container pt-threads` による単一ソースのレスポンシブ C+D レイアウトへ刷新され、`640px` 未満では空でないステータス別レーン、`640px` 以上では全幅統合型のマスター詳細 2 ペイン（左レールに Scheme 1 の `18px` インバーテキストカプセル進捗 `.pt-ctask-master-prog` と 9〜10 項目固定高 `min(640px, calc(100vh - 96px))`、右ペインに `アクティブ | アーカイブ済み` 2 タブとタブ行右端のオンデマンド `26px` ゴースト折畳みアイコン `dec-239` を配置し、広幅時の冗長な一括折畳みボタンを非表示）へシームレスに切り替わります。Task Dossier View D は共有 `scrollbar-gutter: stable` によりスクロールバー有無を跨ぐ `0.00px` 幅整列、中立的セグメントスライダー（`.pt-dossier-tabs`）、落ち着いた低ノイズ ToDo 操作（四角完了枠と点線円形一括送信枠、静穏ハンドル、ホバー/タッチ表示アクション）を実現し、ライブ概要・メモリ/Worktree・アーカイブ/外部セッション・ラベルフィルタポップオーバー全体にトップ端フェード `1px` 細線セパレーターを統一しました。
- **`v3.1.0-rc.2` 6 プロジェクト並列時の初回ゼロ縮退（`#93`）、全フロント 9 種 `uiPrefs` SSR 永続化（`API rev 40` / `50` 機能フラグ）、View D 競合バナー行単位 Diff & `v3.1.0` 主線（`#92` / `#90` / `#91`）**: `/_sidecar/get-conversation-metadata` の非同期キャッシュ上書きでイベントループ閉塞を解消し、`ListConversations` のプロジェクト横断シングルーフライト統合・`AbortSignal` 切断・指数バックオフおよびアクティブスレッド 0 件時の高速パスで誤縮退を防止するとともに、フロントエンドに初回 `booting` 状態と `focus` 先走り防止ガードを導入し偽「未バインド」フラッシュを根治しました（`#93`）。コンパニオンスキン・3 段階レイアウト幅・モーション・状態着色・グループ切替・3 箇所の折りたたみ・設定タブの全 9 種 UI 設定を高速パスで `settings.json.uiPrefs` へ原子永続化し、SSR 初回描画ハイドレーション（`pt-client-boot` + `<html data-*>`）と既存ユーザー向け `localStorage` 一度限り自動移行により再読込・ポート変更時もリセットされません。さらに `#70` 一時保存・行単位 Diff エンジン（旧競合記録の読み取り専用フォールバック含む）を再利用して View D ドシエ競合バナーにワンクリック展開 Diff 比較を追加し、`v3.1.0` 主線（`lib/fallback.mjs` 41 ファイル監視・モード別＆グローバル最終モデルフォールバック `#92`・7 重初回高速失敗ガード・単一 Worktree 再利用＆ロールバック・双方向排他制御・単調厳格権限・`claude_ssh_secret_detected` Fail-Closed 遮断・`.o2-fb-pill` / View B バナー、固定 `960px` / 広幅弾性 `1440px` / 全幅 `Fill` 切替と最大 `380px` 左レール・2 行省略、`#goal-companion` View D 直通＆行内 `thr-NNN` プレビュー遷移、および `#90`/`#91` 性能・競合対策）と統合しています。
- **`v3.1.0-rc.3` 集約「Todo」ワークベンチ（`#94` / `API rev 41` / `51` 機能フラグ `task_todos_workbench`）、View D 強化、対称ソート & 13 キー `uiPrefs` 永続化**: 上部バーに第 4 のメインタブ **「Todo」** 集約ワークベンチ（**`精修 A 実行一覧 | 精修 D フェーズ/実測時間軸デュアルモードガント`**）を追加し、`GET /api/task_todos`、POST 専用の `POST /api/task_todos_action`、タスク横断一括 `[BOARD_TODO_ADVANCE]` 推進、および `liveTaskRoadmapCache` + `scopeTodoSummaryCache` によるゼロ I/O 縮退時の `tasksDigest`・`#cnt-todos` 整合を実現しています。ホワイトリスト登録されたワークスペース `.md` および `<appDataDir>/brain/<uuid>/*.md` 複数セクション外部チェックリストに対応し（コードフェンスを除外しつつ行内リンク/`thr-NNN`/優先度ピル・`Day 1..4` サブ説明の解析とバイト無損失双方向書き戻しを実現）、View D 単一タスクドシエを純粋な Style 1 枠なし「次のフォーカス」カード（`.pt-dossier-next-card`、アクティブ `thr-NNN`/保留中 `dec-NNN` ピルおよび統一優先度表示）へ刷新しました。さらに View B タスク詳細と「アーカイブ」メインパネルに既定降順の **`降順 | 昇順`** 対称ソートトグル（狭幅用 `.pt-arch-sort-mini` および欠損/不正タイムスタンプ末尾固定を含む）を追加し、全項目を **13 キー `settings.json.uiPrefs`** へ SSR 永続化（`todoViewMode`、`todoGanttMode`、`detailArchivedSortOrder`、`archivedSortOrder`）しつつ、`theme.css` の厳密な `19` 箇所 `infinite` / `0` 箇所 `transition: all` と全 10 言語 README の `U+00B7`・Unicode 三角/菱形ゼロを維持しています。
- **モード別アーカイブ、一括クリーンアップ & 決定事項**: 読み取り専用スレッドと Review スレッドは報告後に自律アーカイブできます。Worktree スレッドはユーザー検収まで維持され、`../.worktrees/<repo>/<thread-slug>` 配下のクリーンな Worktree を削除する前に通常マージと `cherry-pick` コミットの双方を認識します。Coordinator レベルの **`Archive Ready`** ヘッダーボタンはサーバー側でクリーンかつマージ済みの Worktree を再検証し、`#pt-modal` 経由で構造化された `[BOARD_ACTION]` 一括アーカイブ要求を送信します。また、Archived タブにはライブ件数付きの **`All / Pending Worktree`** フィルターピルが追加されました（Worktree を持たないアーカイブ済みスレッドに対する LS/Git サブプロセス負荷はゼロ）。明示的な決定カードは `send_coordinator`、`archive_thread`、`dismiss`、インライン `custom_reply`（冪等クレーム、監査用 `dismissReason` / `dismissSource`、解決後の `merge_ready` 抑止付き）に対応し、Worktree の自動ヒントとの重複を排除します。 アーカイブ済みの Antigravity ワーカーが復元・再実行された場合（`#86`）、`PreInvocation` / `Stop` Hook と 12 秒スロットル `ListConversations`・増分 `transcript.jsonl` 照合（ステップ増加や実行状態による誤復活防止、退役 Coordinator 自動移行、削除済み Worktree 安全保護付き）により自動でアクティブ状態へ復帰し、`[THREAD_COMPLETION_SYNC]` 通知と親タスク資料の更新を再送します。またアーカイブ一覧・タスクカード・詳細ヘッダーに POST 専用の **「復元」**（`POST /api/thread_unarchive`）を備えています。
- **2 層共有プロジェクトメモリ & AI 分割**: `.agents/rules/project-memory.md` を簡潔な軽量インデックス（`<= 60` 行 / `~4KB`）に保ち、モジュール詳細はディスパッチ時にキーワード一致するオンデマンド `.agents/memory/<topic>.md` ファイルへ分離します。従来のフラットメモリのワンクリック・ロスレス移行（検証済み `legacy` アーカイブとアトミックロールバック、ローカル状態のみをリセットする旨を明示したモーダル付き）、`legacy` トピックカード上の **`Split with AI`** アクション（`[LEGACY_TOPIC_SPLIT_REQUEST]` により意味単位のトピックへ分解し `legacy` を整理）、管理されたマージ/アーカイブ規約、リポジトリ単位ファイルロックをサポートします。
- **Fail-Closed 分離、ウォッチドッグ & `update_steps` 解禁（`#40`）**: リアルタイムの `GetConversation` メタデータと Git リポジトリルートにより、スレッド・バインディング・決定事項・メモリを厳密にスコープ分離します（`get_thread_detail`、`send_thread_message`、`archive_thread` は `scope: "*"` を渡さない限りプロジェクトスコープを要求し、プロジェクト内 `thr-NNN` および従来の `#N` 検索は対象プロジェクトに厳密限定）。プロジェクト単位の非ブロッキング背景ウォッチドッグ（`lib/watchdog.mjs`）が停滞実行、長時間バックグラウンド `run_command` タスク、状態不整合をスヌーズ・クールダウン・アトミッククレーム重複排除付きで監視します。`dispatch_thread` および継続ターンでは `SendUserCascadeMessage` に `customAgentSpec`（`AGENT_SURFACE_CLI`）と具体的な `plannerConfig` ガードを付与し（LS 拒否時は fail-open リトライ）、Coordinator を汚染せずワーカー専用に `update_steps` ライブ進捗チェックリストを解禁します。
- **3 モード別モデル、スラッシュスキル、実行時間テレメトリ & UI 高速化（`#36`）**: 2 階層モデルファミリー + 思考レベルセレクターによりスレッド途中でのモデル切替時に **"Next message uses ..."** 下書きピルとワンクリック戻しを表示し、統一された **`Extra High`** 正規化、3 つの独立モードデフォルト（Worktree / Read-Only / Review）、ファーストクラスの **`inherit`（Coordinator に追従）** 解決、インライン `/` スラッシュコマンド・Skill 補完（`lib/slash-commands.mjs`、`#pt-slash-menu` のキー制御インプレース選択によるちらつきゼロ更新、`.is-kb-nav` によるポインター奪取抑止、`[pt-skill-trigger]` 注入、ホストコマンド用のメインウィンドウ引き継ぎバナー）、追加 RPC ゼロのトークン/コンパクション表示、さらにマルチターン累積・実行中ライブ加算・アーカイブ時凍結の実行時間テレメトリを提供します。Swarm スタイルのボードは `--pt-*` スコープトークン、構造化ステータスチップとカードメタデータ、`ReadProject` による実プロジェクト名、安定した `.chat-stream` / `.trace-box` レイアウト、`beginBoardScrollPreserve` によるポーリング跨ぎのスクロール保持とキー付きインプレース DOM リコンシリエーション（`#o2-overview-top` / `#o2-threads-list`）、作業スレッド領域の折りたたみ（`#o2-overview-top` をライブ維持しつつ `localStorage` 保存）、15/20 件単位のアーカイブ段階遅延読込と `data-rel-ts` 原地相対時刻更新、ライブ停止/キャンセル対応の 1:1 インライン **`Preview`** ドロワー、**`Open ↗`** ポップアウト、設定画面での `自動 / 简体中文 / 繁體中文 / English` プラグイン UI 言語切替（ゼロ FOUC ハイドレーション・再読込不要の競合防止ライブ切替、ワーカースレッドの会話言語はチャット言語のまま維持、`#78`）、および全 10 言語・計 20 枚のライト/ダーク対応ワークフロー SVG を備えています。
- **独立 CLI エンジン（Codex CLI & Claude Code `#71`）、トライモード SSH Transport（`#72`、`#75`）、統合設定 & 外部セッション管理ハブ（`#27`、`#30`-`#32`、`#34`、`#36`、`#73`）**: Antigravity LS 外の隔離 Git Worktree（または読み取り専用/レビュー範囲）でローカル `codex exec` / `codex exec resume` および **Claude Code CLI**（`claude -p --output-format stream-json --verbose` / `--resume`、`lib/engines/`）を直接実行します。Codex 経路は Windows の npm `codex.js` shim を静的展開してネイティブ `codex.exe`（`native-from-shim`）を直接起動し GUI ホストより真の CUI `node.exe` を優先します（60 秒整合プローブキャッシュ付き）。`lib/engines/codex-external-sessions.mjs`（`#32`）および `lib/engines/claude-external-sessions.mjs`（`#73`）が統合 **外部セッション** ハブ（`All | Codex | Claude` 切替、SSH 転送設定時は暗黙の SSH 接続なしのローカル限定スキャン）を支え、対象プロジェクトと Worktree に厳密スコープした上で未管理の外部 `~/.codex/sessions` およびローカル `~/.claude/projects` を安全に検出して読み取り専用プレビューとコピー可能な `codex resume` / `claude --resume` ヒントを提供し、`lib/engines/codex-external-archives.mjs`（`#36`、`#73`）はエンジン別に分離されたプロジェクト単位の可逆ローカルソフトアーカイブを SQLite `apt.db`（`external_codex_archives` テーブル、`~/.codex/` および `~/.claude/` 非改変）に永続化し、認可後 `stamp` 短絡とフィルタ準拠の一括アーカイブ/復元に対応します。Claude Code 経路はプローブ（`/api/claude_probe`、ログイン状態・Windows Git Bash 検証・`~/.claude/settings.json` モデル）、Worktree 権限モード（`bypassPermissions` / `acceptEdits` / `auto`、非 Worktree や `stdin_review` / `remote_mirror` 等の選択不可ロック時は設定画面・ディスパッチドロワーで自動非表示化し復帰時に無損失復元）、思考努力度（`xhigh` / `max` 含む）、サブエージェント/画像添付・キャッシュ書込/USD コストテレメトリ、`claude --resume` コピー、さらに 3 モード SSH Transport（ディスクレス `stdin_review` 差分/ファイル梱包・秘密/サイズ事前検証・`POST /api/claude_ssh_preview`・設定時の暗黙 SSH 接続禁止と Worktree/画像拒否；`lib/engines/claude-ssh-mirror.mjs` による `remote_mirror` 単方向差分 Git bundle/パッチの隔離スナップショット同期で共有マウントやホスト `.git/` 書込ゼロのまま読み取り専用/レビュー向けにリポジトリ全体の `Read,Grep,Glob` を解禁し、ゼロ外撥ドライランプレビューと Worktree/画像ブロックに加え、層 A の和集合ミラー除外（`mirrorExcludePatterns` とリポジトリ直下 `.aptmirrorignore` により梱包とシークレット検査を同時スキップ）および層 B のプロジェクトローカル厳格パス検査免除（`secretScanExemptPaths`、`#80`、機密ファイル禁止・プレビュー高危警告付）に加え、ローカル `settings.json` のみで有効化できる `remote_mirror` 本文シークレット検査トグル（`mirrorContentSecretScanMode`: `strict` / `off`、`#84`、`.aptmirrorignore` からは読取不可、`.env`/秘密鍵/バイナリ/層 A 除外は引き続き強制、`off` 時は clean OID キャッシュ書込をスキップし `stdin_review` に非干渉）を提供；さらに `#82` の制御付き双方向 `remote_mirror` コード編集（ローカル限定 `mirrorWriteMode`: `off` / `review_patch` / `auto_apply`、統一セグメントカプセルと連動書込ヒント付き、`createWorktree: true` と `Edit`/`Write` + `acceptEdits` ロック・`Bash` 禁止、リモート `.git` なし、`PT_PULL_V1` 差分回収、View B 行単位 Diff レビュー/競合解消と `GET /api/mirror_pullback_detail` / strict POST `POST /api/mirror_pullback_action`）を追加；および最長プレフィックス変換の `remote_workspace` とホスト単位（per-host）`serialOnly` 409 競合ガード、`stdin_review` 継続ターン時の初回 `reviewContext` 自動再パッキング・明示的 `POST /api/claude_probe`）に対応し、設定画面のヘッダーへ隙間なく密着する全幅不透明スティッキータブ遮蔽・統一セグメントカプセル・純粋スライダースイッチとともにモード別（`worktree` / `readonly` / `review`）の `[Engine] + [Model] + [Effort]` アトミック保存（`codex.modeModels.*` / `claude.modeModels.*`）、オフラインカタログ、安全ガード、ホワイトリスト `@openai/codex` インストール（`POST /api/codex_install`）を統合しています。
- **高耐性ポーリング、MCP 高速読取、可観測性 & バイリンガル更新器（`#38`）**: 高頻度 `/api/state` ペイロードを軽量化し 7 秒時間予算の縮退スナップショットと初回 `getWorkspaceUris` タイムアウト復旧カード（**`Retry Now`**）を提供し、MCP `manage_decisions(list)` はローカル同期読取高速パス（LS RPC・Git 起動ゼロ）を採用、`sidecar.log` に低速要求とプロセス診断を記録します。Transcript（48 MB / 256）と CLI イベント（Codex/Claude 各 16 MB / 128）の LRU 上限に加え、`node:sqlite` WAL `apt.db`（`lib/db.mjs` / `lib/sqlite-migration.mjs`）により旧ファイルロックと `sync-claims/` を廃止し、安全なデュアルチャンネル **`stable`** / **`dev`** 更新（`--ff-only`）と `lib/updater.mjs` による 1:1 英中バイリンガル GitHub Release Notes 表示（SemVer 下限検証・`git_commit_fallback` 付き）、41 ファイル監視の `lib/version-drift.mjs`、`<meta name="pt-client-boot">` 双方向ドリフト検出、さらに `v2.1.1`（`#41`）のプロセス間 MCP 実行スナップショット（`runtime/mcp-<pid>.json`）と Sidecar ホットリスタート跨ぎの永続 `pending-reload.json` 通知に加え、`#81` では公式 `RefreshMcpServers` / `GetMcpServerStates` によるアプリ内 MCP ホットリロードに対応（更新後の自動 fail-open 再起動とバナー/設定画面のワンクリック `POST /api/hot_reload`、厳密な `pluginRoot` 照合・`mcp-<pid>.inflight.json` 実行中ツール保護・有界ポーリングによりウィンドウ全体のリロードを不要化）。

</details>

<details>
<summary><strong>Dev チャンネル、プロジェクト構成 & テスト</strong></summary>

### 開発版 / プレリリースチャンネル（`dev`）

クリーンな Git インストールでは Sidecar の **Settings → Version & Updates** から **`stable`** と **`dev`** を切り替えられるほか、CLI や Git を直接利用することもできます:

```bash
# ワンクリックで dev チャンネルを導入
npx @agy-tools/apt --channel dev

# または dev ブランチを直接クローン
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# または既存インストールを dev へ切り替え
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### プロジェクト構成

```text
apt/
├── plugin.json                             # Antigravity 2.0 プラグインマニフェスト
├── mcp_config.json                         # Coordinator MCP サーバー登録設定
├── hooks.json                              # PreInvocation / PreToolUse / Stop ライフサイクルフック
├── assets/
│   ├── logo.svg                            # ベクタープラグイン & リポジトリロゴ
│   └── workflow-*.svg                      # 全 10 言語・計 20 枚のライト/ダーク対応 3 トラックワークフロー図
├── rules/AGENTS.md                         # 常駐 Coordinator & Worktree 分離ルール
├── skills/coord/SKILL.md                   # /coord スキルワークフロー手順
├── mcp/server.mjs                          # Stdio MCP サーバー（apt-coordinator、9 ツール、ドリフト & 競合通知）
├── scripts/
│   ├── hook-handler.mjs                    # 完了抽出、重複排除、移行通知 & v20 更新
│   └── run-hook.{sh,cmd}                   # クロスプラットフォームフック起動ラッパー
├── lib/
│   ├── db.mjs                              # ネイティブ node:sqlite WAL スキーマ、プリペアドクエリ、トランザクション、CAS & 統計
│   ├── engines/
│   │   ├── index.mjs                       # 実行エンジンレジストリ、機能フラグ & 正規化
│   │   ├── antigravity-engine.mjs          # Antigravity LS スレッド実行アダプター
│   │   ├── claude-client.mjs               # Claude CLI 非同期プローブ、Git Bash 検証、認証状態 & 設定解決
│   │   ├── claude-engine.mjs               # Claude Code CLI stream-json 実行・再開、権限モード & コスト管理
│   │   ├── claude-events.mjs               # Claude stream-json パーサー、16MB LRU キャッシュ & パス修復
│   │   ├── claude-external-sessions.mjs    # 外部 ~/.claude/projects のスコープ付きローカル読み取り専用検出 & プレビュー
│   │   ├── claude-ssh-mirror.mjs           # SSH remote_mirror 単方向差分 bundle 同期、ゼロ外撥ドライラン & スナップショット GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # PT_PULL_V1 .git なし差分回収、セキュリティ/CAS 検証 & Worktree 原子適用
│   │   ├── claude-ssh-packer.mjs           # SSH stdin_review 差分/ファイル安全パッカー、サイズ・秘密検出ガード
│   │   ├── claude-ssh.mjs                  # OpenSSH 引数生成、POSIX パス変換、遠隔 PID 停止 & 明示プローブ
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume ランナー、PID 追跡 & ラベル整形
│   │   ├── codex-client.mjs                # ゼロコスト環境プローブ、オフラインカタログ、認証 & 安全な npm 導入
│   │   ├── codex-events.mjs                # JSONL イベントストリーム解析、16MB LRU キャッシュ & パス自己修復
│   │   ├── codex-external-archives.mjs     # 外部 Codex/Claude セッションのプロジェクト別可逆ローカルソフトアーカイブ
│   │   └── codex-external-sessions.mjs     # 外部 ~/.codex/sessions のスコープ付き読み取り専用検出 & プレビュー
│   ├── fallback.mjs                        # 2 段階モード別 & グローバル最終モデル/エンジンフォールバック器 (#92)
│   ├── install-guard.mjs                   # 二重インストール検出 & コピー可能な手動削除ガイド
│   ├── ls-client.mjs                       # ローカル ConversationService クライアント & apt 状態ディレクトリ解決
│   ├── memory.mjs                          # 2 層軽量インデックス、オンデマンドトピック、ロック & ロスレス移行
│   ├── migration.mjs                       # プロセス間アトミック・ロスレス状態移行（project-threads -> apt）
│   ├── model-format.mjs                    # 2 階層モデルカタログ、思考レベル整形 & inherit 解決
│   ├── slash-commands.mjs                  # インライン / コマンド & Skill 検出、カタログキャッシュ & トリガー構築
│   ├── sqlite-migration.mjs                # 旧 JSON -> apt.db WAL へのロスレス自動移行 & バックアップ検証
│   ├── store.mjs                           # スコープ分離レジストリ、thr-NNN 連番、決定事項、実行時間 & 一括操作
│   ├── tasks.mjs                           # スコープ分離 Coordinator タスク一覧（tsk-NNN）、スレッド紐付け & SQLite 1:N 整合性
│   ├── transcript.mjs                      # Transcript 解析、48MB LRU キャッシュ、非同期タスク/ステップ & 実行時間計測
│   ├── updater.mjs                         # デュアルチャンネル更新チェック & 安全な fast-forward ローカル更新
│   ├── version-drift.mjs                   # 41 ファイル起動時指紋、プロセス間 MCP ドリフト & 永続リロード検出
│   └── watchdog.mjs                        # プロジェクト単位の非ブロッキング背景監視 & 停滞復旧
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar マニフェスト（APT）
│   ├── package.json
│   ├── main.mjs                            # ローカル API サーバー（rev 41）、コンパクト状態、Claude 診断 & リバインド経路
│   ├── index.html                          # Swarm スタイル APT ボード、競合/移行バナー、設定 & プレビュー
│   ├── theme.css                           # --pt-* スコープデザイントークン（ライト & ダークテーマ）
│   └── app.js                              # ライブポーリング、スラッシュメニュー、下書きモデル、Codex/Claude & 移行 UI
└── tests/*.test.mjs                        # ゼロ依存 Node.js テストスイート
```

### テスト

```bash
node --test tests/*.test.mjs
```

</details>

---

コミュニティ: [LINUX DO](https://linux.do) | ライセンス: [MIT License](./LICENSE)
