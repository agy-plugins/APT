<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    주의력을 보호하고 <strong>Antigravity 2.0 Desktop</strong> 에서 병렬 AI 개발을 차분하고 질서 있게 유지하세요.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v2.0.1-38BDF8?style=flat-square" alt="Version v2.0.1" />
    <img src="https://img.shields.io/badge/dependencies-무의존%20(Node.js%20ESM)-34D399?style=flat-square" alt="무의존" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <strong>한국어</strong> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## 주요 기능

| 기능 | 제공 가치 |
| --- | --- |
| 🧭 **차분한 Coordinator** | 메인 창을 작업 범위 설정과 의사결정에 집중시키고, 병합된 깨끗한 Worktree 를 원클릭으로 일괄 보관합니다. |
| 🌿 **3-트랙 병렬 처리** | Worktree 코드 편집, 제로카피 읽기 전용 리서치, 교차 모델 리뷰를 실시간 실행 시간 추적 및 전용 기본값과 함께 병렬 실행합니다. |
| 🤖 **Antigravity + Codex CLI** | 모드별 기본값, 오프라인 카탈로그 폴백, 인라인 미리보기, 외부 CLI 세션 모니터링(`#32`)을 통해 Antigravity 또는 외부 **Codex CLI** 에서 작업을 실행합니다. |
| 📥 **대기 중인 결정 (Pending Decisions)** | 완료된 스레드가 자동으로 보고를 반환하며, 빠른 버튼이나 직접 입력한 사용자 지시로 즉시 처리할 수 있습니다. |
| 👀 **인라인 미리보기 & / 스킬** | 워치독이 중단을 감시하는 동안 실시간 단계를 점검하고 `/skills` 와 명령을 실행하며, 실행을 중지하거나 다음 메시지 초안 표시와 함께 모델을 전환할 수 있습니다. |
| 🧠 **계층형 프로젝트 메모리** | 엄격한 프로젝트별 `thr-NNN` 격리, 슬림 인덱스, 온디맨드 토픽, 레거시 메모리의 원클릭 AI 분할을 제공합니다. |
| 🔄 **원자적 마이그레이션 & 이중 설치 가드** | v1.x(`project-threads` -> `apt`) 무손실 프로세스 간 업그레이드, 이중 설치 충돌 가드, 원클릭 새 Coordinator 생성/전환 및 리로드 드리프트 배너(`#33`, `#35`)를 지원합니다. |

## 핵심 워크플로

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="APT (Antigravity Project Threads) 핵심 워크플로" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="APT (Antigravity Project Threads) 핵심 워크플로" />
</p>
<p align="center"><sub>사용자가 결정하면 Coordinator 가 Worktree, 읽기 전용, 리뷰 트랙으로 분배하고 결과가 보드로 돌아와 원클릭으로 처리됩니다.</sub></p>

## 빠른 시작

> 외부 의존성 없음. Antigravity 2.0 내장 Node.js ESM 런타임에서 기본 실행되며 `npm install` 이 필요하지 않습니다.

```bash
# macOS / Linux (안정 main 브랜치)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (안정 main 브랜치)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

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
| `dispatch_thread` | Antigravity `ConversationService` 또는 외부 `codex` CLI(`engine`, `reasoningEffort`, `sandboxMode`)를 통해 격리된 백그라운드 스레드(`worktree` / `readonly` / `review`)를 실행하고 필요 시 Git Worktree 를 생성하며 일치하는 토픽 추천을 주입합니다. |
| `list_threads` | 현재 프로젝트 범위로 스코프된 활성/보관 스레드를 동기화해 나열하며 프로젝트별 `thr-NNN` ID, `runState`, 단계 진행률, Git 상태, 최신 요약을 표시합니다. |
| `get_thread_detail` | 프로젝트 로컬 `thr-NNN`(기존 `#N` 지원) 또는 대화 UUID 로 단일 스레드의 전체 메타데이터, Git 상태 및 요약을 새로고침하여 조회합니다. |
| `send_thread_message` | `[Coordinator]` 를 벗어나지 않고 기존 워커 스레드에 후속 지시 사항을 백그라운드로 전송합니다. |
| `archive_thread` | 스레드를 보관하고 깨끗하며 병합 완료된(`cherry-pick` 동등 커밋 포함) Git Worktree 및 브랜치를 안전하게 제거합니다. |
| `update_project_memory` | 2계층 공유 메모리를 읽기, 나열, 추가, 교체 또는 삭제합니다. 슬림 인덱스(`.agents/rules/project-memory.md`, `<= 60`줄)와 온디맨드 토픽 파일(`.agents/memory/<topic>.md`)을 관리하고 활성 Worktree 에 자동 동기화합니다. |
| `manage_decisions` | 1~3개의 빠른 버튼과 자유 텍스트 사용자 지시 응답(`custom_reply`)을 지원하는 고정된 **Pending Decisions** 를 등록(`add`), 조회(`list`), 해결(`resolve`) 또는 숨김(`dismiss`) 처리합니다. |
| `manage_tasks` | 프로젝트별로 격리된 Coordinator 작업(`tsk-NNN`)을 생성(`create`), 수정(`update`), 조회(`list`), 스레드 연결/해제(`link_thread` / `unlink_thread`), 완료(`complete`) 또는 보관(`archive`)하며 활성 및 보관 스레드를 함께 집계합니다. |

### 아키텍처 및 워크플로 메커니즘

- **프로토콜 `v20`, 원자적 마이그레이션 & 이중 설치 가드(`#33`)**: `PreInvocation` / `PreToolUse` / `Stop` 훅으로 보호됩니다. `lib/migration.mjs` 는 스테이징 검증, 손상 시 롤백, `loadRegistry()` / `codex-events.mjs` 런타임 자가 복구와 함께 `project-threads` 상태를 `apt` 로 프로세스 간 원자적 무손실 마이그레이션합니다. `lib/install-guard.mjs` 는 `~/.gemini/config/plugins/` 를 스캔하여 클린 단일 설치, 무해한 `legacy_dir_inplace`, 충돌하는 `dual_install` 사본을 자동 삭제 없이 구분하며, 기존 Coordinator 에는 일회성 `apt_coordinator` 알림과 닫을 수 있는 보드 전환 카드(`POST /api/migration_notice_dismiss`)를 제공합니다.
- **모드 인식 보관, 일괄 정리 & 결정 관리**: 읽기 전용 및 Review 스레드는 보고 후 자율적으로 보관할 수 있습니다. Worktree 스레드는 사용자 승인 전까지 유지되며 `../.worktrees/<repo>/<thread-slug>` 아래의 깨끗한 Worktree 를 제거하기 전에 일반 병합과 `cherry-pick` 커밋을 모두 인식합니다. Coordinator 수준의 **`Archive Ready`** 헤더 버튼은 서버에서 깨끗하고 병합된 Worktree 를 재검증하고 `#pt-modal` 을 통해 구조화된 `[BOARD_ACTION]` 일괄 보관 요청을 전달하며, Archived 탭에는 실시간 개수가 표시되는 **`All / Pending Worktree`** 필터 알약 버튼이 추가되었습니다(Worktree 가 없는 보관 스레드에 대한 LS/Git 서브프로세스 오버헤드 제로). 명시적 결정 카드는 `send_coordinator`, `archive_thread`, `dismiss` 및 인라인 `custom_reply`(멱등 클레임 및 해결 후 `merge_ready` 억제 포함)를 지원하며 자동 Worktree 힌트와 중복 제거됩니다.
- **2계층 공유 프로젝트 메모리 & AI 분할**: `.agents/rules/project-memory.md` 를 간결한 슬림 인덱스(`<= 60`줄 / `~4KB`)로 유지하고 모듈 세부 내용은 디스패치 시 키워드로 매칭되는 온디맨드 `.agents/memory/<topic>.md` 파일에 보관합니다. 기존 단일 파일 메모리의 원클릭 무손실 마이그레이션(검증된 `legacy` 보관, 원자적 롤백 및 로컬 상태만 재설정됨을 명확히 안내하는 모달 포함), `legacy` 토픽 카드의 **`Split with AI`** 작업(`[LEGACY_TOPIC_SPLIT_REQUEST]` 로 의미별 토픽 분할 후 `legacy` 정리), 관리형 병합/보관 규칙 및 저장소별 파일 잠금을 지원합니다.
- **Fail-Closed 격리, 워치독 & 선행 실시간 단계**: 실시간 `GetConversation` 메타데이터와 Git 저장소 루트로 스레드, 바인딩, 결정 및 메모리를 스코프 분리합니다(`get_thread_detail`, `send_thread_message`, `archive_thread` 는 `scope: "*"` 를 전달하지 않는 한 프로젝트 범위를 요구하며 프로젝트 로컬 `thr-NNN` 및 레거시 `#N` 조회는 해당 프로젝트로 엄격히 제한). 프로젝트별 논블로킹 백그라운드 워치독(`lib/watchdog.mjs`)이 스누즈, 쿨다운, 원자적 클레임 중복 제거를 적용해 중단된 실행, 장기 백그라운드 `run_command` 작업, 상태 불일치를 순찰하며, 워커 프롬프트는 첫 턴 병렬 `update_steps` 단계 체크리스트 안내를 전면에 배치해 실시간 진행률 추적을 명확히 합니다.
- **3-모드 모델, 슬래시 스킬, 실행 시간 텔레메트리 & 네이티브 미리보기**: 2단계 모델 패밀리 + 사고 강도 선택기가 스레드 중간 모델 전환 시 **"Next message uses ..."** 초안 배지와 원클릭 초기화를 표시하며, 통합 **`Extra High`** 정규화, 3개의 독립 모드 기본값(Worktree / Read-Only / Review), 일급 **`inherit` (Coordinator 팔로우)** 해석, 인라인 `/` 슬래시 명령 및 Skill 자동완성(`lib/slash-commands.mjs`, `[pt-skill-trigger]` 주입, 호스트 명령용 메인 창 전달 배너), 추가 RPC 없는 토큰/압축 표시 및 멀티턴 누적/실행 중 실시간 증가/보관 시 동결 실행 시간 텔레메트리를 제공합니다. Swarm 스타일 보드는 `--pt-*` 스코프 토큰, 구조화된 상태 칩과 카드 메타데이터, `ReadProject` 기반 실제 프로젝트명, 안정화된 `.chat-stream` / `.trace-box` 레이아웃, 실시간 중지/취소 제어가 가능한 1:1 인라인 **`Preview`** 드로어, **`Open ↗`** 팝아웃 및 `English / 简体中文 / 繁體中文` 자동 로케일 동기화를 지원합니다.
- **독립 Codex CLI 엔진, 통합 설정 & 외부 세션(`#27`, `#30`, `#31`, `#32`, `#34`)**: Antigravity LS 외부의 격리된 Git Worktree(또는 읽기 전용/리뷰 범위)에서 로컬 `codex exec` / `codex exec resume`(`lib/engines/`)을 직접 실행하며, Windows npm `codex.js` shim 을 정적으로 언래핑해 네이티브 `codex.exe`(`native-from-shim`)를 직접 연결하고 GUI 호스트보다 실제 CUI `node.exe` 를 우선합니다(60초 정렬 프로브 캐시). `lib/engines/codex-external-sessions.mjs`(`#32`)는 프로젝트 저장소 및 Worktree 범위로 엄격히 제한해 관리되지 않는 외부 네이티브 `~/.codex/sessions` 를 안전하게 탐색하며 읽기 전용 미리보기와 복사 가능한 `codex resume` 힌트를 제공합니다. 모드별(`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` 원자적 저장(`codex.modeModels.*`), 오프라인 카탈로그 폴백(`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`), `worktree_removed` 격리, `danger-full-access` 확인 및 화이트리스트 `@openai/codex` 설치(`POST /api/codex_install`)를 통합합니다.
- **컴팩트 폴링, 메모리 상한 & 버전 드리프트 리로드 가드**: 고빈도 `/api/state` 페이로드에서 무거운 `taskPrompt` / 보관 목록 / 메모리 본문을 생략하고(온디맨드 조회 및 지연 UI 렌더링), 48 MB + 256개 항목 Transcript LRU 캐시, 16 MB + 128개 항목 Codex 이벤트 LRU 캐시, 자동 `sync-claims/` 정리를 적용합니다. 또한 안전한 듀얼 채널 **`stable`**(`origin/main` / `vX.Y.Z`) / **`dev`**(`origin/dev` 프리릴리스) 업데이트(`--ff-only`, `git reset --hard` 금지)와 30개 파일 `lib/version-drift.mjs` 모니터링 및 `<meta name="pt-client-boot">` 양방향 리로드 드리프트 감지를 결합하여 지속적인 보드 리로드 배너와 중복 제거된 MCP 리로드 알림을 표시합니다.

</details>

<details>
<summary><strong>Dev 채널, 프로젝트 구조 및 테스트</strong></summary>

### 개발 및 프리릴리스 채널 (`dev`)

깨끗한 Git 설치에서는 Sidecar **Settings → Version & Updates** 에서 **`stable`** 과 **`dev`** 간 전환이 가능하며, Git 을 직접 사용할 수도 있습니다:

```bash
# dev 브랜치 직접 클론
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
│   └── workflow-*.svg                      # 라이트/다크 테마 지원 3개 국어 3-트랙 워크플로 다이어그램
├── rules/AGENTS.md                         # 상시 Coordinator & Worktree 격리 규칙
├── skills/coord/SKILL.md                   # /coord 스킬 워크플로 지침
├── mcp/server.mjs                          # Stdio MCP 서버 (apt-coordinator, 9개 도구, 드리프트 & 충돌 알림)
├── scripts/
│   ├── hook-handler.mjs                    # 완료 추출, 중복 제거, 마이그레이션 알림 & v20 갱신
│   └── run-hook.{sh,cmd}                   # 크로스 플랫폼 훅 실행 래퍼
├── lib/
│   ├── engines/
│   │   ├── index.mjs                       # 실행 엔진 레지스트리, 기능 플래그 & 정규화
│   │   ├── antigravity-engine.mjs          # Antigravity LS 스레드 실행 어댑터
│   │   ├── codex-engine.mjs                # Codex CLI exec/resume 러너, PID 추적 & 라벨 포맷팅
│   │   ├── codex-client.mjs                # 제로 코스트 환경 프로브, 오프라인 카탈로그, 인증 & 안전한 npm 설치
│   │   ├── codex-events.mjs                # JSONL 이벤트 스트림 파서, 16MB LRU 캐시 & 경로 자가 복구
│   │   └── codex-external-sessions.mjs     # 외부 ~/.codex/sessions 의 범위 제한 읽기 전용 탐색 & 미리보기
│   ├── install-guard.mjs                   # 이중 설치 감지기 & 복사 가능한 수동 삭제 안내
│   ├── ls-client.mjs                       # 로컬 ConversationService 클라이언트 & apt 상태 디렉터리 해석
│   ├── memory.mjs                          # 2계층 슬림 인덱스, 온디맨드 토픽, 잠금 & 무손실 마이그레이션
│   ├── migration.mjs                       # 프로세스 간 원자적 무손실 상태 마이그레이션 (project-threads -> apt)
│   ├── model-format.mjs                    # 2단계 모델 카탈로그, 사고 강도 포맷팅 & inherit 해석
│   ├── slash-commands.mjs                  # 인라인 / 명령 & Skill 탐색, 카탈로그 캐시 & 트리거 빌더
│   ├── store.mjs                           # 범위 격리 레지스트리, thr-NNN 시퀀스, 결정, 실행 시간 & 일괄 작업
│   ├── tasks.mjs                           # 범위 격리 Coordinator 작업 목록(tsk-NNN), 스레드 연결 & 툼스톤 병합
│   ├── transcript.mjs                      # Transcript 파서, 48MB LRU 캐시, 비동기 작업/단계 & 실행 시간 텔레메트리
│   ├── updater.mjs                         # 듀얼 채널 업데이트 확인 & 안전한 fast-forward 로컬 업데이터
│   ├── version-drift.mjs                   # 30개 파일 시작 지문 & 버전 드리프트 리로드 감지기
│   └── watchdog.mjs                        # 프로젝트별 논블로킹 백그라운드 순찰 & 중단 복구
├── sidecars/threads/
│   ├── sidecar.json                        # Auxiliary Pane Sidecar 매니페스트 (APT)
│   ├── package.json
│   ├── main.mjs                            # 로컬 API 서버 (rev 18), 컴팩트 상태, 설치 가드 & 재바인딩 라우트
│   ├── index.html                          # Swarm 스타일 APT 보드, 충돌/마이그레이션 배너, 설정 & 미리보기
│   ├── theme.css                           # --pt-* 스코프 디자인 토큰 (라이트 & 다크 테마)
│   └── app.js                              # 실시간 폴링, 슬래시 메뉴, 초안 모델, Codex & 마이그레이션 전환 UI
└── tests/*.test.mjs                        # 무의존 Node.js 테스트 스위트
```

### 테스트

```bash
node --test tests/*.test.mjs
```

</details>

---

커뮤니티: [LINUX DO](https://linux.do) | 라이선스: [MIT License](./LICENSE) © 2026 [ShawnJim](https://github.com/ShawnJim)
