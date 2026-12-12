<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Используйте один чат Coordinator в <strong>Antigravity 2.0 Desktop</strong>, чтобы делить задачи, запускать агентов параллельно и собирать вопросы, требующие вашего решения.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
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

52-секундная демо-запись с озвучкой: Coordinator распределяет задачи, потоки работают в изолированных Worktree, а вы принимаете решения на панели.

https://github.com/user-attachments/assets/5243b595-7299-4b1f-8a35-586024f5140c

## 7 ключевых возможностей 3.x

| Возможность | Что делает |
| --- | --- |
| 🧭 **Coordinator и декомпозиция задач (основа)** | Закрепите основной чат как Coordinator командой `/coord`. Он делит работу и запускает субагентов в фоне: правки кода идут в изолированных Git Worktree, а исследование и ревью — в режиме только чтения. После завершения вы подтверждаете слияние. |
| 🧠 **Общие правила проекта** | Coordinator сохраняет договорённости и прошлые ошибки в общей памяти: короткий постоянно загруженный индекс и тематические файлы по запросу. Новые потоки сразу получают эти правила и меньше догадываются наугад. |
| 📥 **Ожидающие решения** | Вопросы, требующие вашего ответа (блокеры, слияния, архивирование), собраны наверху панели — у каждого 1–3 быстрые кнопки или свободный текстовый ответ. |
| 📁 **Досье задачи** | У каждой задачи (`tsk-NNN`) есть досье со списком связанных потоков, хронологией и документами. ИИ может обновлять его в фоне, с необязательным построчным просмотром Diff перед сохранением. |
| ✅ **Список дел (Todos)** | Вкладка Todos собирает пункты по всем задачам в виде списка или диаграммы Ганта, отслеживает этапы и фактическое время и синхронизируется в обе стороны с досье и внешними чек-листами `.md`. |
| ✨ **Удобный интерфейс** | Макет подстраивается под широкие и узкие панели. Цитируйте выделенный текст, прикрепляйте изображения, ищите и сортируйте архив, меняйте язык и сохраняйте настройки вида между перезапусками. |
| 🤖 **Поддержка сторонних моделей** | Запускайте потоки через Antigravity, Codex CLI или Claude Code; Claude Code также работает на удалённой машине по SSH. Задавайте модели по умолчанию для каждого типа потоков с автоматическим переключением на резервную модель при недоступности. |

## Основной рабочий процесс

<p align="center">
  <img src="./assets/workflow-ru-light.svg#gh-light-mode-only" width="100%" alt="Основной рабочий процесс APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-ru-dark.svg#gh-dark-mode-only" width="100%" alt="Основной рабочий процесс APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Решаете вы. Coordinator запускает потоки для кода, чтения и ревью, а результаты возвращаются на панель для действия в один клик.</sub></p>

## Быстрый старт

> `npm install` не требуется. Нужен Node.js >= 22.13.0 (встроенный `node:sqlite`); если системный Node устарел, хуки автоматически переключатся на `agy-node`.

**Вариант 1: установка через `npx` (рекомендуется)** — Клонирует репозиторий в `~/.gemini/config/plugins/apt`, после чего обновления можно проверять и устанавливать прямо в Настройках панели.

```bash
npx @agy-tools/apt                 # Стабильный канал (ветка main)
npx @agy-tools/apt --channel dev   # Предрелизный канал (ветка dev)
npx @agy-tools/apt doctor          # Диагностика (git / Node / проверка повторной установки)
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

### Инструменты MCP Coordinator (`apt_coordinator`, 9 инструментов)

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

### Основной протокол, матрица возможностей и безопасность

- **Протокол и хранение**: основан на хуках `v20` (`PreInvocation` / `PreToolUse` / `Stop`) и нативном `node:sqlite` WAL (`apt.db`), обеспечивает Fail-Closed изоляцию `thr-NNN` / `tsk-NNN`, SSR-сохранение 13 настроек `uiPrefs` между перезапусками (`ui_prefs_persistence`), ИИ-разделение памяти, атомарную миграцию `v1.x -> v2.0.0` и защиту от двойной установки (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Рабочая область и контракт API (`API rev 41` / `51` возможность)**: `sidecars/threads/main.mjs` публикует `51` флаг `SERVER_CAPABILITIES`, охватывая задачи и метки (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), досье и одобрение Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), общую вкладку Todos (`task_todos_workbench`), управление тредами и автопробуждение (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), язык и откат (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`), а также внешние движки и SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`).
- **Мультидвижок, трёхрежимный OpenSSH и внешние сессии**: запускает **Antigravity** (`update_steps` и автопробуждение), **Codex CLI** и **Claude Code**, объединяя **Внешние сессии** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) для локального обзора только для чтения и мягкого архивирования `~/.codex/sessions` и `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) предоставляет бездисковую упаковку `stdin_review` (`claude-ssh-packer.mjs` с автопереупаковкой `reviewContext` при продолжении и сериализацией по хосту), инкрементальное удалённое зеркалирование `remote_mirror` (`claude-ssh-mirror.mjs` с фильтрами Уровня A `mirrorExcludePatterns` + `.aptmirrorignore`, исключениями Уровня B `secretScanExemptPaths`, переключателем `mirrorContentSecretScanMode` и контролируемым переносом правок обратно) и сопоставление путей `remote_workspace`.
- **Контроль дрейфа и горячая перезагрузка**: `lib/version-drift.mjs` отслеживает `41` ключевой файл для межпроцессной сверки снимков MCP, сохранения уведомлений и перезагрузки MCP внутри приложения (`hot_reload_mcp`).

### Эволюция 3.x и ранних версий

- **v3.1.x**: агрегированная вкладка Todos (Список / Гант и внешняя синхронизация `.md`), SSR-сохранение 13 `uiPrefs`, порежимный и глобальный откат моделей, холодный старт 6 проектов без деградации и построчный Diff конфликтов во View D.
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
├── mcp/server.mjs                          # Stdio MCP-сервер (apt_coordinator, 9 инструментов)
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
│   ├── slash-commands.mjs                  # Поиск inline-команд / и навыков Skill
│   ├── sqlite-migration.mjs                # Беспотерная миграция JSON -> apt.db WAL
│   ├── store.mjs                           # Изолированный реестр, thr-NNN, решения и uiPrefs
│   ├── tasks.mjs                           # Задачи (tsk-NNN), досье и синхронизация Todos
│   ├── transcript.mjs                      # Парсер журналов, кэш LRU и длительность
│   ├── updater.mjs                         # Проверка двух каналов, hot reload и апдейтер
│   ├── version-drift.mjs                   # Отпечатки 41 файла и межпроцессный дрейф
│   └── watchdog.mjs                        # Неблокирующий фоновый сторож по проекту
├── sidecars/threads/
│   ├── sidecar.json                        # Манифест Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Локальный API-сервер (rev 41, 51 возможность)
│   ├── index.html                          # Панель APT, досье, вкладка Todos и настройки
│   ├── theme.css                           # Переменные стиля --pt-* (светлая и тёмная темы)
│   └── app.js                              # Живой опрос, 13 uiPrefs, 3 движка и UI-состояние
└── tests/*.test.mjs                        # Набор тестов Node.js без зависимостей
```

### Тестирование

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Сообщество: [LINUX DO](https://linux.do) | Лицензия: [MIT License](./LICENSE)
