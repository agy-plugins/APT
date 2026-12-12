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

## 주요 기능

| 기능 | 제공 가치 |
| --- | --- |
| 🧭 **차분한 Coordinator** | 메인 창을 작업 범위 설정과 의사결정에 집중시키고, 병합된 Worktree 일괄 보관과 함께 **`#93`** 6개 프로젝트 동시 초기 화면 무저하(`booting` 상태 및 포커스 경합 방지)를 제공합니다. |
| 📋 **Coordinator 작업 목록 (`#39`)** | **`v3.0.0`** 반응형 C+D 워크벤치(좌측 레일 최대 `380px`, 2줄 말줄임, 캡슐 진행률, `26px` 접기), **`v3.1.0-rc.2`** View D 충돌 배너 줄 단위 Diff, **`v3.1.0-rc.3`** View D 다음 포커스 카드 및 View B/보관함 `내림차순/오름차순` 정렬, `tsk-NNN` 지연 로딩 및 동시 보관. |
| 🌿 **3-트랙 병렬 처리** | Worktree 코드 편집, 제로카피 읽기 전용 리서치, 교차 모델 리뷰를 실시간 실행 시간 추적 및 전용 기본값과 함께 병렬 실행합니다. |
| 🤖 **Antigravity + Codex + Claude Code** | Antigravity, **Codex CLI**, **Claude Code**(`#71`) 모드별 기본값과 **`v3.1.0-rc.2`** 모드별/전역 최종 모델 폴백(`#92`), 외부 세션 탐색 및 소프트 아카이브(`#32`, `#36`) 제공. |
| 📥 **대기 중인 결정 (Pending Decisions)** | 완료된 스레드가 자동 보고되며 빠른 버튼, 직접 지시 응답, 인라인 `thr-NNN` 원클릭 미리보기 하이퍼링크(복귀 스택 포함) 및 고속 조회(`#38`) 지원. |
| 👀 **Style 1 UI & 미리보기 (`#40`)** | Style 1 헤어라인(6종 스킨/19개 애니메이션), View D `0.00px` 정렬, **`v3.1.0-rc.2`** 3단 폭(`960px`/`1440px`/`Fill`) 및 SSR `uiPrefs`, **`v3.1.0-rc.3`** **`#94`** **할 일** 워크벤치(정밀 A 목록 / 정밀 D 간트, 외부 `.md` 마운트, `rev 41` / `13`종 `uiPrefs`), 진행률 바 View D 직행, `update_steps`, `/skills`. |
| 🧠 **계층형 프로젝트 메모리** | 엄격한 `thr-NNN` 격리, 슬림 인덱스, 온디맨드 토픽, AI 분할에 더해 **`#90`/`#91`/`#93`** `/api/state` 디스크 폭주 제거, `ListConversations` 싱글플라이트 및 백오프, `O(1)`/`O(K)` 및 `O(T + M)` 캐시, 비동기 경합 방지 적용. |
| 🔄 **마이그레이션, 가드 & 업데이터** | v1.x 무손실 업그레이드, 이중 설치 가드, 타임아웃 복구(`#38`), 프로세스 간 MCP 드리프트 및 재시작 지속 리로드 알림(`#41`), 1:1 영/중 Release Notes 를 지원합니다. |

## 핵심 워크플로

<p align="center">
  <img src="./assets/workflow-ko-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 핵심 워크플로" />
  <img src="./assets/workflow-ko-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 핵심 워크플로" />
</p>
<p align="center"><sub>사용자가 결정하면 Coordinator 가 Worktree, 읽기 전용, 리뷰 트랙으로 분배하고 결과가 보드로 돌아와 원클릭으로 처리됩니다.</sub></p>

## 빠른 시작

> 외부 의존성 없음. APT 플러그인 실행에는 네이티브 `node:sqlite` WAL(`apt.db`)을 위해 Node.js >= 22.13.0 이 필요하며, 훅 스크립트(`run-hook.{sh,cmd}`)에 `agy-node` 자동 폴백이 내장되어 `npm install` 이 필요하지 않습니다.

**방법 1: 원클릭 `npx` 설치 (권장)** — `~/.gemini/config/plugins/apt` 에 전체 `.git` 이력을 클론하여 내장 듀얼 채널 핫 업데이터를 완벽히 보존하며, 런타임 `node_modules` 를 전혀 설치하지 않습니다.

```bash
npx @agy-tools/apt                 # 안정 버전 설치 (기본 main 브랜치)
npx @agy-tools/apt --channel dev   # 프리릴리스 설치 (dev 브랜치)
npx @agy-tools/apt doctor          # 환경 진단 (git, Node >= 22.13.0 / agy-node, 이중 설치 가드)
npx @agy-tools/apt status          # 읽기 전용 상태 확인 (버전, 브랜치, updateChannel)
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
| **Customizations → Plugins** 에서 **APT** 를 활성화합니다. | 메인 채팅에 `/coord` 를 입력해 상시 Coordinator 로 고정합니다. | 우측 상단 사이드바의 **`+`** 를 눌러 실시간 상태, 미리보기, 결정 사항을 확인합니다. |

<details>
<summary><strong>v1.x 에서 v2.0.0 업그레이드 및 마이그레이션 안내</strong></summary>

1. **무설정 상태 마이그레이션**: APT `v2.0.0` 첫 실행 시 `lib/migration.mjs` 가 프로세스 간 원자적 잠금(`.apt-state-migration.lock`)을 획득해 `~/.gemini/antigravity/project-threads/` 의 영속 상태를 `~/.gemini/antigravity/apt/` 로 읽기 전용 복사합니다(`registry.json` 내 `codex-runs/` 및 `memories/` 경로를 재작성하고 파일 수/크기/JSON 무결성을 검증하며 기존 디렉터리는 읽기 전용 백업으로 보존).
2. **인플레이스 업그레이드 vs 클린 디렉터리 업그레이드**:
   - 기존 `~/.gemini/config/plugins/project-threads` 내부에서 `git pull` 을 실행하는 인플레이스 업그레이드는 오탐 충돌 경고 없이 깔끔하게 동작합니다(`legacy_dir_inplace`).
   - `~/.gemini/config/plugins/project-threads` 가 남아 있는 상태에서 `~/.gemini/config/plugins/apt` 로 새로 클론하면 이중 설치 가드가 헤더, 설정 카드, MCP 알림에 경고와 복사 가능한 수동 삭제 명령을 표시합니다(APT 는 플러그인 디렉터리를 자동으로 삭제하지 않습니다).
3. **기존 Coordinator 전환**: v1.x 에서 바인딩된 기존 Coordinator 는 `apt_coordinator` 변경을 안내하는 일회성 `[APT v2.0 Migration Notice]` 를 수신하며, Threads 패널에는 Coordinator 를 전환하거나(재바인딩 모달 내에서 원클릭으로 새 Coordinator 생성 및 전환 지원) 영구 해제할 수 있는 전환 배너가 표시됩니다.

</details>

<details>
<summary><strong>MCP 도구 및 기술 세부 정보</strong></summary>

### MCP 도구 (`apt_coordinator`, 9개 도구)

| 도구 | 용도 |
| --- | --- |
| `init_project_coordinator` | 현재 세션을 `[Coordinator]` 로 바인딩하고 수명 주기 훅을 연결하며 기본 병합/보관 규칙을 담은 슬림 인덱스 `.agents/rules/project-memory.md` 를 초기화합니다. |
| `dispatch_thread` | Antigravity `ConversationService`, 외부 `codex` CLI 또는 `claude` CLI(`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`)를 통해 격리된 백그라운드 스레드(`worktree` / `readonly` / `review`)를 실행하고 필요 시 Git Worktree 를 생성하며 일치하는 토픽 추천을 주입합니다. |
| `list_threads` | 현재 프로젝트 범위로 스코프된 활성/보관 스레드를 동기화해 나열하며 프로젝트별 `thr-NNN` ID, `runState`, 단계 진행률, Git 상태, 최신 요약을 표시합니다. |
| `get_thread_detail` | 프로젝트 로컬 `thr-NNN`(기존 `#N` 지원) 또는 대화 UUID 로 단일 스레드의 전체 메타데이터, Git 상태 및 요약을 새로고침하여 조회합니다. |
| `send_thread_message` | `[Coordinator]` 를 벗어나지 않고 기존 워커 스레드에 후속 지시 사항을 백그라운드로 전송합니다. |
| `archive_thread` | 스레드를 보관하고 깨끗하며 병합 완료된(`cherry-pick` 동등 커밋 포함) Git Worktree 및 브랜치를 안전하게 제거합니다. |
| `update_project_memory` | 2계층 공유 메모리를 읽기, 나열, 추가, 교체 또는 삭제합니다. 슬림 인덱스(`.agents/rules/project-memory.md`, `<= 60`줄)와 온디맨드 토픽 파일(`.agents/memory/<topic>.md`)을 관리하고 활성 Worktree 에 자동 동기화합니다. |
| `manage_decisions` | 1~3개의 빠른 버튼과 자유 텍스트 사용자 지시 응답(`custom_reply`)을 지원하는 고정된 **Pending Decisions** 를 등록(`add`), 조회(`list`), 해결(`resolve`) 또는 숨김(`dismiss`) 처리합니다. |
| `manage_tasks` | 프로젝트별로 격리된 Coordinator 작업(`tsk-NNN`)을 생성(`create`), 수정(`update`), 조회(`list`), 스레드 연결/해제(`link_thread` / `unlink_thread`), 완료(`complete`), 보관(`archive`)하고 작업 도시에 및 연결 문서(`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`)를 관리합니다. |

### 아키텍처 및 워크플로 메커니즘

- **프로토콜 `v20`, 원자적 마이그레이션 & 이중 설치 가드(`#33`)**: `PreInvocation` / `PreToolUse` / `Stop` 훅으로 보호됩니다. `lib/migration.mjs` 는 스테이징 검증, 손상 시 롤백, `loadRegistry()` / `codex-events.mjs` 런타임 자가 복구와 함께 `project-threads` 상태를 `apt` 로 프로세스 간 원자적 무손실 마이그레이션합니다. `lib/install-guard.mjs` 는 `~/.gemini/config/plugins/` 를 스캔하여 클린 단일 설치, 무해한 `legacy_dir_inplace`, 충돌하는 `dual_install` 사본을 자동 삭제 없이 구분하며, 기존 Coordinator 에는 일회성 `apt_coordinator` 알림과 닫을 수 있는 보드 전환 카드(`POST /api/migration_notice_dismiss`)를 제공합니다.
- **Coordinator 작업 목록 & 그룹화 보드(`#39`)**: 프로젝트 범위 `tsk-NNN` 작업 관리(`lib/tasks.mjs` 및 9번째 MCP 도구 `manage_tasks`)가 `create` / `update` / `list` / `link_thread` / `unlink_thread` / `complete` / `archive` 및 네이티브 `node:sqlite` WAL(`lib/db.mjs`) 기반 단일 트랜잭션 일관성을 제공합니다. Sidecar `API rev 41`(`coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp`, `thread_unarchive`, `model_fallback_settings`, `ui_prefs_persistence`, `task_todos_workbench` 포함 51개 기능 플래그)는 그룹/평면 보드 전환, 디스패치 서랍 `taskId` 연결, 작업 모달(다중 라벨 Chip 편집기 포함, `#76`), 상태 교차 상위 작업 라벨 풀 및 GitHub Issues 스타일 검색형 라벨 드롭다운(`label:`/`-label:`/`is:`/`task:` 한정자와 `+N` 칩 축약 지원) 기반 통합 보관 검색과 15/20건 단위 지연 로딩, 보관된 연결 스레드의 온디맨드 로드에 더해 **`Archive Task Only`** vs **`Archive Task & Threads (N)`** 이중 버튼 모달을 제공하며, Fail-Closed 실시간 `GetConversation` `runState` 사전 검증(동시성 상한 6 및 `archive_thread` `forceWorktree: false`)으로 병합된 깨끗한 Worktree 만 안전하게 정리하고 미병합/변경/실행 중 Worktree 는 보존합니다. 또한 **Task Dossier 서랍(`#49`)**(SQLite `v2` + `.agents/tasks/<localId>.md`)을 통해 개요/타임라인/연결 문서 3탭 보기, 대화형 로드맵 체크박스 및 안전한 저장소 내 Markdown 인라인 미리보기를 제공합니다. 또한 백그라운드 읽기 전용 side 세션 비동기 도시에 갱신(`#52`)은 낙관적 충돌 보호와 자동 무음 보관을 지원하여 메인 Coordinator 를 차단하지 않습니다. View D 대화형 할 일 편집 및 단일/다중 선택 `[BOARD_TODO_ADVANCE]` 추진(`#57`)은 낙관적 SHA/행 해시 충돌 복구와 함께 로드맵 항목을 토글/추가/편집/삭제하고 미완료 할 일을 Coordinator 에 바로 전달하며, 이중 계층 작업 도시에 자동 갱신(`#58`)은 마일스톤별 무토큰 멱등 타임라인 기록과 단일 트랜잭션 동시성 잠금/쿨다운/설정 기반 백그라운드 AI 자동 정리를 제공합니다. 또한 선택형 `requireReview` 설정(`#70`, 전역 기본 비활성 및 프로젝트별 3상태 재정의)으로 백그라운드/수동 갱신과 Coordinator 전체 업데이트(`update_dossier`)의 AI 도시에 초안을 임시 보관하고, View D 줄 단위 Diff 에서 인라인 이전 기준 확인을 거쳐 덮어쓰기 또는 폐기할 수 있으며 결정적 타임라인 기록은 차단 없이 자동 유지되며 충돌 배너와 Diff 에 `conflictSource` 출처(`#79`)를 명확히 표시합니다. View B 스레드 상세(`#54`)는 컨텍스트 창 링 및 9개 항목 세부 팝오버 / `tok/s`, 텍스트 선택 인용(`Ctrl+L` 및 네이티브 `item.textBlock`), 듀얼 엔진 첨부(`+` 메뉴의 명시적 클립보드 이미지 붙여넣기 및 파일 선택 업로드 타이밍 보강, 전체 화면 붙여넣기/드래그 앤 드롭과 웹/Office/BMP 오인식 필터링, Worktree 파일 및 View B 기능 플래그 자가 치유), Worktree 병합 요청 버튼, 파일 경로/줄 번호 점프, 보관 탭 통합 외부 세션(Codex & Claude Code) 하위 전환(`#73`) 및 접기 가능한 상단 작업/하단 스레드 레이아웃을 제공합니다. 이어서 `v2.4.0` 에서는 6종 SVG 스킨과 카드 전체 무드 연동이 적용된 `#goal-companion` 컴패니언, 입력창 인라인 원자 인용 칩, 결정 배지 클릭 시 다계층 자동 펼침 이동, 21개 통합 접기 컴포넌트와 모션 설정(`normal` / `soft` / `off`), Codex 비치명적 `item.error` 격리(`#55`) 및 Coordinator 압축 재주입 및 소스 직접 수정 가드레일(`#56`)을 더했으며, `v2.6.0` 에서는 `#goal-companion` 에 접기 가능한 미니 멀티트랙 목록을 갖춘 다중 작업 병렬 포커스를 추가하여 전역 경고 신호와 미연결 대기 결정을 유지한 채 활성 작업이나 미분류 스레드 트랙을 고정할 수 있습니다.
- **`v3.0.0` 전면 Style 1 헤어라인 시각 통일, 반응형 C+D 워크벤치 & View D 정렬(`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: 패널 전반의 카드, 중첩 블록, 평면 호버 행, 테두리 없는 고정폭 ID, 마이크로 알약, 세그먼트 트랙 및 입력 컨트롤을 Style 1 소프트 헤어라인 언어로 1:1 통일(라이트/다크 및 `statusTint` 켜짐/꺼짐 4가지 상태 대칭)하면서도 `#goal-companion` 6종 SVG 스킨, 미니 멀티트랙 목록 및 정확한 `19`개의 `infinite` 애니메이션(`transition: all` `0`개)을 100% 보존합니다. 워커 스레드 영역은 `ResizeObserver`(`>= 640px`) + CSS `@container pt-threads` 이중 구동의 단일 소스 반응형 C+D 레이아웃으로 업그레이드되어 `640px` 미만에서는 비어 있지 않은 상태 레인을, `640px` 이상에서는 전체 폭 통합 마스터-디테일 2열(좌측 레일 Scheme 1 `18px` 인바 텍스트 캡슐 진행률 `.pt-ctask-master-prog` 및 9–10개 항목 고정 높이 `min(640px, calc(100vh - 96px))`, 우측 페인 `활성 | 보관됨` 이중 탭 및 탭 행 우측 끝 온디맨드 `26px` 고스트 접기 아이콘 `dec-239`, 넓은 화면의 중복 일괄 접기 버튼 숨김)을 제공합니다. Task Dossier View D 는 공유 `scrollbar-gutter: stable` 을 통해 스크롤바 유무 간 `0.00px` 폭 정렬, 중립 세그먼트 슬라이더(`.pt-dossier-tabs`) 및 저소음 할 일 상호작용(사각 완료 체크와 점선 원형 일괄 추진 체크 구분, 차분한 드래그 핸들 및 호버/터치 시 노출 액션)을 갖추며, 라이브 요약, 메모리/Worktree, 보관/외부 세션 및 라벨 필터 팝오버 전반에 상단 페이드 `1px` 헤어라인 구분선을 적용했습니다.
- **`v3.1.0-rc.2` 6개 프로젝트 동시 초기 화면 무저하(`#93`), 전체 9종 `uiPrefs` SSR 영구 저장(`API rev 40` / `50` 기능 플래그), View D 충돌 배너 줄 단위 Diff & `v3.1.0` 메인라인(`#92` / `#90` / `#91`)**: `/_sidecar/get-conversation-metadata` 비동기 캐시 오버라이드로 이벤트 루프 블로킹을 제거하고, `ListConversations` 전역 교차 프로젝트 싱글플라이트 병합, `AbortSignal` 연결 끊김 처리 및 지수 백오프와 활성 스레드 0건 빠른 경로로 오판 저하를 차단했으며, 프론트엔드 `booting` 상태와 `focus` 선점 방지로 6개 프로젝트 동시 실행 시의 가짜 '미바인딩 Coordinator' 깜박임을 근본 해결했습니다(`#93`). 컴패니언 스킨, 3단 레이아웃 폭, 모션, 상태 색상, 그룹/평면, 3곳 접기 상태 및 설정 탭까지 전체 9종 UI 설정을 `settings.json.uiPrefs`에 고속 경로로 원자적 저장하고 SSR 첫 프레임 직출력(`pt-client-boot` + `<html data-*>`)과 기존 사용자용 `localStorage` 일회성 자동 마이그레이션을 제공해 새로고침이나 포트 변경 시에도 초기화되지 않습니다. 또한 `#70` 임시 보관 및 줄 단위 Diff 엔진(구 충돌 기록용 읽기 전용 폴백 포함)을 재활용해 View D 도시에 충돌 배너 내부에서 원클릭 줄 단위 Diff 비교 펼치기를 지원하며, `v3.1.0` 메인라인(`lib/fallback.mjs` 41파일 감시, 모드별 및 전역 최종 모델 폴백 `#92`, 7중 첫 턴 빠른 실패 가드, 단일 Worktree 재사용/롤백, 양방향 동시 실행 상호 배제, 단조 강화 보안/권한, `claude_ssh_secret_detected` Fail-Closed 차단, `.o2-fb-pill` 및 View B 배너; 고정 `960px` / 와이드 탄성 `1440px` / 전체 폭 `Fill` 및 최대 `380px` 좌측 레일/2줄 제목; `#goal-companion` View D 직행 및 인라인 `thr-NNN` 미리보기; `#90`/`#91` 성능/경합 가드)을 함께 제공합니다.
- **`v3.1.0-rc.3` 통합 「할 일」 워크벤치(`#94` / `API rev 41` / `51` 기능 플래그 `task_todos_workbench`), View D 업그레이드, 대칭 정렬 & 13키 `uiPrefs` 영구 저장**: 상단 바에 4번째 메인 탭 **「할 일」** 통합 워크벤치(**`정밀 A 실행 목록 | 정밀 D 단계/실측 시간 이중 모드 간트`**)를 추가하고, `GET /api/task_todos`, POST 전용 `POST /api/task_todos_action`, 작업 간 일괄 `[BOARD_TODO_ADVANCE]` 추진 및 `liveTaskRoadmapCache` + `scopeTodoSummaryCache` 기반 제로 I/O 저하 스냅샷의 `tasksDigest`/`#cnt-todos` 일관성을 보장합니다. 허용 목록에 등록된 워크스페이스 `.md` 및 `<appDataDir>/brain/<uuid>/*.md` 다중 섹션 외부 체크리스트(펜스 코드 블록 제외, 인라인 링크/`thr-NNN`/우선순위 알약 및 `Day 1..4` 하위 메모 파싱, 바이트 무손실 양방향 되쓰기)를 지원합니다. View D 단일 작업 도시에에 순수 Style 1 테두리 없는 **다음 포커스** 카드(`.pt-dossier-next-card`, 활성 `thr-NNN`/대기 `dec-NNN` 배지 및 통합 우선순위 표시)를 도입하고, View B 작업 상세 및 **보관됨** 메인 패널에 기본 내림차순 **`내림차순 | 오름차순`** 대칭 정렬 토글(좁은 화면 `.pt-arch-sort-mini` 및 누락/비정상 타임스탬프 하단 고정 포함)을 추가해 **13키 `settings.json.uiPrefs`** 재시작 간 SSR 영구 저장(`todoViewMode`, `todoGanttMode`, `detailArchivedSortOrder`, `archivedSortOrder`)으로 연동하면서 `theme.css`의 정확한 `19`개 `infinite` / `0`개 `transition: all` 및 10개 README 전체 `U+00B7` 및 유니코드 삼각/마름모 0건을 유지합니다.
- **모드 인식 보관, 일괄 정리 & 결정 관리**: 읽기 전용 및 Review 스레드는 보고 후 자율적으로 보관할 수 있습니다. Worktree 스레드는 사용자 승인 전까지 유지되며 `../.worktrees/<repo>/<thread-slug>` 아래의 깨끗한 Worktree 를 제거하기 전에 일반 병합과 `cherry-pick` 커밋을 모두 인식합니다. Coordinator 수준의 **`Archive Ready`** 헤더 버튼은 서버에서 깨끗하고 병합된 Worktree 를 재검증하고 `#pt-modal` 을 통해 구조화된 `[BOARD_ACTION]` 일괄 보관 요청을 전달하며, Archived 탭에는 실시간 개수가 표시되는 **`All / Pending Worktree`** 필터 알약 버튼이 추가되었습니다(Worktree 가 없는 보관 스레드에 대한 LS/Git 서브프로세스 오버헤드 제로). 명시적 결정 카드는 `send_coordinator`, `archive_thread`, `dismiss` 및 인라인 `custom_reply`(멱등 클레임, 감사 필드 `dismissReason` / `dismissSource` 및 해결 후 `merge_ready` 억제 포함)를 지원하며 자동 Worktree 힌트와 중복 제거됩니다. 보관된 Antigravity 워커 스레드가 복원 후 재실행되면(`#86`), `PreInvocation` / `Stop` Hook 및 12초 제한 `ListConversations` + 증분 `transcript.jsonl` 대조(스텝 증가 또는 실행 상태 기반 오복구 방지, 은퇴한 Coordinator 자동 이관, 정리된 Worktree 안전 처리)가 스레드를 자동 깨워 `[THREAD_COMPLETION_SYNC]` 콜백과 작업 도시에 동기화를 재전송하며, 보관 목록 / 작업 카드 / 상세 헤더에 POST 전용 **`복원`**(`POST /api/thread_unarchive`) 버튼을 제공합니다.
- **2계층 공유 프로젝트 메모리 & AI 분할**: `.agents/rules/project-memory.md` 를 간결한 슬림 인덱스(`<= 60`줄 / `~4KB`)로 유지하고 모듈 세부 내용은 디스패치 시 키워드로 매칭되는 온디맨드 `.agents/memory/<topic>.md` 파일에 보관합니다. 기존 단일 파일 메모리의 원클릭 무손실 마이그레이션(검증된 `legacy` 보관, 원자적 롤백 및 로컬 상태만 재설정됨을 명확히 안내하는 모달 포함), `legacy` 토픽 카드의 **`Split with AI`** 작업(`[LEGACY_TOPIC_SPLIT_REQUEST]` 로 의미별 토픽 분할 후 `legacy` 정리), 관리형 병합/보관 규칙 및 저장소별 파일 잠금을 지원합니다.
- **Fail-Closed 격리, 워치독 & `update_steps` 잠금 해제(`#40`)**: 실시간 `GetConversation` 메타데이터와 Git 저장소 루트로 스레드, 바인딩, 결정 및 메모리를 스코프 분리합니다(`get_thread_detail`, `send_thread_message`, `archive_thread` 는 `scope: "*"` 를 전달하지 않는 한 프로젝트 범위를 요구하며 프로젝트 로컬 `thr-NNN` 및 레거시 `#N` 조회는 해당 프로젝트로 엄격히 제한). 프로젝트별 논블로킹 백그라운드 워치독(`lib/watchdog.mjs`)이 스누즈, 쿨다운, 원자적 클레임 중복 제거를 적용해 중단된 실행, 장기 백그라운드 `run_command` 작업, 상태 불일치를 순찰합니다. `dispatch_thread` 와 후속 턴에서는 `SendUserCascadeMessage` 에 `customAgentSpec`(`AGENT_SURFACE_CLI`)과 구체적 `plannerConfig` 가드를 함께 전달해(LS 거부 시 fail-open 재시도) Coordinator 오염 없이 워커 전용으로 실시간 `update_steps` 체크리스트를 잠금 해제합니다.
- **3-모드 모델, 슬래시 스킬, 실행 시간 텔레메트리 & UI 성능(`#36`)**: 2단계 모델 패밀리 + 사고 강도 선택기가 스레드 중간 모델 전환 시 **"Next message uses ..."** 초안 배지와 원클릭 초기화를 표시하며, 통합 **`Extra High`** 정규화, 3개의 독립 모드 기본값(Worktree / Read-Only / Review), 일급 **`inherit` (Coordinator 팔로우)** 해석, 인라인 `/` 슬래시 명령 및 Skill 자동완성(`lib/slash-commands.mjs`, `#pt-slash-menu` 키 기반 인플레이스 선택으로 깜빡임 제거 및 `.is-kb-nav` 포인터 가로채기 억제, `[pt-skill-trigger]` 주입, 호스트 명령용 메인 창 전달 배너), 추가 RPC 없는 토큰/압축 표시 및 멀티턴 누적/실행 중 실시간 증가/보관 시 동결 실행 시간 텔레메트리를 제공합니다. Swarm 스타일 보드는 `--pt-*` 스코프 토큰, 구조화된 상태 칩과 카드 메타데이터, `ReadProject` 기반 실제 프로젝트명, 안정화된 `.chat-stream` / `.trace-box` 레이아웃, `beginBoardScrollPreserve` 기반 폴링 스크롤 유지 및 키 기반 인플레이스 DOM 조정(`#o2-overview-top` / `#o2-threads-list`), 작업 스레드 섹션 접기 토글(`#o2-overview-top` 라이브 유지 및 `localStorage` 저장), 15/20개 단위 보관 목록 지연 로딩과 `data-rel-ts` 인플레이스 상대 시간 갱신, 실시간 중지/취소 제어가 가능한 1:1 인라인 **`Preview`** 드로어, **`Open ↗`** 팝아웃, 설정 화면의 `자동 / 简体中文 / 繁體中文 / English` UI 언어 전환(제로 FOUC 하이드레이션 및 새로고침 없는 경합 방지 실시간 전환, 워커 스레드 대화 언어는 채팅 언어 유지, `#78`) 및 10개 언어 20종 라이트/다크 워크플로 SVG 를 완전 지원합니다.
- **독립 CLI 엔진(Codex CLI & Claude Code `#71`), 3모드 SSH Transport(`#72`, `#75`), 통합 설정 & 외부 세션 허브(`#27`, `#30`-`#32`, `#34`, `#36`, `#73`)**: Antigravity LS 외부의 격리된 Git Worktree(또는 읽기 전용/리뷰 범위)에서 로컬 `codex exec` / `codex exec resume` 및 **Claude Code CLI**(`claude -p --output-format stream-json --verbose` / `--resume`, `lib/engines/`)를 직접 실행합니다. Codex 경로는 Windows npm `codex.js` shim 을 정적으로 언래핑해 네이티브 `codex.exe`(`native-from-shim`)를 직접 연결하고 GUI 호스트보다 실제 CUI `node.exe` 를 우선합니다(60초 정렬 프로브 캐시). `lib/engines/codex-external-sessions.mjs`(`#32`) 및 `lib/engines/claude-external-sessions.mjs`(`#73`)가 통합 **외부 세션** 허브(`All | Codex | Claude` 필터 전환 및 SSH 모드 시 암묵적 원격 접속 없는 로컬 전용 스캔)를 구성하여 프로젝트 저장소 및 Worktree 범위로 엄격히 제한해 관리되지 않는 `~/.codex/sessions` 와 로컬 `~/.claude/projects` 를 탐색/미리보기하고 `codex resume` / `claude --resume` 복사를 제공하며, `lib/engines/codex-external-archives.mjs`(`#36`, `#73`)는 SQLite `apt.db`(`external_codex_archives` 테이블)에 엔진 접두 키로 프로젝트별 가역 소프트 아카이브를 저장하고(`~/.codex/` 및 `~/.claude/` 무수정) 인가 후 `stamp` 단락 및 현재 필터 기준 일괄 보관/복원을 지원합니다. Claude Code 경로는 프로브(`/api/claude_probe`, 로그인 상태, Windows Git Bash 검증, `~/.claude/settings.json` 모델), Worktree 권한 모드(`bypassPermissions` / `acceptEdits` / `auto`, 비-Worktree 및 `stdin_review` / `remote_mirror` 등 선택 불가 잠금 상태에서는 설정과 디스패치 서랍에서 블록 전체를 자동 숨김 처리하고 복귀 시 무손실 복원), 사고 강도(`xhigh` / `max` 포함), 하위 에이전트/이미지 첨부 및 캐시 쓰기/USD 비용 텔레메트리, `claude --resume` 복사를 지원하며, 여기에 3모드 OpenSSH Transport(`stdin_review` 디스크리스 diff/파일 패커 + 비밀/용량 사전 검사 + `POST /api/claude_ssh_preview` + 설정 저장/로드 시 암묵적 SSH 연결 금지 및 Worktree/이미지 차단; `lib/engines/claude-ssh-mirror.mjs` 의 `remote_mirror` 단방향 증분 Git bundle/패치 격리 스냅샷 동기화로 공유 마운트 및 호스트 `.git/` 쓰기 없이 읽기 전용/리뷰용 전체 저장소 `Read,Grep,Glob` 잠금 해제 및 제로 다이얼 드라이런 미리보기/Worktree/이미지 차단과 더불어 계층 A 합집합 미러 제외(`mirrorExcludePatterns` + 루트 `.aptmirrorignore`로 패키징/시크릿 검사 동시 제외) 및 계층 B 프로젝트 전용 정확 경로 시크릿 검사 예외(`secretScanExemptPaths`, `#80`, 민감 파일 차단 및 미리보기 고위험 경고 표시)와 로컬 `settings.json` 전용 `remote_mirror` 본문 시크릿 스캔 명시적 토글(`mirrorContentSecretScanMode`: `strict` / `off`, `#84`, `.aptmirrorignore` 읽기 금지, `.env`/개인키/바이너리/계층 A 제외 유지, `off` 시 clean OID 캐시 오염 방지 및 `stdin_review` 비영향), 로컬 전용 `mirrorWriteMode`(`off` / `review_patch` / `auto_apply`, `#82`, 통일 세그먼트 캡슐 및 쓰기 연동 힌트 적용) 기반 양방향 `remote_mirror` 코드 편집 및 `createWorktree: true` / `Edit` + `Write` & `acceptEdits` 잠금(`Bash` 금지) / 원격 `.git` 미사용 / `PT_PULL_V1` 로컬 Diff 회수 + View B Diff 검토/충돌 처리 UI(`GET /api/mirror_pullback_detail`, POST 전용 `POST /api/mirror_pullback_action`) 지원을 제공; 최장 프리픽스 `remote_workspace` 호스트-POSIX 경로 매핑 + 호스트별(per-host) `serialOnly` 409 동시성 가드 + `stdin_review` 후속 턴 초기 `reviewContext` 자동 재패킹 + 명시적 `POST /api/claude_probe`)를 추가하고 설정 화면의 상단 헤더와 빈틈없이 밀착되는 전체 너비 불투명 고정 탭 배경 가림막, 통일 세그먼트 캡슐 및 고대비 순수 슬라이더 스위치와 함께 모드별(`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` 원자적 저장(`codex.modeModels.*` / `claude.modeModels.*`), 오프라인 카탈로그 폴백, `worktree_removed` 격리 및 화이트리스트 `@openai/codex` 설치(`POST /api/codex_install`)를 통합합니다.
- **복원력 있는 폴링, 빠른 읽기 경로, 관측성 & 이중 언어 업데이터(`#38`)**: 고빈도 `/api/state` 페이로드를 경량화하고 7초 시간 예산 저하 스냅샷과 초기 `getWorkspaceUris` 타임아웃 복구 카드(**`Retry Now`**)를 제공하며, MCP `manage_decisions(list)` 는 로컬 동기 읽기 고속 경로(LS RPC 및 Git 실행 0회)를 사용하고 `sidecar.log` 에 느린 요청과 프로세스 진단을 기록합니다. 48 MB / 256 Transcript 및 CLI 이벤트(Codex/Claude 각 16 MB / 128) LRU 상한과 `node:sqlite` WAL `apt.db`(`lib/db.mjs`, `lib/sqlite-migration.mjs`) 기반 무손실 마이그레이션(기존 파일 락 및 `sync-claims/` 제거)을 결합하며, 안전한 **`stable`** / **`dev`** `--ff-only` 업데이트, `lib/updater.mjs` 1:1 영/중 GitHub Release Notes 표시(SemVer 하한 검증 및 `git_commit_fallback`), 41개 파일 `lib/version-drift.mjs` 모니터링, `<meta name="pt-client-boot">` 양방향 드리프트 감지, 그리고 `v2.1.1`(`#41`)의 프로세스 간 MCP 런타임 스냅샷(`runtime/mcp-<pid>.json`) 및 Sidecar 핫 리스타트 간 영속 `pending-reload.json` 리로드 알림에 더해, `#81` 에서 공식 `RefreshMcpServers` / `GetMcpServerStates` 기반 인앱 MCP 핫 리로드를 지원합니다(업데이트 후 자동 fail-open 재시작 및 배너/설정 원클릭 `POST /api/hot_reload`, 정확한 `pluginRoot` 매칭, `mcp-<pid>.inflight.json` 진행 중 도구 호출 보호, 제한된 스냅샷 폴링으로 전체 창 재로딩 불필요).

</details>

<details>
<summary><strong>Dev 채널, 프로젝트 구조 및 테스트</strong></summary>

### 개발 및 프리릴리스 채널 (`dev`)

깨끗한 Git 설치에서는 Sidecar **Settings → Version & Updates** 에서 **`stable`** 과 **`dev`** 간 전환이 가능하며, CLI 나 Git 을 직접 사용할 수도 있습니다:

```bash
# dev 채널 원클릭 설치
npx @agy-tools/apt --channel dev

# 또는 dev 브랜치 직접 클론
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# 또는 기존 설치를 dev 로 전환
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### 프로젝트 구조

```text
apt/
├── plugin.json                             # Antigravity 2.0 플러그인 매니페스트
├── mcp_config.json                         # Coordinator MCP 서버 등록 설정
├── hooks.json                              # PreInvocation / PreToolUse / Stop 수명 주기 훅
├── assets/
│   ├── logo.svg                            # 벡터 플러그인 & 저장소 로고
│   └── workflow-*.svg                      # 라이트/다크 테마 지원 전체 10개 언어 20종 3-트랙 워크플로 다이어그램
├── rules/AGENTS.md                         # 상시 Coordinator & Worktree 격리 규칙
├── skills/coord/SKILL.md                   # /coord 스킬 워크플로 지침
├── mcp/server.mjs                          # Stdio MCP 서버 (apt-coordinator, 9개 도구, 드리프트 & 충돌 알림)
├── scripts/
│   ├── hook-handler.mjs                    # 완료 추출, 중복 제거, 마이그레이션 알림 & v20 갱신
│   └── run-hook.{sh,cmd}                   # 크로스 플랫폼 훅 실행 래퍼
├── lib/
│   ├── db.mjs                              # 네이티브 node:sqlite WAL 스키마, 준비된 쿼리, 트랜잭션, CAS 및 성능 통계
│   ├── engines/
│   │   ├── index.mjs                       # 실행 엔진 레지스트리, 기능 플래그 & 정규화
│   │   ├── antigravity-engine.mjs          # Antigravity LS 스레드 실행 어댑터
│   │   ├── claude-client.mjs               # Claude CLI 비동기 프로브, Git Bash 검증, 인증 상태 & 설정 해석
│   │   ├── claude-engine.mjs               # Claude Code CLI stream-json 실행/재개, 권한 모드 & 비용 추적
│   │   ├── claude-events.mjs               # Claude stream-json 파서, 16MB LRU 캐시 & 경로 자가 복구
│   │   ├── claude-external-sessions.mjs    # 외부 ~/.claude/projects 의 범위 제한 로컬 읽기 전용 탐색 & 미리보기
│   │   ├── claude-ssh-mirror.mjs           # SSH remote_mirror 단방향 증분 bundle 동기화, 제로 다이얼 드라이런 & 스냅샷 GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # PT_PULL_V1 무-.git 제어 Diff 회수, 보안/CAS 가드 & 로컬 Worktree 원자 적용
│   │   ├── claude-ssh-packer.mjs           # 디스크리스 stdin_review diff/파일 패커, 크기 및 비밀 검사
│   │   ├── claude-ssh.mjs                  # OpenSSH 인자 생성기, POSIX 경로 매핑, 원격 PID 종료 & 프로브
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume 러너, PID 추적 & 라벨 포맷팅
│   │   ├── codex-client.mjs                # 제로 코스트 환경 프로브, 오프라인 카탈로그, 인증 & 안전한 npm 설치
│   │   ├── codex-events.mjs                # JSONL 이벤트 스트림 파서, 16MB LRU 캐시 & 경로 자가 복구
│   │   ├── codex-external-archives.mjs     # 외부 Codex 및 Claude 세션의 프로젝트별 가역 로컬 소프트 아카이브 저장소
│   │   └── codex-external-sessions.mjs     # 외부 ~/.codex/sessions 의 범위 제한 읽기 전용 탐색 & 미리보기
│   ├── fallback.mjs                        # 2단계 모드별 & 전역 최종 모델/엔진 폴백 엔진 (#92)
│   ├── install-guard.mjs                   # 이중 설치 감지기 & 복사 가능한 수동 삭제 안내
│   ├── ls-client.mjs                       # 로컬 ConversationService 클라이언트 & apt 상태 디렉터리 해석
│   ├── memory.mjs                          # 2계층 슬림 인덱스, 온디맨드 토픽, 잠금 & 무손실 마이그레이션
│   ├── migration.mjs                       # 프로세스 간 원자적 무손실 상태 마이그레이션 (project-threads -> apt)
│   ├── model-format.mjs                    # 2단계 모델 카탈로그, 사고 강도 포맷팅 & inherit 해석
│   ├── slash-commands.mjs                  # 인라인 / 명령 & Skill 탐색, 카탈로그 캐시 & 트리거 빌더
│   ├── sqlite-migration.mjs                # 기존 JSON -> apt.db WAL 원자적 무손실 업그레이드 및 백업 검증
│   ├── store.mjs                           # 범위 격리 레지스트리, thr-NNN 시퀀스, 결정, 실행 시간 & 일괄 작업
│   ├── tasks.mjs                           # 범위 격리 Coordinator 작업 목록(tsk-NNN), 스레드 연결 & SQLite 1:N 소유권
│   ├── transcript.mjs                      # Transcript 파서, 48MB LRU 캐시, 비동기 작업/단계 & 실행 시간 텔레메트리
│   ├── updater.mjs                         # 듀얼 채널 업데이트 확인 & 안전한 fast-forward 로컬 업데이터
│   ├── version-drift.mjs                   # 41개 파일 시작 지문, 프로세스 간 MCP 드리프트 및 영속 리로드 감지기
│   └── watchdog.mjs                        # 프로젝트별 논블로킹 백그라운드 순찰 & 중단 복구
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 매니페스트 (APT)
│   ├── package.json
│   ├── main.mjs                            # 로컬 API 서버 (rev 41), 컴팩트 상태, Claude 진단 & 재바인딩 라우트
│   ├── index.html                          # Swarm 스타일 APT 보드, 충돌/마이그레이션 배너, 설정 & 미리보기
│   ├── theme.css                           # --pt-* 스코프 디자인 토큰 (라이트 & 다크 테마)
│   └── app.js                              # 실시간 폴링, 슬래시 메뉴, 초안 모델, Codex/Claude & 전환 UI
└── tests/*.test.mjs                        # 무의존 Node.js 테스트 스위트
```

### 테스트

```bash
node --test tests/*.test.mjs
```

</details>

---

커뮤니티: [LINUX DO](https://linux.do) | 라이선스: [MIT License](./LICENSE)
