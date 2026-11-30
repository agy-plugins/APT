<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    あなたの集中力を守り、<strong>Antigravity 2.0 Desktop</strong> 上での並行 AI 開発を穏やかで整然と保ちます。
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v2.0.1-38BDF8?style=flat-square" alt="Version v2.0.1" />
    <img src="https://img.shields.io/badge/dependencies-ゼロ依存%20(Node.js%20ESM)-34D399?style=flat-square" alt="ゼロ依存" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <strong>日本語</strong> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 主な特長

| 機能 | 得られる体験 |
| --- | --- |
| 🧭 **落ち着いた Coordinator** | メインウィンドウをスコープ設計と意思決定に集中させ、マージ済みのクリーンな Worktree をワンクリックで一括アーカイブできます。 |
| 🌿 **3 トラック並列実行** | Worktree でのコード編集、ゼロコピーの読み取り専用リサーチ、モデル横断レビューを並列実行し、リアルタイムの実行時間や専用デフォルト設定を管理できます。 |
| 🤖 **Antigravity + Codex CLI** | Antigravity または外部 **Codex CLI** 上でモード別デフォルト、オフラインカタログのフォールバック、インラインプレビュー、外部 CLI セッション監視（`#32`）付きでタスクを実行します。 |
| 📥 **保留中の決定（Pending Decisions）** | 完了したスレッドは自動で報告が戻り、クイックボタンやカスタム指示の直接送信ですぐに対応できます。 |
| 👀 **インラインプレビュー & / スキル** | ライブステップを確認し、`/skills` やコマンドを起動し、実行を停止したり、ウォッチドッグの巡回下で「次のメッセージから適用」下書き表示付きのモデル切替を行えます。 |
| 🧠 **階層型プロジェクトメモリ** | プロジェクトごとの厳密な `thr-NNN` 分離により、軽量インデックス、オンデマンドトピック、レガシーメモリのワンクリック AI 分割を提供します。 |
| 🔄 **アトミック移行と二重導入ガード** | v1.x（`project-threads` -> `apt`）からのプロセス間ロスレス移行、二重インストール競合ガード、ワンクリックでの新規 Coordinator 作成・切替、リロードドリフトバナー（`#33`、`#35`）を備えています。 |

## コアワークフロー

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) コアワークフロー" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) コアワークフロー" />
</p>
<p align="center"><sub>あなたが意思決定を行い、Coordinator が Worktree・読み取り専用・レビューの各トラックへディスパッチし、結果がボードへ戻ってワンクリックで処理できます。</sub></p>

## クイックスタート

> 外部依存ゼロ。Antigravity 2.0 内蔵の Node.js ESM ランタイム上でネイティブ動作し、`npm install` は不要です。

```bash
# macOS / Linux（安定版 main ブランチ）
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell（安定版 main ブランチ）
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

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
| `dispatch_thread` | Antigravity `ConversationService` または外部 `codex` CLI（`engine`、`reasoningEffort`、`sandboxMode`）経由で隔離されたバックグラウンドスレッド（`worktree` / `readonly` / `review`）を起動し、必要に応じて Git Worktree を作成して一致するトピック推薦を注入します。 |
| `list_threads` | 現在のプロジェクトスコープに限定してアクティブまたはアーカイブ済みのスレッドを同期・一覧表示し、プロジェクト内 `thr-NNN` ID、`runState`、ステップ進捗、Git 状態、最新サマリーを返します。 |
| `get_thread_detail` | プロジェクトローカルの `thr-NNN`（従来の `#N` もサポート）または会話 UUID を指定して、単一スレッドの完全なメタデータ、Git 状態、サマリーを更新・照会します。 |
| `send_thread_message` | `[Coordinator]` を離れることなく、既存のワーカースレッドへバックグラウンドで追加指示を送信します。 |
| `archive_thread` | スレッドをアーカイブし、クリーンかつマージ済み（`cherry-pick` 相当のコミットを含む）の Git Worktree とブランチを安全に削除します。 |
| `update_project_memory` | 2 層共有メモリの読み取り・一覧・追記・置換・削除を行います。軽量インデックス（`.agents/rules/project-memory.md`、`<= 60` 行）とオンデマンドトピックファイル（`.agents/memory/<topic>.md`）を管理し、アクティブな Worktree へ自動同期します。 |
| `manage_decisions` | 1〜3 個のクイックボタンおよび自由記述のカスタム指示返信（`custom_reply`）に対応した、ピン留めされた **Pending Decisions** の登録（`add`）・一覧（`list`）・解決（`resolve`）・非表示（`dismiss`）を行います。 |
| `manage_tasks` | プロジェクト単位で分離された Coordinator タスク（`tsk-NNN`）を作成（`create`）・更新（`update`）・一覧（`list`）・スレッド紐付け/解除（`link_thread` / `unlink_thread`）・完了（`complete`）・アーカイブ（`archive`）し、アクティブおよびアーカイブ済みスレッドを集約します。 |

### アーキテクチャとワークフロー機構

- **プロトコル `v20`、アトミック移行 & 二重導入ガード（`#33`）**: `PreInvocation` / `PreToolUse` / `Stop` フックで保護されます。`lib/migration.mjs` は `project-threads` 状態から `apt` へのプロセス間アトミック・ロスレス移行をステージング検証、破損時ロールバック、`loadRegistry()` / `codex-events.mjs` での実行時自己修復とともに実行します。`lib/install-guard.mjs` は `~/.gemini/config/plugins/` を走査してクリーンな単一導入、無害な `legacy_dir_inplace`、競合する `dual_install` を自動削除なしで判別し、既存 Coordinator には 1 回限りの `apt_coordinator` 通知と非表示化可能なボード移行カード（`POST /api/migration_notice_dismiss`）を提供します。
- **モード別アーカイブ、一括クリーンアップ & 決定事項**: 読み取り専用スレッドと Review スレッドは報告後に自律アーカイブできます。Worktree スレッドはユーザー検収まで維持され、`../.worktrees/<repo>/<thread-slug>` 配下のクリーンな Worktree を削除する前に通常マージと `cherry-pick` コミットの双方を認識します。Coordinator レベルの **`Archive Ready`** ヘッダーボタンはサーバー側でクリーンかつマージ済みの Worktree を再検証し、`#pt-modal` 経由で構造化された `[BOARD_ACTION]` 一括アーカイブ要求を送信します。また、Archived タブにはライブ件数付きの **`All / Pending Worktree`** フィルターピルが追加されました（Worktree を持たないアーカイブ済みスレッドに対する LS/Git サブプロセス負荷はゼロ）。明示的な決定カードは `send_coordinator`、`archive_thread`、`dismiss`、インライン `custom_reply`（冪等クレームと解決後の `merge_ready` 抑止付き）に対応し、Worktree の自動ヒントとの重複を排除します。
- **2 層共有プロジェクトメモリ & AI 分割**: `.agents/rules/project-memory.md` を簡潔な軽量インデックス（`<= 60` 行 / `~4KB`）に保ち、モジュール詳細はディスパッチ時にキーワード一致するオンデマンド `.agents/memory/<topic>.md` ファイルへ分離します。従来のフラットメモリのワンクリック・ロスレス移行（検証済み `legacy` アーカイブとアトミックロールバック、ローカル状態のみをリセットする旨を明示したモーダル付き）、`legacy` トピックカード上の **`Split with AI`** アクション（`[LEGACY_TOPIC_SPLIT_REQUEST]` により意味単位のトピックへ分解し `legacy` を整理）、管理されたマージ/アーカイブ規約、リポジトリ単位ファイルロックをサポートします。
- **Fail-Closed 分離、ウォッチドッグ & 先行ライブステップ**: リアルタイムの `GetConversation` メタデータと Git リポジトリルートにより、スレッド・バインディング・決定事項・メモリを厳密にスコープ分離します（`get_thread_detail`、`send_thread_message`、`archive_thread` は `scope: "*"` を渡さない限りプロジェクトスコープを要求し、プロジェクト内 `thr-NNN` および従来の `#N` 検索は対象プロジェクトに厳密限定）。プロジェクト単位の非ブロッキング背景ウォッチドッグ（`lib/watchdog.mjs`）が停滞実行、長時間バックグラウンド `run_command` タスク、状態不整合をスヌーズ・クールダウン・アトミッククレーム重複排除付きで監視し、ワーカープロンプトの先頭で `update_steps` 初回並列チェックリストを案内してライブ進捗追跡を安定させます。
- **3 モード別モデル、スラッシュスキル、実行時間テレメトリ & ネイティブプレビュー**: 2 階層モデルファミリー + 思考レベルセレクターによりスレッド途中でのモデル切替時に **"Next message uses ..."** 下書きピルとワンクリック戻しを表示し、統一された **`Extra High`** 正規化、3 つの独立モードデフォルト（Worktree / Read-Only / Review）、ファーストクラスの **`inherit`（Coordinator に追従）** 解決、インライン `/` スラッシュコマンド・Skill 補完（`lib/slash-commands.mjs`、`[pt-skill-trigger]` 注入、ホストコマンド用のメインウィンドウ引き継ぎバナー）、追加 RPC ゼロのトークン/コンパクション表示、さらにマルチターン累積・実行中ライブ加算・アーカイブ時凍結の実行時間テレメトリを提供します。Swarm スタイルのボードは `--pt-*` スコープトークン、構造化ステータスチップとカードメタデータ、`ReadProject` による実プロジェクト名、安定した `.chat-stream` / `.trace-box` レイアウト、ライブ停止/キャンセル対応の 1:1 インライン **`Preview`** ドロワー、**`Open ↗`** ポップアウト、`English / 简体中文 / 繁體中文` の自動ロケール同期を備えています。
- **独立 Codex CLI エンジン、統合設定 & 外部セッション（`#27`、`#30`、`#31`、`#32`、`#34`）**: Antigravity LS 外の隔離 Git Worktree（または読み取り専用/レビュー範囲）でローカル `codex exec` / `codex exec resume`（`lib/engines/`）を直接実行し、Windows の npm `codex.js` shim を静的展開してネイティブ `codex.exe`（`native-from-shim`）を直接起動し GUI ホストより真の CUI `node.exe` を優先します（60 秒整合プローブキャッシュ付き）。`lib/engines/codex-external-sessions.mjs`（`#32`）は対象プロジェクトと Worktree に厳密スコープした上で未管理の外部ネイティブ `~/.codex/sessions` を安全に検出し、読み取り専用プレビューとコピー可能な `codex resume` ヒントを提供します。さらにモード別（`worktree` / `readonly` / `review`）の `[Engine] + [Model] + [Effort]` アトミック保存（`codex.modeModels.*`）、オフラインカタログフォールバック（`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`）、`worktree_removed` 分離、`danger-full-access` 確認、ホワイトリスト `@openai/codex` インストール（`POST /api/codex_install`）を統合しています。
- **コンパクトポーリング、メモリ上限 & バージョンドリフト保護**: 高頻度 `/api/state` ペイロードから重い `taskPrompt` / アーカイブ一覧 / メモリ本文を省略して軽量化（オンデマンド取得と遅延 UI 描画）し、Transcript 向けに 48 MB + 256 エントリ LRU キャッシュ、Codex イベント向けに 16 MB + 128 エントリ LRU キャッシュ、および `sync-claims/` 自動クリーンアップを適用します。また安全なデュアルチャンネル **`stable`**（`origin/main` / `vX.Y.Z`）・**`dev`**（`origin/dev` プレリリース）更新（`--ff-only`、`git reset --hard` は不使用）と、30 ファイルを監視する `lib/version-drift.mjs` および `<meta name="pt-client-boot">` 双方向リロードドリフト検出を組み合わせ、永続ボードバナーと重複排除済み MCP リロード通知を提示します。

</details>

<details>
<summary><strong>Dev チャンネル、プロジェクト構成 & テスト</strong></summary>

### 開発版 / プレリリースチャンネル（`dev`）

クリーンな Git インストールでは Sidecar の **Settings → Version & Updates** から **`stable`** と **`dev`** を切り替えられるほか、Git を直接利用することもできます:

```bash
# dev ブランチを直接クローン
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
│   └── workflow-*.svg                      # ライト/ダーク対応 3 言語 3 トラックワークフロー図
├── rules/AGENTS.md                         # 常駐 Coordinator & Worktree 分離ルール
├── skills/coord/SKILL.md                   # /coord スキルワークフロー手順
├── mcp/server.mjs                          # Stdio MCP サーバー（apt-coordinator、9 ツール、ドリフト & 競合通知）
├── scripts/
│   ├── hook-handler.mjs                    # 完了抽出、重複排除、移行通知 & v20 更新
│   └── run-hook.{sh,cmd}                   # クロスプラットフォームフック起動ラッパー
├── lib/
│   ├── engines/
│   │   ├── index.mjs                       # 実行エンジンレジストリ、機能フラグ & 正規化
│   │   ├── antigravity-engine.mjs          # Antigravity LS スレッド実行アダプター
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume ランナー、PID 追跡 & ラベル整形
│   │   ├── codex-client.mjs                # ゼロコスト環境プローブ、オフラインカタログ、認証 & 安全な npm 導入
│   │   ├── codex-events.mjs                # JSONL イベントストリーム解析、16MB LRU キャッシュ & パス自己修復
│   │   └── codex-external-sessions.mjs     # 外部 ~/.codex/sessions のスコープ付き読み取り専用検出 & プレビュー
│   ├── install-guard.mjs                   # 二重インストール検出 & コピー可能な手動削除ガイド
│   ├── ls-client.mjs                       # ローカル ConversationService クライアント & apt 状態ディレクトリ解決
│   ├── memory.mjs                          # 2 層軽量インデックス、オンデマンドトピック、ロック & ロスレス移行
│   ├── migration.mjs                       # プロセス間アトミック・ロスレス状態移行（project-threads -> apt）
│   ├── model-format.mjs                    # 2 階層モデルカタログ、思考レベル整形 & inherit 解決
│   ├── slash-commands.mjs                  # インライン / コマンド & Skill 検出、カタログキャッシュ & トリガー構築
│   ├── store.mjs                           # スコープ分離レジストリ、thr-NNN 連番、決定事項、実行時間 & 一括操作
│   ├── tasks.mjs                           # スコープ分離 Coordinator タスク一覧（tsk-NNN）、スレッド紐付け & トゥームストーン統合
│   ├── transcript.mjs                      # Transcript 解析、48MB LRU キャッシュ、非同期タスク/ステップ & 実行時間計測
│   ├── updater.mjs                         # デュアルチャンネル更新チェック & 安全な fast-forward ローカル更新
│   ├── version-drift.mjs                   # 30 ファイル起動時フィンガープリント & バージョンドリフトリロード検出
│   └── watchdog.mjs                        # プロジェクト単位の非ブロッキング背景監視 & 停滞復旧
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar マニフェスト（APT）
│   ├── package.json
│   ├── main.mjs                            # ローカル API サーバー（rev 20）、コンパクト状態、導入ガード & リバインド経路
│   ├── index.html                          # Swarm スタイル APT ボード、競合/移行バナー、設定 & プレビュー
│   ├── theme.css                           # --pt-* スコープデザイントークン（ライト & ダークテーマ）
│   └── app.js                              # ライブポーリング、スラッシュメニュー、下書きモデル、Codex & 移行 UI
└── tests/*.test.mjs                        # ゼロ依存 Node.js テストスイート
```

### テスト

```bash
node --test tests/*.test.mjs
```

</details>

---

コミュニティ: [LINUX DO](https://linux.do) | ライセンス: [MIT License](./LICENSE) © 2026 [ShawnJim](https://github.com/ShawnJim)
