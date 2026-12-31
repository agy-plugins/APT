<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    <strong>Antigravity 2.0 Desktop</strong> 용 멀티 에이전트 병렬 엔지니어링 워크스페이스: 단일 Coordinator 세션에서 작업을 분할하고 백그라운드 워커 스레드를 오케스트레이션하며 대기 중인 의사결정을 중앙에서 처리합니다.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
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

52초 음성 데모: Coordinator 가 작업을 분할 및 분배하고, 워커 스레드가 격리된 Git Worktree 에서 병렬 실행되며, 보드에서 대기 중인 의사결정을 처리합니다.

https://github.com/user-attachments/assets/4a324df7-8dd8-43ea-9f65-9238b485cd40

## 핵심 기능

| 모듈 | 핵심 메커니즘 |
| --- | --- |
| 🧭 **Coordinator 및 스레드 오케스트레이션** | `/coord` 로 상시 Coordinator 를 바인딩해 독립 Git Worktree 편집, 읽기 전용 조사, 코드 리뷰 등 3가지 워커 스레드를 비동기 실행하며, 결과 보고 후 승인을 거쳐 병합합니다. |
| 🧠 **프로젝트 지식 베이스 및 규칙 동기화** | 상시 로드 인덱스와 온디맨드 토픽의 2계층 공유 메모리를 유지하고, 프로젝트 규칙을 추출해 각 워커 스레드에 동기화함으로써 출력 범위를 제약하고 환각을 줄입니다. |
| 📥 **의사결정 보드** | 사용자 개입이 필요한 블로커, 병합, 보관 요청을 한곳에 모아 각 항목마다 빠른 실행 버튼과 사용자 지정 응답 입력을 제공합니다. |
| 📁 **작업 기록 관리** | 작업(`tsk-NNN`)별로 연결된 스레드, 실행 타임라인, 참조 문서를 자동 유지하며 백그라운드 증분 업데이트 및 충돌, 승인 모드에서의 줄 단위 Diff 확인을 지원합니다. |
| ✅ **할 일 및 진행률 추적** | 작업 전반의 할 일 항목을 집계해 목록과 간트 차트(단계 / 실제 타임라인) 뷰로 전환하며, 작업 기록 및 외부 `.md` 체크리스트와 양방향 무손실 동기화합니다. |
| ✨ **데스크톱 사이드바 및 상호작용** | 와이드 분할 레이아웃과 좁은 사이드바에 자동 적응하며 선택 인용, 이미지 첨부, 보관함 검색 및 오름차순/내림차순 정렬, 다국어 전환, 로컬 설정 영속화를 지원합니다. |
| 🤖 **서드파티 모델 및 멀티 엔진** | Antigravity, Codex CLI, Claude Code(로컬 및 SSH 원격)를 통합하며 스레드 유형별 기본 엔진 및 모델 라우팅과 사용 불가 시 자동 폴백을 제공합니다. |

## 아키텍처 및 핵심 워크플로

<p align="center">
  <img src="./assets/workflow-ko-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 아키텍처 및 핵심 워크플로" />
  <img src="./assets/workflow-ko-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 아키텍처 및 핵심 워크플로" />
</p>
<p align="center"><sub>Coordinator 가 작업 분할, 지식 베이스 동기화, 스레드 오케스트레이션을 수행하며 병렬 실행 결과와 의사결정 항목이 보드로 집계됩니다.</sub></p>

## 빠른 시작

> 런타임 의존성 없음(`npm install` 불필요). Node.js >= 22.13.0(내장 `node:sqlite`)이 필요하며, 시스템 Node 버전이 낮으면 훅이 자동으로 `agy-node` 로 폴백합니다.

**방법 1: `npx` 설치 (권장)** — `~/.gemini/config/plugins/apt` 에 플러그인을 클론하며, 보드의 설정 페이지에서 바로 업데이트 확인 및 설치를 수행할 수 있습니다.

```bash
npx @agy-tools/apt                 # 안정 버전 설치 (main 브랜치)
npx @agy-tools/apt --channel dev   # 프리릴리스 설치 (dev 브랜치)
npx @agy-tools/apt doctor          # 환경 진단 (git, Node, 중복 설치 검사)
npx @agy-tools/apt status          # 버전, 브랜치 및 업데이트 채널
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
| **Customizations → Plugins** 에서 **APT** 를 활성화합니다. | 메인 채팅에 `/coord` 를 입력해 상시 Coordinator 로 고정합니다. | 우측 상단 사이드바 **`+`** 로 진행률, 작업 기록, 할 일을 확인합니다. |

<details>
<summary><strong>기술 레퍼런스 및 프로토콜 계약 (개발자 가이드)</strong></summary>

### MCP Coordinator 도구 (`apt_coordinator`, 10종)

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
| `manage_tasks` | 프로젝트별 Coordinator 작업(`tsk-NNN`) 생성, 수정, 스레드 연결, 완료, 보관 및 작업 기록과 연결 문서를 관리합니다. |
| `manage_task_todos` | 안정 키를 사용해 작업 기록 Markdown 할 일 항목에 행 단위 CRUD(`list` / `insert` / `update` / `delete` / `batch`)를 수행합니다. |

### 핵심 프로토콜, 기능 매트릭스 및 보안 경계

- **프로토콜 및 영속화**: `v20` 수명 주기 훅(`PreInvocation` / `PreToolUse` / `Stop`, `DIRECTIVE_VERSION = 28`)과 네이티브 `node:sqlite` WAL(`apt.db`)을 기반으로 Fail-Closed `thr-NNN` / `tsk-NNN` 격리, 14종 `uiPrefs` 재시작 유지 SSR 영속화(`ui_prefs_persistence`), AI 토픽 분할 및 원클릭 정리(`memory_tidy`), `v1.x -> v2.0.0` 프로세스 간 원자적 무손실 마이그레이션 및 이중 설치 가드(`lib/migration.mjs`, `lib/install-guard.mjs`)를 수행합니다.
- **워크벤치 및 API 계약 (`API rev 52` / `63`개 기능)**: `sidecars/threads/main.mjs` 가 `63`개 `SERVER_CAPABILITIES` 를 노출하며 작업/라벨(`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), 작업 기록/Diff 승인(`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), 통합 할 일 워크벤치(`task_todos_workbench`), 스레드 제어/자동 복귀(`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), UI 언어/메모리 정리/프롬프트 마운트/스킬 관리/업데이터/폴백(`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`, `memory_tidy`, `update_dismiss_and_fallback`, `detached_bundle_update`, `controlled_sidecar_restart`, `prompt_mounts`, `prompt_mounts_model_filter`, `skills_panel`, `skills_manage`), 외부 엔진/SSH(`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `remote_access_gateway`, `remote_access_tailscale_serve`, `remote_access_streaming_and_attachments`, `remote_access_client_diagnostics`)를 포괄합니다.
- **멀티 엔진, 3모드 OpenSSH 및 외부 세션**: **Antigravity**(`update_steps` 및 자동 복귀), **Codex CLI**, **Claude Code** 를 통합 실행하며 **외부 세션** 허브(`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`)로 로컬 `~/.codex/sessions` 및 `~/.claude/projects` 를 읽기 전용 탐색 및 소프트 보관합니다. Claude OpenSSH(`claude-ssh.mjs`)는 무디스크 `stdin_review` 패킹(`claude-ssh-packer.mjs`, 후속 턴 `reviewContext` 재패킹 및 호스트별 per-host 직렬화), 증분 `remote_mirror` 스냅샷(`claude-ssh-mirror.mjs`, Layer A `mirrorExcludePatterns` + `.aptmirrorignore`, Layer B `secretScanExemptPaths`, `mirrorContentSecretScanMode` 전환, 제어된 쓰기 풀백) 및 `remote_workspace` 경로 매핑을 제공합니다.
- **드리프트 감시 및 핫 리로드**: `lib/version-drift.mjs` 가 `65`개 핵심 모듈을 감시해 프로세스 간 MCP 스냅샷 대조, 재시작 지속 리로드 알림 및 앱 내 MCP 핫 리로드(`hot_reload_mcp`)를 지원합니다.

### 3.x 및 이전 버전 타임라인

- **v3.2.0-rc.2** (`dev` 프리릴리스): 스킬 관리 모듈 Phase 1/2(`tsk-102` / `tsk-104`, `skills_panel`, `skills_manage`)를 추가해 지식 베이스 3번째 하위 탭「스킬」, 다중 디렉터리 및 Windows Junction 안전 스캔, 3엔진 네이티브 가시성 표시, Worktree `.agents/.claude/.codex/skills` 동기화, 디스패치 드로어 경량 브리지, 외부 폴더 가져오기(프로젝트 안전 복사 / 전역 복사 또는 Junction, 양방향 자가 루프 방지), `.disabled` 디렉터리 단위 원자적 무손실 전환, 심볼릭 링크/Junction 엔트리 해제 전용 안전 삭제, `builtin`/`plugin` `403` 읽기 전용 보호, `/` 슬래시 메뉴 캐시 연동 및 원격 `403` 차단(`REMOTE_BLOCKED_ROUTES`)을 구현; 서드파티 로컬 통합 MCP(`agy-fast` 등) 호환 이중 가드(Coordinator 및 읽기 전용 기록 갱신 스레드의 `PreToolUse` 쓰기/실행 도구 차단과 Worktree 프롬프트 및 `rules/AGENTS.md`의 명시적 Worktree 절대 `cwd` 강제), `API rev 52`(`63`개 기능 / `65`개 드리프트 감시 파일) 반영.
- **v3.2.0-rc.1** (`dev` 프리릴리스): 외부 프롬프트 마운트, 모델 패턴 매칭 및 모델/역할별 단일 턴 유효 피크 Token 추정(`tsk-100`, `prompt_mounts`, `prompt_mounts_model_filter`), 2계층 지식 베이스 인덱스 및 토픽 원클릭 AI 정리(`tsk-099`, `memory_tidy`, `DIRECTIVE_VERSION = 28`), 프록시 어댑터와 403/429 폴백 / 숨김 정책 / 오프라인 `.bundle.gz` 분리 업데이트 Worker 및 제어된 Sidecar 재시작(`tsk-096`), `manage_task_todos` MCP 도구(10종) 및 구조화 Delta 병합(`#97`), 컴패니언 트랙 연동(`tsk-094`), 간트 좌측 열 너비 드래그 조정 및 14종 `uiPrefs`(`tsk-095`), Windows `atomic-fs` 강화, iOS APTRemote 좁은 화면 수정, `API rev 50`(`61`개 기능 / `64`개 드리프트 감시 파일) 반영.
- **v3.1.0**: 내장 선택형 원격 접속 모듈(`#95`: 기본 부하 제로 지연 로딩 `lib/remote/*`, Tailscale Serve 안전 자동 호스팅, 12 MB 첨부, Fail-Closed 206 스트리밍, 비동기 계층 gzip, `sinceStamp` 99.86% 트래픽 절감, 클라이언트 비식별 진단 로그 업로드 및 네이티브 iOS 26 Liquid Glass 클라이언트), 통합 할 일 워크벤치(`#94`: 목록 / 간트 듀얼 뷰 및 외부 `.md` 체크리스트 양방향 무손실 동기화), 다중 프로젝트 동시 초기 구동 시 거짓 미바인딩 방지 및 13종 `uiPrefs` SSR 영속화(`#93`), View D 충돌 줄 단위 Diff, 모드별 및 전역 모델 폴백(`#92`), 동시성 및 메모리 성능 최적화(`#90`/`#91`), `API rev 45`(`55`개 기능 / `55`개 드리프트 감시 파일), 10개 언어 README 및 20종 워크플로 SVG 개편 반영.
- **v3.0.0**: 보드 전반의 시각 스타일과 카드 구성을 통일하고, 반응형 C+D 워크벤치(좁은 레인 / 넓은 분할 뷰) 및 작업 기록 화면 레이아웃 정렬을 적용.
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
├── mcp/server.mjs                          # Stdio MCP 서버 (apt_coordinator, 10도구)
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
│   ├── remote/                             # 선택형 원격 게이트웨이, Tailscale, 206 스트리밍 및 진단
│   ├── slash-commands.mjs                  # 인라인 / 명령어 및 스킬 검색
│   ├── sqlite-migration.mjs                # JSON -> apt.db WAL 무손실 마이그레이션
│   ├── store.mjs                           # 프로젝트 격리 레지스트리, thr-NNN, 결정 및 설정
│   ├── tasks.mjs                           # 작업(tsk-NNN), 작업 기록 및 할 일 동기화
│   ├── transcript.mjs                      # 대화 로그 파서, LRU 캐시 및 실행 시간 텔레메트리
│   ├── prompts.mjs                         # 외부 프롬프트 마운트, 모델 필터 및 피크 Token 추정
│   ├── release-bundle.mjs                  # 오프라인 .bundle.gz 패키징 및 검증
│   ├── skills.mjs                          # 다중 디렉터리 스킬 스캔, 가져오기, .disabled 전환 및 안전 삭제
│   ├── task-todos.mjs                      # 통합 Markdown 할 일 행 단위 CRUD 및 안정 키 지정
│   ├── updater.mjs                         # 듀얼 채널 업데이트, 핫 리로드 및 업데이터
│   ├── update-worker.mjs                   # 분리 프로세스 업데이트 Worker
│   ├── version-drift.mjs                   # 65개 파일 지문 및 프로세스 간 드리프트 감시
│   └── watchdog.mjs                        # 프로젝트별 비차단 백그라운드 감시 루프
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 설정
│   ├── package.json
│   ├── main.mjs                            # 로컬 API 서버 (rev 52, 63개 기능)
│   ├── index.html                          # APT 보드, 작업 기록, 할 일 워크벤치 및 설정 UI
│   ├── theme.css                           # --pt-* 스코프 디자인 시스템 (라이트/다크)
│   ├── app.js                              # 실시간 폴링, 14종 uiPrefs, 3엔진 및 상태 관리
│   └── remote/                             # 인라인 스크립트 없는 페어링, 원격 셸 및 브리지 심
├── ios/APTRemote/                          # 네이티브 SwiftUI iOS 26 Liquid Glass 클라이언트
└── tests/*.test.mjs                        # 무의존 Node.js 테스트 스위트
```

### 테스트 실행

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

커뮤니티: [LINUX DO](https://linux.do) | 라이선스: [MIT License](./LICENSE)
