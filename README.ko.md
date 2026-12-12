<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    주의력을 보호하고 <strong>Antigravity 2.0 Desktop</strong> 에서 병렬 AI 개발을 차분하고 질서 있게 유지하세요.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-무의존%20(Node.js%20ESM)-34D399?style=flat-square" alt="무의존" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <strong>한국어</strong> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 제품 소개 영상

52초 음성 내레이션 데모 영상으로 Coordinator 작업 분배, Worktree 격리 병렬 개발 및 대기 중인 결정 처리 흐름을 확인해 보세요.

https://github.com/user-attachments/assets/4a324df7-8dd8-43ea-9f65-9238b485cd40

## 3.x 7대 핵심 기능

| 핵심 기능 | 제공 가치 |
| --- | --- |
| 🧭 **Coordinator 스레드 및 작업 분할 관리** | **핵심 기능**: 메인 창에 상시 고정된 Coordinator 가 작업을 분할 및 조율하고, 독립 Git Worktree 코드 수정, 읽기 전용 조사, 독립 리뷰의 3-트랙 비동기 스레드를 실행해 안전한 병합까지 완결합니다. |
| 🧠 **지식 베이스 프로젝트 규칙 자동 추출** | 2계층 공유 프로젝트 메모리(상주 슬림 인덱스 + 온디맨드 토픽)가 스레드 간 프로젝트 규칙을 자동 축적, 분할 및 동기화하여 Coordinator 착오와 반복 실수를 방지합니다. |
| 📥 **의사결정 (Decisions)** | 사용자 결단이 필요한 블로커, 병합 및 보관 승인을 한곳에 모아 빠른 버튼, 직접 지시, 인라인 미리보기로 즉시 처리해 컨텍스트 전환 피로를 줄입니다. |
| 📁 **작업 도시에 (Task Dossier) 관리** | View D 단일 작업 통합 도시에가 진행 타임라인과 연결 문서를 자동 기록하고, 백그라운드 AI 증분 정리와 줄 단위 Diff 리뷰로 장기 작업 맥락을 선명하게 유지합니다. |
| ✅ **할 일 (Todos) 워크벤치** | 상단 통합 할 일 탭이 목록과 간트 듀얼 뷰(단계 추진 및 실측 타임라인)를 제공하며, 작업 도시에와 외부 `.md` 체크리스트를 양방향 동기화합니다. |
| ✨ **손에 익는 매끄러운 UI** | 소프트 헤어라인 디자인, 3단 너비 및 좁은 사이드바 반응형, 컴패니언 상태 피드백, 드래그 인용 및 이미지 첨부, 보관 검색 및 양방향 정렬, 다국어 및 13종 뷰 설정 영속화를 지원합니다. |
| 🤖 **3사 모델 엔진 지원** | Antigravity, Codex CLI, Claude Code(로컬 및 SSH 원격 미러/무디스크 리뷰)를 통합 오케스트레이션하며, 모드별 기본 라우팅과 2단계 자동 폴백을 제공합니다. |

## 핵심 워크플로

<p align="center">
  <img src="./assets/workflow-ko-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 핵심 워크플로" />
  <img src="./assets/workflow-ko-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 핵심 워크플로" />
</p>
<p align="center"><sub>사용자가 결정하면 Coordinator 가 Worktree, 읽기 전용, 리뷰 트랙으로 분배하고 결과가 보드로 돌아와 원클릭으로 처리됩니다.</sub></p>

## 빠른 시작

> 외부 의존성 없음. 네이티브 `node:sqlite` WAL(`apt.db`)을 위해 Node.js >= 22.13.0 이 필요하며, 훅에 `agy-node` 자동 폴백이 내장되어 `npm install` 이 필요하지 않습니다.

**방법 1: 원클릭 `npx` 설치 (권장)** — `~/.gemini/config/plugins/apt` 에 전체 `.git` 이력을 클론하여 내장 듀얼 채널 핫 업데이터를 유지하며 런타임 `node_modules` 를 전혀 설치하지 않습니다.

```bash
npx @agy-tools/apt                 # 안정 버전 설치 (main 브랜치)
npx @agy-tools/apt --channel dev   # 프리릴리스 설치 (dev 브랜치)
npx @agy-tools/apt doctor          # 환경 진단 (git / Node / 이중 설치 가드)
npx @agy-tools/apt status          # 버전, 브랜치, 업데이트 채널 확인
```

<details>
<summary><strong>방법 2: 수동 <code>git clone</code></strong></summary>

```bash
# macOS / Linux (안정 main 브랜치)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (안정 main 브랜치)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ 플러그인 활성화 | 2️⃣ Coordinator 고정 | 3️⃣ 보드 열기 |
| :---: | :---: | :---: |
| **Customizations → Plugins** 에서 **APT** 를 활성화합니다. | 메인 채팅에 `/coord` 를 입력해 상시 Coordinator 로 고정합니다. | 우측 상단 사이드바 **`+`** 로 진행률, 도시에, 할 일을 확인합니다. |

<details>
<summary><strong>기술 레퍼런스 및 프로토콜 계약 (개발자 가이드)</strong></summary>

### MCP Coordinator 도구 (`apt_coordinator`, 9종)

| 도구명 | 역할 |
| --- | --- |
| `init_project_coordinator` | 현재 세션을 `[Coordinator]` 로 바인딩하고 수명 주기 훅과 슬림 인덱스 `.agents/rules/project-memory.md` 를 초기화합니다. |
| `dispatch_thread` | `threadType`(`worktree` / `readonly` / `review`) 및 엔진 옵션으로 Antigravity, `codex`, `claude` CLI 격리 스레드를 백그라운드 실행합니다. |
| `list_threads` | 프로젝트 범위 내 활성/보관 스레드의 `thr-NNN` ID, 실시간 `runState`, 단계 진행, Git 상태, 최신 요약을 동기화해 나열합니다. |
| `get_thread_detail` | 프로젝트 로컬 `thr-NNN`(구 `#N` 호환) 또는 UUID 로 단일 스레드의 메타데이터, Git 상태 및 요약을 새로고침해 조회합니다. |
| `send_thread_message` | 왼쪽 `[Coordinator]` 세션을 벗어나지 않고 기존 워커 스레드에 추가 지시나 보완 요청을 전송합니다. |
| `archive_thread` | 스레드를 보관하고 깨끗하며 병합된(`cherry-pick` 등가 포함) Git Worktree 와 브랜치를 안전하게 제거합니다. |
| `update_project_memory` | 2계층 공유 메모리(`.agents/rules/project-memory.md` `<= 60`줄, `.agents/memory/<topic>.md`)를 관리하고 활성 Worktree 에 자동 동기화합니다. |
| `manage_decisions` | 보드 상단에 고정되는 **대기 중인 결정** 을 등록, 조회, 해결, 해제하며 빠른 버튼과 직접 지시(`custom_reply`)를 지원합니다. |
| `manage_tasks` | 프로젝트별 Coordinator 작업(`tsk-NNN`) 생성, 수정, 스레드 연결, 완료, 보관 및 작업 도시에와 연결 문서를 관리합니다. |

### 핵심 프로토콜, 기능 매트릭스 및 보안 경계

- **프로토콜 및 영속화**: `v20` 수명 주기 훅(`PreInvocation` / `PreToolUse` / `Stop`)과 네이티브 `node:sqlite` WAL(`apt.db`)을 기반으로 Fail-Closed `thr-NNN` / `tsk-NNN` 격리, 13종 `uiPrefs` 재시작 유지 SSR 영속화(`ui_prefs_persistence`), AI 토픽 분할, `v1.x -> v2.0.0` 프로세스 간 원자적 무손실 마이그레이션 및 이중 설치 가드(`lib/migration.mjs`, `lib/install-guard.mjs`)를 수행합니다.
- **워크벤치 및 API 계약 (`API rev 41` / `51`개 기능)**: `sidecars/threads/main.mjs` 가 `51`개 `SERVER_CAPABILITIES` 를 노출하며 작업/라벨(`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), 작업 도시에/Diff 승인(`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), 통합 할 일 워크벤치(`task_todos_workbench`), 스레드 제어/자동 복귀(`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), UI 언어/폴백(`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`), 외부 엔진/SSH(`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`)를 포괄합니다.
- **멀티 엔진, 3모드 OpenSSH 및 외부 세션**: **Antigravity**(`update_steps` 및 자동 복귀), **Codex CLI**, **Claude Code** 를 통합 실행하며 **외부 세션** 허브(`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`)로 로컬 `~/.codex/sessions` 및 `~/.claude/projects` 를 읽기 전용 탐색 및 소프트 보관합니다. Claude OpenSSH(`claude-ssh.mjs`)는 무디스크 `stdin_review` 패킹(`claude-ssh-packer.mjs`, 후속 턴 `reviewContext` 재패킹 및 호스트별 per-host 직렬화), 증분 `remote_mirror` 스냅샷(`claude-ssh-mirror.mjs`, Layer A `mirrorExcludePatterns` + `.aptmirrorignore`, Layer B `secretScanExemptPaths`, `mirrorContentSecretScanMode` 전환, 제어된 쓰기 풀백) 및 `remote_workspace` 경로 매핑을 제공합니다.
- **드리프트 감시 및 핫 리로드**: `lib/version-drift.mjs` 가 `41`개 핵심 모듈을 감시해 프로세스 간 MCP 스냅샷 대조, 재시작 지속 리로드 알림 및 앱 내 MCP 핫 리로드(`hot_reload_mcp`)를 지원합니다.

### 3.x 및 이전 버전 타임라인

- **v3.1.x**: 통합 할 일 워크벤치(목록/간트 듀얼 뷰 및 외부 `.md` 동기화), 13종 `uiPrefs` SSR 영속화, 모드별 및 전역 모델 폴백, 6개 프로젝트 동시 초기 화면 무저하 및 View D 충돌 줄 단위 Diff 추가.
- **v3.0.0**: 전면 Style 1 헤어라인 디자인 통일, 반응형 C+D 마스터-디테일 워크벤치(좁은 레인 / 넓은 분할 뷰) 및 View D `0.00px` 정렬 완성.
- **v2.x & v1.x**: `v20` 프로토콜, 9도구 `apt_coordinator`, SQLite WAL `apt.db`, 계층형 메모리, Codex / Claude 멀티 엔진 및 SSH 전송, `v1.x -> v2.0.0` 무손실 마이그레이션(구 상태 디렉토리 읽기 전용 보존) 정립.

</details>

<details>
<summary><strong>개발 채널, 프로젝트 구조 및 테스트</strong></summary>

### 프리릴리스 채널 (`dev`)

깨끗한 Git 설치에서는 Sidecar **설정 → 버전 및 업데이트** 에서 **`stable`** / **`dev`** 를 전환하거나 CLI / Git 명령을 사용할 수 있습니다:

```bash
npx @agy-tools/apt --channel dev
# 또는 기존 설치를 dev 브랜치로 전환
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### 프로젝트 구조

```text
apt/
├── plugin.json                             # Antigravity 2.0 플러그인 매니페스트
├── mcp_config.json                         # Coordinator MCP 서버 등록 설정
├── hooks.json                              # PreInvocation / PreToolUse / Stop 훅
├── assets/
│   ├── logo.svg                            # 벡터 로고
│   └── workflow-*.svg                      # 전체 10개 언어 20종 라이트/다크 워크플로 SVG
├── rules/AGENTS.md                         # Coordinator 및 Worktree 격리 규칙
├── skills/coord/SKILL.md                   # /coord 스킬 안내
├── mcp/server.mjs                          # Stdio MCP 서버 (apt_coordinator, 9도구)
├── scripts/
│   ├── hook-handler.mjs                    # 완료 추출, 중복 방지, v20 동기화
│   └── run-hook.{sh,cmd}                   # 크로스 플랫폼 훅 래퍼
├── lib/
│   ├── db.mjs                              # 네이티브 node:sqlite WAL 및 트랜잭션 락
│   ├── engines/
│   │   ├── index.mjs                       # 실행 엔진 레지스트리 및 기능 플래그
│   │   ├── antigravity-engine.mjs          # Antigravity LS 스레드 어댑터
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # 로컬 ~/.claude/projects 읽기 전용 허브
│   │   ├── claude-ssh.mjs                  # OpenSSH 인자 빌더, 경로 매핑 및 수동 진단
│   │   ├── claude-ssh-packer.mjs           # 무디스크 stdin_review 패커
│   │   ├── claude-ssh-mirror.mjs           # 증분 remote_mirror 스냅샷 동기화 및 GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # 제어된 PT_PULL_V1 Diff 풀백 및 적용
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # 2단계 모드별 및 전역 최종 모델 폴백 엔진
│   ├── install-guard.mjs                   # 이중 설치 감지기 및 안전 삭제 안내
│   ├── ls-client.mjs                       # 로컬 ConversationService 클라이언트
│   ├── memory.mjs                          # 2계층 슬림 인덱스, 토픽 메모리 및 락
│   ├── migration.mjs                       # v1.x -> v2.0.0 프로세스 간 원자적 마이그레이션
│   ├── model-format.mjs                    # 2단계 모델 카탈로그 및 inherit 해석
│   ├── slash-commands.mjs                  # 인라인 / 명령어 및 스킬 검색
│   ├── sqlite-migration.mjs                # JSON -> apt.db WAL 무손실 마이그레이션
│   ├── store.mjs                           # 프로젝트 격리 레지스트리, thr-NNN, 결정 및 설정
│   ├── tasks.mjs                           # 작업(tsk-NNN), 도시에 및 할 일 동기화
│   ├── transcript.mjs                      # 대화 로그 파서, LRU 캐시 및 실행 시간 텔레메트리
│   ├── updater.mjs                         # 듀얼 채널 업데이트, 핫 리로드 및 업데이터
│   ├── version-drift.mjs                   # 41개 파일 지문 및 프로세스 간 드리프트 감시
│   └── watchdog.mjs                        # 프로젝트별 비차단 백그라운드 감시 루프
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 설정
│   ├── package.json
│   ├── main.mjs                            # 로컬 API 서버 (rev 41, 51개 기능)
│   ├── index.html                          # APT 보드, 도시에, 할 일 워크벤치 및 설정 UI
│   ├── theme.css                           # --pt-* 헤어라인 디자인 시스템 (라이트/다크)
│   └── app.js                              # 실시간 폴링, 13종 uiPrefs, 3엔진 및 상태 관리
└── tests/*.test.mjs                        # 무의존 Node.js 테스트 스위트
```

### 테스트 실행

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

커뮤니티: [LINUX DO](https://linux.do) | 라이선스: [MIT License](./LICENSE)
