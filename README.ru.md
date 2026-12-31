<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Мультиагентная среда параллельной разработки для <strong>Antigravity 2.0 Desktop</strong>: декомпозируйте задачи из единого чата Coordinator, оркестрируйте фоновые потоки и централизуйте ожидающие решения.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
    <img src="https://img.shields.io/badge/dependencies-без%20зависимостей%20(Node.js%20ESM)-34D399?style=flat-square" alt="Без зависимостей" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <strong>Русский</strong>
  </p>
</div>

---

## Обзорное видео

52-секундная демо-запись с озвучкой: Coordinator декомпозирует и распределяет задачи, рабочие потоки выполняются в изолированных Git Worktree, а ожидающие решения собираются на боковой панели.

https://github.com/user-attachments/assets/5243b595-7299-4b1f-8a35-586024f5140c

## Ключевые возможности

| Модуль | Основной механизм |
| --- | --- |
| 🧭 **Coordinator и оркестрация потоков** | Закрепляет постоянного Coordinator через `/coord` для асинхронного запуска трёх типов потоков: правка кода в изолированном Git Worktree, диагностика только для чтения и код-ревью; результаты возвращаются для подтверждения слияния. |
| 🧠 **База знаний и синхронизация правил** | Поддерживает двухуровневую общую память (постоянный индекс и тематические файлы по запросу), автоматически извлекая и передавая правила проекта в потоки для ограничения контекста и снижения галлюцинаций. |
| 📥 **Панель решений** | Собирает блокеры, подтверждения слияния и запросы архивирования, требующие участия человека, с быстрыми действиями и полем для произвольного ответа. |
| 📁 **Управление досье задач** | Автоматически ведёт по каждой задаче (`tsk-NNN`) связанные потоки, ленту выполнения и документы, поддерживая фоновое инкрементальное обновление и построчный Diff при конфликтах или режиме проверки. |
| ✅ **Управление списком дел и прогрессом (Todos)** | Объединяет задачи в видах Список и диаграмма Ганта (этапы / фактическая шкала времени) с двусторонней синхронизацией без потерь с досье и внешними чек-листами `.md`. |
| ✨ **Боковая панель и взаимодействие** | Адаптируется между широким разделённым видом и узкой боковой панелью; поддерживает цитирование выделением, вложения изображений, поиск и двустороннюю сортировку архива, смену языка и локальное сохранение настроек. |
| 🤖 **Мультидвижок и сторонние модели** | Объединяет Antigravity, Codex CLI и Claude Code (локально и удалённо по SSH), с маршрутизацией по умолчанию по типу потока и автоматическим переключением на резервную модель при недоступности. |

## Архитектура и рабочий процесс

<p align="center">
  <img src="./assets/workflow-ru-light.svg#gh-light-mode-only" width="100%" alt="Архитектура и рабочий процесс APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-ru-dark.svg#gh-dark-mode-only" width="100%" alt="Архитектура и рабочий процесс APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Coordinator декомпозирует задачи, синхронизирует базу знаний и оркестрирует три параллельных потока; результаты и ожидающие решения выводятся на панель для проверки.</sub></p>

## Быстрый старт

> Ноль зависимостей времени выполнения (`npm install` не требуется). Требуется Node.js >= 22.13.0 (встроенный `node:sqlite`); если системный Node устарел, хуки автоматически переключатся на `agy-node`.

**Вариант 1: установка через `npx` (рекомендуется)** — Клонирует плагин в `~/.gemini/config/plugins/apt` со встроенной проверкой и установкой обновлений со страницы Настроек панели.

```bash
npx @agy-tools/apt                 # Стабильный канал (ветка main)
npx @agy-tools/apt --channel dev   # Предрелизный канал (ветка dev)
npx @agy-tools/apt doctor          # Диагностика среды (git, Node, проверка дублирующей установки)
npx @agy-tools/apt status          # Версия, ветка и канал обновлений
```

<details>
<summary><strong>Вариант 2: ручной <code>git clone</code></strong></summary>

```bash
# macOS / Linux (стабильная ветка main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (стабильная ветка main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ Включите плагин | 2️⃣ Закрепите Coordinator | 3️⃣ Откройте панель |
| :---: | :---: | :---: |
| Включите **APT** в **Customizations → Plugins**. | Введите `/coord` в основном чате для закрепления Coordinator. | Нажмите **`+`** в правом верхнем углу для статуса, досье и задач. |

<details>
<summary><strong>Технический справочник и контракты протокола (для разработчиков)</strong></summary>

### Инструменты MCP Coordinator (`apt_coordinator`, 10 инструментов)

| Инструмент | Назначение |
| --- | --- |
| `init_project_coordinator` | Привязывает текущую сессию как `[Coordinator]`, подключает хуки жизненного цикла и инициализирует индекс `.agents/rules/project-memory.md`. |
| `dispatch_thread` | Запускает изолированный фоновый тред (`worktree` / `readonly` / `review`) через Antigravity, `codex` или `claude` CLI с опциональной изоляцией Git Worktree. |
| `list_threads` | Синхронизирует и выводит активные и архивные треды проекта с ID `thr-NNN`, `runState`, прогрессом шагов, статусом Git и последней сводкой. |
| `get_thread_detail` | Обновляет и возвращает метаданные, статус Git и сводку отдельного треда по локальному `thr-NNN` (поддерживается `#N`) или UUID беседы. |
| `send_thread_message` | Отправляет уточняющую инструкцию существующему рабочему треду в фоне без выхода из `[Coordinator]`. |
| `archive_thread` | Архивирует тред и безопасно удаляет чистые и слитые (включая эквивалент `cherry-pick`) Git Worktree и ветку. |
| `update_project_memory` | Управляет двухуровневой памятью (`.agents/rules/project-memory.md` `<= 60` строк и `.agents/memory/<topic>.md`), автоматически синхронизируя активные Worktree. |
| `manage_decisions` | Регистрирует, выводит, закрывает или скрывает закреплённые **Ожидающие решения** с быстрыми кнопками и произвольными ответами (`custom_reply`). |
| `manage_tasks` | Создаёт, обновляет, связывает треды, завершает и архивирует задачи проекта (`tsk-NNN`), поддерживая досье и привязанные документы. |
| `manage_task_todos` | Выполняет построчный CRUD (`list` / `insert` / `update` / `delete` / `batch`) над Markdown-пунктами задач по стабильным ключам. |

### Основной протокол, матрица возможностей и безопасность

- **Протокол и хранение**: основан на хуках `v20` (`PreInvocation` / `PreToolUse` / `Stop`, `DIRECTIVE_VERSION = 28`) и нативном `node:sqlite` WAL (`apt.db`), обеспечивает Fail-Closed изоляцию `thr-NNN` / `tsk-NNN`, SSR-сохранение 14 настроек `uiPrefs` между перезапусками (`ui_prefs_persistence`), ИИ-разделение и уборку памяти в один клик (`memory_tidy`), атомарную миграцию `v1.x -> v2.0.0` и защиту от двойной установки (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Рабочая область и контракт API (`API rev 52` / `63` возможности)**: `sidecars/threads/main.mjs` публикует `63` флага `SERVER_CAPABILITIES`, охватывая задачи и метки (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), досье и одобрение Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), общую вкладку Todos (`task_todos_workbench`), управление тредами и автопробуждение (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), язык, уборку памяти, внешние промпты, навыки, обновление и откат (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`, `memory_tidy`, `update_dismiss_and_fallback`, `detached_bundle_update`, `controlled_sidecar_restart`, `prompt_mounts`, `prompt_mounts_model_filter`, `skills_panel`, `skills_manage`), а также внешние движки и SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `remote_access_gateway`, `remote_access_tailscale_serve`, `remote_access_streaming_and_attachments`, `remote_access_client_diagnostics`).
- **Мультидвижок, трёхрежимный OpenSSH и внешние сессии**: запускает **Antigravity** (`update_steps` и автопробуждение), **Codex CLI** и **Claude Code**, объединяя **Внешние сессии** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) для локального обзора только для чтения и мягкого архивирования `~/.codex/sessions` и `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) предоставляет бездисковую упаковку `stdin_review` (`claude-ssh-packer.mjs` с автопереупаковкой `reviewContext` при продолжении и сериализацией по хосту), инкрементальное удалённое зеркалирование `remote_mirror` (`claude-ssh-mirror.mjs` с фильтрами Уровня A `mirrorExcludePatterns` + `.aptmirrorignore`, исключениями Уровня B `secretScanExemptPaths`, переключателем `mirrorContentSecretScanMode` и контролируемым переносом правок обратно) и сопоставление путей `remote_workspace`.
- **Контроль дрейфа и горячая перезагрузка**: `lib/version-drift.mjs` отслеживает `65` ключевых файлов для межпроцессной сверки снимков MCP, сохранения уведомлений и перезагрузки MCP внутри приложения (`hot_reload_mcp`).

### Эволюция 3.x и ранних версий

- **v3.2.0-rc.2** (предрелиз `dev`): модуль управления навыками Фаза 1 и 2 (`tsk-102` / `tsk-104`, `skills_panel`, `skills_manage`) с 3-й подвкладкой «Skills» в Библиотеке, безопасным сканированием нескольких каталогов и Windows Junction, метками видимости 3 движков, синхронизацией `.agents/.claude/.codex/skills` в Worktree, лёгким мостом в панели запуска, импортом внешних папок (безопасное копирование в проект / глобальная копия или Junction с защитой от самоциклов), атомарным переключением без потерь через `.disabled`, безопасным удалением только самой ссылки для symlink/Junction, защитой только для чтения `403` для `builtin`/`plugin`, синхронизацией кэша меню `/` и удалённой блокировкой `403` (`REMOTE_BLOCKED_ROUTES`); двойной защитный барьер для сторонних локальных агрегирующих MCP-серверов (например, `agy-fast`) с перехватом инструментов записи/выполнения в `PreToolUse` для Coordinator и read-only тредов обновления досье и обязательным указанием абсолютного пути `cwd` Worktree в промптах и `rules/AGENTS.md`; а также `API rev 52` (`63` возможности / `65` отслеживаемых файлов).
- **v3.2.0-rc.1** (предрелиз `dev`): подключение внешних промптов с фильтрацией по шаблонам моделей и оценкой пикового числа токенов за один ход по моделям и ролям (`tsk-100`, `prompt_mounts`, `prompt_mounts_model_filter`), ИИ-уборка тонкого индекса и тем памяти в один клик (`tsk-099`, `memory_tidy`, `DIRECTIVE_VERSION = 28`), адаптер прокси для обновлений, резервный путь 403/429, политика скрытия, автономный воркер `.bundle.gz` и управляемый перезапуск Sidecar (`tsk-096`), инструмент MCP `manage_task_todos` (10 инструментов) и структурированное слияние Delta Rebase-on-Latest (`#97`), синхронизация трека компаньона (`tsk-094`), изменение ширины левой колонки Ганта и 14 настроек `uiPrefs` (`tsk-095`), усиление `atomic-fs` на Windows, правки узкой вёрстки iOS APTRemote и `API rev 50` (`61` возможность / `64` отслеживаемых файла).
- **v3.1.0**: встроенный опциональный модуль удалённого доступа (`#95`: нулевые накладные расходы по умолчанию, ленивая загрузка `lib/remote/*`, безопасный автохостинг Tailscale Serve, вложения 12 МБ, потоковая отдача 206 Fail-Closed, асинхронный уровневый gzip, экономия трафика 99.86% через `sinceStamp`, отправка обезличенных диагностических логов и нативный клиент iOS 26 Liquid Glass), агрегированная вкладка Todos (`#94`: Список / Гант и двусторонняя синхронизация без потерь с внешними `.md`), мультипроектный старт без ложной непривязанности и SSR-сохранение 13 `uiPrefs` (`#93`), построчный Diff конфликтов во View D, порежимный и глобальный откат моделей (`#92`), оптимизация конкурентности и памяти (`#90`/`#91`), `API rev 45` (`55` возможностей / `55` отслеживаемых файлов) и обновление 10 README с 20 SVG-схемами.
- **v3.0.0**: единое оформление панелей и карточек, адаптивная область C+D (узкие дорожки / широкая двухпанельная раскладка) и выравнивание макета досье задачи.
- **v2.x & v1.x**: протокол `v20`, 9 инструментов `apt_coordinator`, SQLite WAL `apt.db`, многоуровневая память, поддержка Codex / Claude и SSH, а также миграция без потерь `v1.x -> v2.0.0` (прежний каталог сохранён только для чтения).

</details>

<details>
<summary><strong>Канал Dev, структура проекта и тестирование</strong></summary>

### Канал разработки (`dev`)

В чистых Git-установках переключайтесь между **`stable`** и **`dev`** в **Настройки → Версия и обновления** либо через CLI / Git:

```bash
npx @agy-tools/apt --channel dev
# Или переведите существующую установку на ветку dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Структура проекта

```text
apt/
├── plugin.json                             # Манифест плагина Antigravity 2.0
├── mcp_config.json                         # Регистрация MCP-сервера Coordinator
├── hooks.json                              # Хуки PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Векторный логотип
│   └── workflow-*.svg                      # 20 светлых/тёмных SVG-схем для всех 10 языков
├── rules/AGENTS.md                         # Постоянные правила Coordinator и Worktree
├── skills/coord/SKILL.md                   # Инструкции навыка /coord
├── mcp/server.mjs                          # Stdio MCP-сервер (apt_coordinator, 10 инструментов)
├── scripts/
│   ├── hook-handler.mjs                    # Извлечение итогов, дедупликация и синхронизация v20
│   └── run-hook.{sh,cmd}                   # Кроссплатформенные обёртки запуска хуков
├── lib/
│   ├── db.mjs                              # Нативная схема node:sqlite WAL и блокировка транзакций
│   ├── engines/
│   │   ├── index.mjs                       # Реестр движков и флаги возможностей
│   │   ├── antigravity-engine.mjs          # Адаптер выполнения Antigravity LS
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # Локальный обзор только для чтения ~/.claude/projects
│   │   ├── claude-ssh.mjs                  # Построитель OpenSSH, маппинг путей и ручной зонд
│   │   ├── claude-ssh-packer.mjs           # Бездисковый упаковщик stdin_review
│   │   ├── claude-ssh-mirror.mjs           # Инкрементальная синхронизация remote_mirror и GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Контролируемый откат PT_PULL_V1 и атомарное применение
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # Двухфазное переключение на резервную модель по режимам и глобально
│   ├── install-guard.mjs                   # Детектор двойной установки и памятка удаления
│   ├── ls-client.mjs                       # Локальный клиент ConversationService
│   ├── memory.mjs                          # Тонкий индекс, темы по запросу и блокировки
│   ├── migration.mjs                       # Атомарная межпроцессная миграция v1.x -> v2.0.0
│   ├── model-format.mjs                    # Двухуровневый каталог моделей, effort и inherit
│   ├── remote/                             # Опциональный удалённый шлюз, Tailscale, 206-поток и диагностика
│   ├── slash-commands.mjs                  # Поиск inline-команд / и навыков Skill
│   ├── sqlite-migration.mjs                # Беспотерная миграция JSON -> apt.db WAL
│   ├── store.mjs                           # Изолированный реестр, thr-NNN, решения и uiPrefs
│   ├── tasks.mjs                           # Задачи (tsk-NNN), досье и синхронизация Todos
│   ├── transcript.mjs                      # Парсер журналов, кэш LRU и длительность
│   ├── prompts.mjs                         # Внешние промпты, фильтры моделей и пиковые токены
│   ├── release-bundle.mjs                  # Упаковка и проверка офлайн-бандла .bundle.gz
│   ├── skills.mjs                          # Сканирование навыков, импорт, .disabled и безопасное удаление
│   ├── task-todos.mjs                      # Единый построчный CRUD Markdown-задач по ключам
│   ├── updater.mjs                         # Проверка двух каналов, hot reload и апдейтер
│   ├── update-worker.mjs                   # Изолированный воркер офлайн-обновления
│   ├── version-drift.mjs                   # Отпечатки 65 файлов и межпроцессный дрейф
│   └── watchdog.mjs                        # Неблокирующий фоновый сторож по проекту
├── sidecars/threads/
│   ├── sidecar.json                        # Манифест Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Локальный API-сервер (rev 52, 63 возможности)
│   ├── index.html                          # Панель APT, досье, вкладка Todos и настройки
│   ├── theme.css                           # Переменные стиля --pt-* (светлая и тёмная темы)
│   ├── app.js                              # Живой опрос, 14 uiPrefs, 3 движка и UI-состояние
│   └── remote/                             # Сопряжение, оболочка и preload-shim без inline-скриптов
├── ios/APTRemote/                          # Нативный клиент SwiftUI iOS 26 Liquid Glass
└── tests/*.test.mjs                        # Набор тестов Node.js без зависимостей
```

### Тестирование

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Сообщество: [LINUX DO](https://linux.do) | Лицензия: [MIT License](./LICENSE)
