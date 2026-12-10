<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Берегите своё внимание и поддерживайте спокойную, упорядоченную параллельную ИИ-разработку в <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v2.8.0--rc.4-38BDF8?style=flat-square" alt="Version v2.8.0-rc.4" />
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

Посмотрите 52-секундную озвученную демонстрацию распределения задач через Coordinator, изоляции Worktree и работы с ожидающими решениями.

https://github.com/user-attachments/assets/5243b595-7299-4b1f-8a35-586024f5140c

## Ключевые возможности

| Возможность | Что вы получаете |
| --- | --- |
| 🧭 **Спокойный Coordinator** | Основное окно сфокусировано на постановке задач и принятии решений, с пакетным архивированием готовых Worktree в один клик. |
| 📋 **Задачи Coordinator (`#39`)** | Группируйте активные и архивные потоки по `tsk-NNN` со сгруппированным/плоским видом, ленивой загрузкой и двойным архивированием задачи+потоков. |
| 🌿 **3-трековый параллелизм** | Правки в Worktree, исследования только для чтения без копирования и кросс-модельные ревью с учётом длительности в реальном времени и отдельными настройками по умолчанию. |
| 🤖 **Antigravity + Codex + Claude Code** | Запускайте задачи в Antigravity, внешнем **Codex CLI** или **Claude Code CLI** (`#71`) с профилями по режимам, внешними сессиями и обратимым локальным soft-archive (`#32`, `#36`). |
| 📥 **Ожидающие решения** | Завершённые потоки автоматически возвращают отчёт; реагируйте быстрыми кнопками, произвольными инструкциями и быстрым синхронным чтением (`#38`). |
| 👀 **Предпросмотр и шаги (`#40`)** | Открывайте `update_steps`, управляйте `/skills` без мерцания, сохраняйте прокрутку при опросе, сворачивайте списки и листайте архивы частями. |
| 🧠 **Многоуровневая память проекта** | Строгая изоляция `thr-NNN` на проект с тонким индексом, тематическими файлами по запросу и разбиением устаревшей памяти с помощью ИИ в один клик. |
| 🔄 **Миграция, защита и апдейтер** | Беспотерный переход v1.x, защита от двойной установки, восстановление таймаута (`#38`), межпроцессный дрейф MCP и сохранение перезагрузки (`#41`), англо-китайские Release Notes 1:1. |

## Основной рабочий процесс

<p align="center">
  <img src="./assets/workflow-ru-light.svg#gh-light-mode-only" width="100%" alt="Основной рабочий процесс APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-ru-dark.svg#gh-dark-mode-only" width="100%" alt="Основной рабочий процесс APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Вы принимаете решения, Coordinator распределяет задачи по трекам Worktree, Только чтение и Ревью, а результаты возвращаются на панель для действия в один клик.</sub></p>

## Быстрый старт

> Ноль внешних зависимостей — для работы плагина APT требуется Node.js >= 22.13.0 для нативного `node:sqlite` WAL (`apt.db`) с автооткатом `agy-node` в хуках (`run-hook.{sh,cmd}`), без `npm install`.

**Вариант 1: установка в один клик через `npx` (рекомендуется)** — клонирует полную историю `.git` в `~/.gemini/config/plugins/apt`, полностью сохраняя встроенное двухканальное горячее обновление без каких-либо `node_modules` в рантайме.

```bash
npx @agy-tools/apt                 # Стабильный канал (ветка main по умолчанию)
npx @agy-tools/apt --channel dev   # Предрелизный канал (ветка dev)
npx @agy-tools/apt doctor          # Диагностика (git, Node >= 22.13.0 / agy-node, защита)
npx @agy-tools/apt status          # Статус только для чтения (версия, ветка, updateChannel)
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
| Включите **APT** в разделе **Customizations → Plugins**. | Введите `/coord` в основном чате, чтобы закрепить постоянный Coordinator. | Нажмите **`+`** на верхней правой боковой панели для просмотра статуса, предпросмотра и решений. |

<details>
<summary><strong>Руководство по обновлению и миграции с v1.x на v2.0.0</strong></summary>

1. **Миграция состояния без настройки**: При первом запуске APT `v2.0.0` модуль `lib/migration.mjs` захватывает межпроцессную атомарную блокировку (`.apt-state-migration.lock`) и копирует сохранённое состояние в режиме только чтения из `~/.gemini/antigravity/project-threads/` в `~/.gemini/antigravity/apt/` (перезаписывая пути `codex-runs/` и `memories/` внутри `registry.json`, проверяя число файлов, размеры и целостность JSON, оставляя старый каталог нетронутым как резервную копию только для чтения).
2. **Обновление на месте vs чистая установка в новый каталог**:
   - Выполнение `git pull` внутри существующего `~/.gemini/config/plugins/project-threads` работает чисто без ложных предупреждений о конфликте (`legacy_dir_inplace`).
   - Если вы клонируете заново в `~/.gemini/config/plugins/apt`, пока `~/.gemini/config/plugins/project-threads` ещё существует, защита от двойной установки предупредит в шапке, карточке настроек и уведомлениях MCP, предоставив копируемую команду ручного удаления (APT никогда не удаляет каталоги плагинов автоматически).
3. **Переход со старого Coordinator**: Существующие Coordinator, привязанные в v1.x, получают однократное уведомление `[APT v2.0 Migration Notice]` о переименовании в `apt_coordinator`, а на панели Threads отображается скрываемый баннер для переключения Coordinator (включая создание и переключение нового Coordinator в один клик прямо из модального окна перепривязки) или его окончательного скрытия.

</details>

<details>
<summary><strong>Инструменты MCP и технические детали</strong></summary>

### Инструменты MCP (`apt_coordinator`, 9 инструментов)

| Инструмент | Назначение |
| --- | --- |
| `init_project_coordinator` | Привязывает текущую сессию как `[Coordinator]`, подключает хуки жизненного цикла и инициализирует тонкий индекс `.agents/rules/project-memory.md` с правилами слияния и архивирования по умолчанию. |
| `dispatch_thread` | Запускает изолированный фоновый поток (`worktree` / `readonly` / `review`) через Antigravity `ConversationService`, внешний `codex` CLI или `claude` CLI (`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`), при необходимости создавая Git Worktree и добавляя рекомендации подходящих тем. |
| `list_threads` | Синхронизирует и перечисляет активные или архивированные потоки текущего проекта с проектными идентификаторами `thr-NNN`, статусом `runState`, прогрессом шагов, состоянием Git и последней сводкой. |
| `get_thread_detail` | Обновляет и возвращает полные метаданные, состояние Git и сводку для одного потока по локальному проектному `thr-NNN` (поддерживается старый формат `#N`) или UUID диалога. |
| `send_thread_message` | Отправляет дополнительную инструкцию в существующий рабочий поток в фоне, не покидая `[Coordinator]`. |
| `archive_thread` | Архивирует поток и безопасно удаляет его чистый, уже влитый (включая эквивалентные коммиты `cherry-pick`) Git Worktree и ветку. |
| `update_project_memory` | Читает, перечисляет, дополняет, заменяет или удаляет двухуровневую общую память: тонкий индекс (`.agents/rules/project-memory.md`, `<= 60` строк) и тематические файлы по запросу (`.agents/memory/<topic>.md`), автоматически синхронизируя активные Worktree. |
| `manage_decisions` | Регистрирует (`add`), выводит (`list`), закрывает (`resolve`) или скрывает (`dismiss`) закреплённые карточки **Pending Decisions** с поддержкой 1–3 быстрых кнопок и произвольного текстового ответа (`custom_reply`). |
| `manage_tasks` | Создаёт (`create`), обновляет (`update`), выводит (`list`), привязывает/отвязывает потоки (`link_thread` / `unlink_thread`), завершает (`complete`), архивирует (`archive`) и управляет досье задач и связанными документами (`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`) для изолированных по проекту задач Coordinator (`tsk-NNN`). |

### Архитектура и механика работы

- **Протокол `v20`, атомарная миграция и защита от двойной установки (`#33`)**: Защищено хуками `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` выполняет межпроцессную атомарную беспотерную миграцию состояния `project-threads` в `apt` со staging-проверкой, откатом при повреждении и самовосстановлением во время выполнения в `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` сканирует `~/.gemini/config/plugins/`, различая чистую одиночную установку, безопасный `legacy_dir_inplace` и конфликтующие копии `dual_install` без автоматического удаления файлов, а старые Coordinator получают однократное уведомление `apt_coordinator` и скрываемую карточку перехода (`POST /api/migration_notice_dismiss`).
- **Задачи Coordinator и групповая панель (`#39`)**: Изолированное по проекту управление задачами `tsk-NNN` (`lib/tasks.mjs` и 9-й инструмент MCP `manage_tasks`) поддерживает `create`, `update`, `list`, `link_thread` / `unlink_thread`, `complete` и `archive` с транзакционной согласованностью `node:sqlite` WAL (`lib/db.mjs`). `API rev 38` Sidecar (`48` возможностей включая `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp` и `thread_unarchive`) добавляет сгруппированный/плоский виды, привязку `taskId` при запуске, модальные окна задач (с chip-редактором тегов, `#76`), единый поиск в Архиве по сквозному пулу тегов с выпадающим списком с поиском в стиле GitHub Issues (квалификаторы `label:`/`-label:`/`is:`/`task:` и сокращение `+N`) и ленивой подгрузкой порциями 15/20, ленивую подгрузку архивных связанных потоков и модальное окно архивирования с двумя кнопками (**`Archive Task Only`** vs **`Archive Task & Threads (N)`**) на базе fail-closed проверки живого `runState` через `GetConversation` (ограниченный параллелизм и `archive_thread` `forceWorktree: false`) для безопасной очистки чистых влитых Worktree при сохранении грязных, невлитых или активных. Выдвижная панель **Task Dossier** (`#49`, SQLite `v2` + `.agents/tasks/<localId>.md`) добавляет 3 вкладки (Обзор / Хронология / Документы), интерактивные чекбоксы дорожной карты и безопасный встроенный предпросмотр Markdown в пределах рабочего пространства. Фоновое асинхронное обновление досье через read-only side-сессию (`#52`) автоматически сохраняет изменения с оптимистичной защитой от конфликтов и тихим архивированием без блокировки основного Coordinator. Интерактивное редактирование задач в View D и одиночное/множественное продвижение `[BOARD_TODO_ADVANCE]` (`#57`) позволяют переключать, добавлять, редактировать и удалять пункты плана с оптимистичным восстановлением конфликтов по SHA/хэшу строки и отправкой задач напрямую Coordinator, а двухуровневое автообновление досье (`#58`) сочетает детерминированную запись вех без токенов с фоновым ИИ-обновлением под однотранзакционной блокировкой проекта, защитой от рекурсии и глобальными/проектными настройками. Необязательный переключатель `requireReview` (`#70`, отключен по умолчанию глобально с 3 состояниями на проект) сохраняет черновики ИИ от фоновых/ручных обновлений и полных обновлений Coordinator (`update_dossier`) для построчного просмотра Diff и явного подтверждения перезаписи или отклонения (со встроенным подтверждением устаревшей базы) во View D без блокировки детерминированной хронологии с указанием источника `conflictSource` в уведомлениях и diff (`#79`). Паритет View B (`#54`) добавляет кольцо контекстного окна с разбивкой по 9 группам и `tok/s`, плавающие цитаты по выделению (`Ctrl+L` / нативный `item.textBlock`), вложения для обоих движков (меню `+`, вставка, drag-and-drop, файлы Worktree), кнопку запроса слияния Worktree, кликабельные ссылки путь/строка и объединённую подвкладку Внешних сессий (Codex и Claude Code) в Архиве (`#73`) со сворачиваемым списком. В релиз `v2.4.0` также вошли виджет настроения `#goal-companion` с 6 SVG-скинами и полной атмосферой карточки Coordinator, встроенные атомарные токены цитат, многоуровневое авторазворачивание по бейджам решений, 21 унифицированный сворачиваемый элемент с настройкой анимации (`normal` / `soft` / `off`), изоляция нефатальных `item.error` Codex (`#55`) и повторная инъекция после сжатия плюс защита от прямого редактирования кода Coordinator (`#56`), а в `v2.6.0` добавлена многозадачная параллельная фокусировка со сворачиваемым мини-списком треков в `#goal-companion`, позволяющая закреплять любую активную задачу или несвязанный трек потока с сохранением глобальных оповещений и непривязанных ожидающих решений.
- **Архивирование по режимам, пакетная очистка и решения**: Потоки только для чтения и Review могут архивироваться автономно после отчёта; потоки Worktree остаются открытыми до приёмки пользователем и распознают как обычные merge, так и `cherry-pick` коммиты перед удалением чистых Worktree в `../.worktrees/<repo>/<thread-slug>`. Кнопка **`Archive Ready`** в шапке Coordinator повторно проверяет на сервере чистые влитые Worktree и отправляет структурированный запрос `[BOARD_ACTION]` на пакетное архивирование через `#pt-modal`, а на вкладке «Архивированные» добавлен фильтр **`All / Pending Worktree`** со счётчиками в реальном времени (нулевые накладные расходы LS/Git-подпроцессов для архивных потоков). Явные карточки решений поддерживают `send_coordinator`, `archive_thread`, `dismiss` и встроенный `custom_reply` (с идемпотентным захватом, аудитом `dismissReason` / `dismissSource` и подавлением `merge_ready` после решения), с дедупликацией относительно автоматических подсказок Worktree. При восстановлении и перезапуске архивного рабочего потока Antigravity (`#86`) хуки `PreInvocation` / `Stop` и двухэтапная сверка раз в 12с через `ListConversations` + инкрементальный `transcript.jsonl` (защита от ложного воскрешения по росту шагов или активному состоянию, авто-миграция с вышедшего из работы Coordinator и безопасная обработка удалённого Worktree) автоматически возвращают его в активный список, доставляют `[THREAD_COMPLETION_SYNC]` и обновляют досье задачи, а для ручного возврата доступна кнопка **«Восстановить»** (строго `POST /api/thread_unarchive`).
- **Двухуровневая общая память проекта и ИИ-разбиение**: Сохраняет `.agents/rules/project-memory.md` в виде краткого тонкого индекса (`<= 60` строк / `~4KB`), а детали модулей выносит в файлы `.agents/memory/<topic>.md` по запросу, подбираемые по ключевым словам при запуске. Поддерживает беспотерную миграцию устаревшей плоской памяти в один клик (сохраняя проверенный архив `legacy` с атомарным откатом и модальным уточнением, что сбрасывается только локальное состояние), действие **`Split with AI`** на карточках темы `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) для семантического разбиения и очистки `legacy`, управляемые правила merge/архивирования и файловые блокировки на уровне репозитория.
- **Fail-Closed изоляция, Watchdog и разблокировка `update_steps` (`#40`)**: Разделяет потоки, привязки, решения и память по актуальным метаданным `GetConversation` и корню Git-репозитория (`get_thread_detail`, `send_thread_message` и `archive_thread` требуют проектной области, если не передан `scope: "*"`; поиск по проектному `thr-NNN` и устаревшему `#N` строго ограничен проектом). Неблокирующий фоновый watchdog для каждого проекта (`lib/watchdog.mjs`) отслеживает зависшие запуски, долгие фоновые задачи `run_command` и рассинхронизацию статусов с откладыванием, паузой и атомарной дедупликацией захвата. При `dispatch_thread` и последующих ходах `SendUserCascadeMessage` передаёт `customAgentSpec` (`AGENT_SURFACE_CLI`) вместе с конкретным `plannerConfig` (и fail-open повтором при отказе LS), разблокируя живой список шагов `update_steps` строго для рабочих потоков без загрязнения Coordinator.
- **Модели для 3 режимов, слэш-навыки, телеметрия длительности и скорость UI (`#36`)**: Двухуровневый выбор семейства модели и уровня рассуждений с переключением в середине потока, отображающим черновик **"Next message uses ..."** и сброс в один клик, унифицированная нормализация **`Extra High`**, три независимых значения по умолчанию (Worktree / Read-Only / Review), нативное разрешение **`inherit` (Следовать за Coordinator)**, встроенное автодополнение команд `/` и Skills (`lib/slash-commands.mjs`) с ключевым выбором на месте без мерцания (`#pt-slash-menu`), подавлением перехвата фокуса курсором (`.is-kb-nav`), инъекцией `[pt-skill-trigger]` и баннерами передачи в главное окно, а также нулевые лишние RPC для статистики токенов/сжатий и учёта многоходовой, тикающей в реальном времени и замораживаемой при архивировании длительности. Панель в стиле Swarm использует изолированные токены `--pt-*`, структурированные бейджи статусов и метаданных карточек, реальные имена проектов через `ReadProject`, стабилизированную вёрстку `.chat-stream` / `.trace-box`, сохранение прокрутки главной панели при опросе через `beginBoardScrollPreserve` и ключевую DOM-сверку на месте (`#o2-overview-top` / `#o2-threads-list`), сворачиваемый список рабочих потоков (с сохранением в `localStorage` и активным `#o2-overview-top`), ленивую загрузку архива порциями по 15/20 записей, обновление `data-rel-ts` на месте, выдвижные панели 1:1 **`Preview`** с живой остановкой/отменой, открытие **`Open ↗`**, переключатель языка интерфейса в Настройках `Auto / 简体中文 / 繁體中文 / English` с zero-FOUC гидратацией и живым переключением без перезагрузки и гонок (с сохранением языка чата рабочих потоков, `#78`), а также полный набор из 20 светлых/тёмных SVG-схем на всех 10 языках.
- **Независимые CLI-движки (Codex CLI и Claude Code `#71`), трёхрежимный SSH-транспорт (`#72`, `#75`), единые настройки и пространство Внешних сессий (`#27`, `#30`-`#32`, `#34`, `#36`, `#73`)**: Работают вне Antigravity LS напрямую в изолированных Git Worktree (или областях только чтения/ревью) через локальные `codex exec` / `codex exec resume` и **Claude Code CLI** (`claude -p --output-format stream-json --verbose` / `--resume`, `lib/engines/`). Путь Codex статически разворачивает npm-прокладки `codex.js` в Windows напрямую в нативный `codex.exe` (`native-from-shim`) и предпочитает настоящий CUI `node.exe` вместо GUI-хостов (с 60-секундным согласованным кэшем проверки). `lib/engines/codex-external-sessions.mjs` (`#32`) и `lib/engines/claude-external-sessions.mjs` (`#73`) обеспечивают работу единого раздела **Внешние сессии** (фильтр `All | Codex | Claude`, строго локальное сканирование без скрытых SSH-подключений при активном SSH-транспорте), находя неуправляемые сессии в `~/.codex/sessions` и `~/.claude/projects`, ограниченные репозиторием и worktree проекта, с предпросмотром и командами `codex resume` / `claude --resume`, а `lib/engines/codex-external-archives.mjs` (`#36`, `#73`) хранит обратимые отметки soft-archive по проекту и движку в SQLite `apt.db` (таблица `external_codex_archives`, не трогая `~/.codex/` и `~/.claude/`), с коротким замыканием `stamp` после авторизации и пакетными действиями по отфильтрованному виду. Путь Claude Code добавляет асинхронный зонд (`/api/claude_probe`, статус входа, проверку Git Bash в Windows и модели из `~/.claude/settings.json`), режим прав Worktree (`bypassPermissions` / `acceptEdits` / `auto`, автоматически скрываемый в Настройках и панели запуска при блокировке режимами `stdin_review`, `remote_mirror` или без Worktree и восстанавливаемый без потерь при переключении обратно), уровни рассуждений включая `xhigh` / `max`, телеметрию субагентов, записи в кэш и стоимости в USD, вложения изображений, копирование `claude --resume` и трёхрежимный OpenSSH-транспорт (`stdin_review` бездисковый упаковщик diff/файлов с предпроверкой секретов и лимита байт, `POST /api/claude_ssh_preview`, запрет скрытых SSH-подключений при чтении/сохранении настроек и блокировка Worktree/изображений; `remote_mirror` в `lib/engines/claude-ssh-mirror.mjs` с односторонней инкрементальной синхронизацией Git bundle/патча в изолированные удалённые снимки, открывающей `Read,Grep,Glob` для чтения/ревью без общих монтирований и записи в `.git/` хоста, локальный dry-run предпросмотр без SSH и блокировка Worktree/изображений, а также объединение исключений Слоя A (`mirrorExcludePatterns` и `.aptmirrorignore` в корне с пропуском упаковки и сканирования секретов) и строго проектных исключений сканирования секретов по точному пути Слоя B (`secretScanExemptPaths`, `#80`, с запретом чувствительных файлов и предупреждением в предпросмотре), а также локального явного переключателя проверки секретов в содержимом кода для `remote_mirror` (`mirrorContentSecretScanMode`: `strict` / `off`, `#84`, читаемого только из локального `settings.json`, сохраняющего исключения `.env`/ключей/бинарников/Слоя A, пропускающего кэш чистых OID при `off` и не влияющего на `stdin_review`), а также управляемое двустороннее редактирование кода `remote_mirror` через локальный `mirrorWriteMode` (`off` / `review_patch` / `auto_apply`, `#82`, в виде единой сегментированной капсулы с реактивными подсказками записи): открывает `createWorktree: true` с `Edit`/`Write` и `acceptEdits` (без `Bash`), без `.git` на удаленном хосте, обратный перенос `PT_PULL_V1` в Worktree и просмотр Diff/конфликтов во View B через `GET /api/mirror_pullback_detail` и строго POST `POST /api/mirror_pullback_action`; а также `remote_workspace` с длиннейшим префиксным сопоставлением путей host-в-POSIX, похостовой (per-host) защитой `serialOnly` 409, автоматической переупаковкой исходного `reviewContext` при последующих сообщениях `stdin_review` и явным `POST /api/claude_probe`). Настройки сочетают полноширинную непрозрачную подложку закреплённых вкладок, единые сегментированные капсулы и чистые ползунковые переключатели с атомарным сохранением по режимам (`worktree` / `readonly` / `review`) для `[Engine] + [Model] + [Effort]` (`codex.modeModels.*` / `claude.modeModels.*`), офлайн-каталог, изоляцию `worktree_removed`, подтверждение `danger-full-access` и разрешённую установку `@openai/codex` (`POST /api/codex_install`).
- **Отказоустойчивый опрос, быстрый путь чтения, наблюдаемость и двуязычный апдейтер (`#38`)**: Облегчает `/api/state` с бюджетом 7с для деградированного снимка и карточкой восстановления по стартовому таймауту (**`Retry Now`**), ускоряет MCP `manage_decisions(list)` локальным синхронным чтением (ноль RPC LS / запусков Git), пишет медленные запросы и диагностику процесса в `sidecar.log`, а также применяет LRU-кэши Transcript (48 МБ / 256) и CLI-событий (Codex и Claude по 16 МБ / 128) с хранилищем `node:sqlite` WAL `apt.db` (`lib/db.mjs`, `lib/sqlite-migration.mjs`) без старых файловых блокировок и `sync-claims/`. Сочетает безопасные обновления **`stable`** / **`dev`** через `--ff-only` и двуязычные 1:1 англо-китайские заметки GitHub Release в `lib/updater.mjs` (с порогом SemVer и `git_commit_fallback`) с мониторингом `39` файлов в `lib/version-drift.mjs`, двунаправленным детектором `<meta name="pt-client-boot">`, а также добавленными в `v2.1.1` (`#41`) межпроцессными снимками MCP (`runtime/mcp-<pid>.json`) и сохраняемым через горячий перезапуск Sidecar уведомлением `pending-reload.json` — дополненным в `#81` горячей перезагрузкой MCP внутри приложения через `RefreshMcpServers` / `GetMcpServerStates` (автоматический fail-open перезапуск после обновления и кнопка в один клик `POST /api/hot_reload` на баннере и в Настройках с точным сопоставлением `pluginRoot`, защитой активных вызовов `mcp-<pid>.inflight.json` и ограниченным опросом снимков без перезагрузки всего окна).

</details>

<details>
<summary><strong>Канал Dev, структура проекта и тестирование</strong></summary>

### Канал разработки и предрелизов (`dev`)

Для чистых Git-установок можно переключаться между **`stable`** и **`dev`** в Sidecar **Settings → Version & Updates**, либо через CLI и Git напрямую:

```bash
# Установка канала dev в один клик
npx @agy-tools/apt --channel dev

# Или клонировать ветку dev напрямую
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# Или переключить существующую установку на dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Структура проекта

```text
apt/
├── plugin.json                             # Манифест плагина Antigravity 2.0
├── mcp_config.json                         # Регистрация MCP-сервера Coordinator
├── hooks.json                              # Хуки жизненного цикла PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Векторный логотип плагина и репозитория
│   └── workflow-*.svg                      # 20 адаптивных к светлой/тёмной теме схем 3-трекового процесса на 10 языках
├── rules/AGENTS.md                         # Постоянные правила Coordinator и изоляции Worktree
├── skills/coord/SKILL.md                   # Инструкции рабочего процесса для навыка /coord
├── mcp/server.mjs                          # Stdio MCP-сервер (apt-coordinator, 9 инструментов, уведомления о дрейфе и конфликтах)
├── scripts/
│   ├── hook-handler.mjs                    # Извлечение завершения, дедупликация, уведомление о миграции и продление v20
│   └── run-hook.{sh,cmd}                   # Кроссплатформенные обёртки запуска хуков
├── lib/
│   ├── db.mjs                              # Нативная схема node:sqlite WAL, подготовленные запросы, транзакции, CAS и метрики
│   ├── engines/
│   │   ├── index.mjs                       # Реестр движков выполнения, флаги возможностей и нормализация
│   │   ├── antigravity-engine.mjs          # Адаптер выполнения потоков Antigravity LS
│   │   ├── claude-client.mjs               # Асинхронный зонд Claude CLI, проверка Git Bash, auth и разрешение настроек
│   │   ├── claude-engine.mjs               # Исполнитель Claude Code stream-json run/resume, режим прав и телеметрия стоимости
│   │   ├── claude-events.mjs               # Парсер stream-json Claude, LRU-кэш 16 МБ и самовосстановление путей
│   │   ├── claude-external-sessions.mjs    # Ограниченное областью поиска локальное чтение и предпросмотр ~/.claude/projects
│   │   ├── claude-ssh-mirror.mjs           # Односторонняя инкрементальная синхронизация remote_mirror, предпросмотр без SSH и GC снимков
│   │   ├── claude-ssh-mirror-pullback.mjs  # Обратный перенос PT_PULL_V1 без .git, CAS/проверки безопасности и атомарное применение
│   │   ├── claude-ssh-packer.mjs           # Бездисковый упаковщик stdin_review, контроль лимита и поиск секретов
│   │   ├── claude-ssh.mjs                  # Генератор аргументов OpenSSH, POSIX-маппинг, kill PID и зонд
│   │   ├── codex-engine.mjs                # Исполнитель Codex CLI exec/resume, отслеживание PID и форматирование меток
│   │   ├── codex-client.mjs                # Бесплатная проверка среды, офлайн-каталог, авторизация и безопасный npm-установщик
│   │   ├── codex-events.mjs                # Парсер потока событий JSONL, LRU-кэш 16 МБ и самовосстановление путей
│   │   ├── codex-external-archives.mjs     # Локальное обратимое хранилище soft-archive внешних сессий (Codex и Claude)
│   │   └── codex-external-sessions.mjs     # Ограниченное областью поиска чтение и предпросмотр внешних ~/.codex/sessions
│   ├── install-guard.mjs                   # Детектор двойной установки и копируемая команда ручного удаления
│   ├── ls-client.mjs                       # Локальный клиент ConversationService и определение каталога состояния apt
│   ├── memory.mjs                          # Двухуровневый тонкий индекс, темы по запросу, блокировки и беспотерная миграция
│   ├── migration.mjs                       # Межпроцессная атомарная беспотерная миграция (project-threads -> apt)
│   ├── model-format.mjs                    # Двухуровневый каталог моделей, форматирование усилий и разрешение inherit
│   ├── slash-commands.mjs                  # Встроенное обнаружение / команд и Skills, кэш каталога и построитель триггеров
│   ├── sqlite-migration.mjs                # Атомарный перенос без потерь из legacy JSON в apt.db WAL с резервной копией
│   ├── store.mjs                           # Реестр по области проекта, последовательности thr-NNN, решения, длительность и пакетные действия
│   ├── tasks.mjs                           # Список задач Coordinator по проекту (tsk-NNN), связи потоков и согласованность 1:N в SQLite
│   ├── transcript.mjs                      # Парсер Transcript, LRU-кэш 48 МБ, асинхронные задачи/шаги и телеметрия длительности
│   ├── updater.mjs                         # Двухканальная проверка обновлений и безопасный локальный fast-forward обновлятор
│   ├── version-drift.mjs                   # Отпечаток по 39 файлам, межпроцессный дрейф MCP и сохраняемая перезагрузка
│   └── watchdog.mjs                        # Неблокирующий фоновый патруль на проект и восстановление после зависаний
├── sidecars/threads/
│   ├── sidecar.json                        # Манифест Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Локальный API-сервер (rev 38), компактное состояние, зонд Claude и маршруты перепривязки
│   ├── index.html                          # Панель APT в стиле Swarm, баннеры конфликтов/миграции, настройки и предпросмотр
│   ├── theme.css                           # Токены дизайна с областью видимости --pt-* (светлая и тёмная темы)
│   └── app.js                              # Живой опрос, слэш-меню, черновик модели, Codex/Claude и UI перехода миграции
└── tests/*.test.mjs                        # Набор тестов Node.js без внешних зависимостей
```

### Тестирование

```bash
node --test tests/*.test.mjs
```

</details>

---

Сообщество: [LINUX DO](https://linux.do) | Лицензия: [MIT License](./LICENSE)
