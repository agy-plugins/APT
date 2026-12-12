<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Protege tu atención y mantén el desarrollo paralelo con IA tranquilo y ordenado en <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-cero%20(Node.js%20ESM)-34D399?style=flat-square" alt="Cero dependencias" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <strong>Español</strong> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## Video de Presentación

Mira la demostración narrada de 52 segundos sobre el envío de tareas con Coordinator, aislamiento en Worktree y Decisiones Pendientes.

https://github.com/user-attachments/assets/fd7a6a78-ef67-4e7a-821c-0dea3c6d7dee

## 7 Capacidades Clave en 3.x

| Capacidad | Lo que obtienes |
| --- | --- |
| 🧭 **Coordinator y División de Tareas** | **Pilar central**: mantén tu chat principal fijado como Coordinator permanente para dividir tareas, lanzar hilos asíncronos en Git Worktrees aislados, solo lectura y revisión, y cerrar el ciclo con merges seguros. |
| 🧠 **Reglas de Proyecto Autodestiladas** | Memoria compartida en dos niveles (índice ligero siempre activo + temas bajo demanda) que captura, divide y sincroniza convenciones entre hilos para evitar desvíos y errores repetidos. |
| 📥 **Decisiones** | Centraliza bloqueos, aprobaciones de merge y limpiezas que requieren tu decisión con botones rápidos, respuestas libres y vista previa inline, reduciendo el desgaste por cambios de contexto. |
| 📁 **Expediente de Tarea** | El expediente único View D registra automáticamente la cronología y documentos enlazados, con refresco incremental por IA en segundo plano y revisión Diff línea a línea para no perder el hilo en proyectos largos. |
| ✅ **Pendientes (Todos)** | Mesa agregada en la barra superior con doble vista Lista y Gantt (avance por fases y línea temporal real), conectando Expedientes y listas externas `.md` con sincronización bidireccional. |
| ✨ **UI Pulida y Cómoda** | Diseño hairline suave, 3 anchos adaptables, compañero de progreso, citas al seleccionar texto, adjuntos de imagen, búsqueda y ordenación bidireccional en Archivo, UI multilingüe y 13 preferencias persistentes. |
| 🤖 **Soporte Multimodelo** | Orquestación unificada de Antigravity, Codex CLI y Claude Code (local, espejo remoto SSH y revisión sin disco), con rutas predeterminadas por modo y fallback automático en dos fases. |

## Flujo de Trabajo Principal

<p align="center">
  <img src="./assets/workflow-es-light.svg#gh-light-mode-only" width="100%" alt="Flujo de Trabajo Principal de APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-es-dark.svg#gh-dark-mode-only" width="100%" alt="Flujo de Trabajo Principal de APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Tú decides, el Coordinator distribuye entre las vías Worktree, Solo Lectura y Revisión, y los resultados regresan al panel para actuar con un clic.</sub></p>

## Inicio Rápido

> Cero dependencias externas: requiere Node.js >= 22.13.0 para `node:sqlite` WAL nativo (`apt.db`), con respaldo automático `agy-node` en hooks (`run-hook.{sh,cmd}`) y sin `npm install`.

**Opción 1: Instalación en un clic con `npx` (Recomendado)** — Clona el historial `.git` completo en `~/.gemini/config/plugins/apt`, conservando el actualizador en caliente de doble canal sin ningún `node_modules` en ejecución.

```bash
npx @agy-tools/apt                 # Canal estable (rama main)
npx @agy-tools/apt --channel dev   # Prelanzamiento (rama dev)
npx @agy-tools/apt doctor          # Diagnóstico (git / Node / guardia doble)
npx @agy-tools/apt status          # Versión, rama y canal de actualización
```

<details>
<summary><strong>Opción 2: <code>git clone</code> manual</strong></summary>

```bash
# macOS / Linux (rama estable main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (rama estable main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ Activar Plugin | 2️⃣ Fijar Coordinator | 3️⃣ Abrir el Panel |
| :---: | :---: | :---: |
| Activa **APT** en **Customizations → Plugins**. | Escribe `/coord` en tu chat principal para fijar el Coordinator. | Haz clic en **`+`** arriba a la derecha para ver estado, expedientes y pendientes. |

<details>
<summary><strong>Referencia Técnica y Contratos de Protocolo (Guía de Desarrollo)</strong></summary>

### Herramientas MCP del Coordinator (`apt_coordinator`, 9 Herramientas)

| Herramienta | Propósito |
| --- | --- |
| `init_project_coordinator` | Vincula la sesión actual como `[Coordinator]`, adjunta hooks de ciclo de vida e inicializa el índice ligero `.agents/rules/project-memory.md`. |
| `dispatch_thread` | Lanza un hilo aislado en segundo plano (`worktree` / `readonly` / `review`) mediante Antigravity, `codex` o `claude` CLI con aislamiento opcional en Git Worktree. |
| `list_threads` | Sincroniza y lista hilos activos o archivados del proyecto con IDs locales `thr-NNN`, `runState`, progreso de pasos, estado Git y último resumen. |
| `get_thread_detail` | Actualiza e inspecciona metadatos, estado Git y resumen de un hilo por `thr-NNN` (compatible con `#N`) o UUID de conversación. |
| `send_thread_message` | Envía instrucciones de seguimiento a un Worker Thread existente en segundo plano sin abandonar `[Coordinator]`. |
| `archive_thread` | Archiva el hilo y elimina con seguridad Worktree y rama limpios y fusionados (incluidos equivalentes `cherry-pick`). |
| `update_project_memory` | Administra la memoria en dos niveles (`.agents/rules/project-memory.md` `<= 60` líneas y `.agents/memory/<topic>.md`), sincronizando Worktrees activos. |
| `manage_decisions` | Registra, lista, resuelve u oculta **Decisiones Pendientes** fijadas en el panel con botones rápidos e instrucciones libres (`custom_reply`). |
| `manage_tasks` | Crea, actualiza, vincula hilos, completa y archiva tareas aisladas del proyecto (`tsk-NNN`), manteniendo Expedientes y documentos enlazados. |

### Protocolo Central, Matriz de Capacidades y Seguridad

- **Protocolo y Persistencia**: Basado en hooks `v20` (`PreInvocation` / `PreToolUse` / `Stop`) y `node:sqlite` WAL nativo (`apt.db`), aplica aislamiento Fail-Closed `thr-NNN` / `tsk-NNN`, persistencia SSR de las 13 preferencias `uiPrefs` entre reinicios (`ui_prefs_persistence`), división asistida por IA de memoria, migración atómica `v1.x -> v2.0.0` y guardia de doble instalación (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Mesa de Trabajo y Contrato API (`API rev 41` / `51` Capacidades)**: `sidecars/threads/main.mjs` expone `51` `SERVER_CAPABILITIES`, cubriendo tareas y etiquetas (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Expediente y aprobación Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), mesa agregada de Pendientes (`task_todos_workbench`), controles de hilo y reactivación automática (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), idioma y fallback (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`), además de motores externos y SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`).
- **Multimotor, OpenSSH Tri-Modo y Sesiones Externas**: Ejecuta **Antigravity** (`update_steps` y reactivación), **Codex CLI** y **Claude Code**, unificando **Sesiones Externas** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) para descubrimiento local de solo lectura y archivado suave de `~/.codex/sessions` y `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) ofrece empaquetado sin disco `stdin_review` (`claude-ssh-packer.mjs` con reempaquetado automático de `reviewContext` en turnos siguientes y serialización por host), snapshots incrementales `remote_mirror` (`claude-ssh-mirror.mjs` con filtros Capa A `mirrorExcludePatterns` + `.aptmirrorignore`, exenciones Capa B `secretScanExemptPaths`, selector `mirrorContentSecretScanMode` y pullback controlado) y mapeo `remote_workspace`.
- **Vigilancia de Desfase y Recarga en Caliente**: `lib/version-drift.mjs` vigila `41` archivos esenciales para comparar snapshots MCP entre procesos, emitir avisos persistentes y recargar MCP en la app (`hot_reload_mcp`).

### Evolución 3.x y Legado

- **v3.1.x**: Mesa agregada de Pendientes (Lista / Gantt y sincronía `.md` externa), persistencia SSR de 13 `uiPrefs`, fallback de modelo por modo y global, arranque en frío sin degradación en 6 proyectos y Diff línea a línea en conflictos de View D.
- **v3.0.0**: Unificación visual Style 1 hairline en todo el panel, mesa responsiva C+D (carriles estrechos / panel doble ancho) y alineación `0.00px` en View D.
- **v2.x & v1.x**: Protocolo `v20`, `apt_coordinator` con 9 herramientas, SQLite WAL `apt.db`, memoria en capas, motores Codex / Claude y transporte SSH, más migración sin pérdidas `v1.x -> v2.0.0` (directorio legado conservado en solo lectura).

</details>

<details>
<summary><strong>Canal Dev, Estructura del Proyecto y Pruebas</strong></summary>

### Canal de Desarrollo (`dev`)

En instalaciones Git limpias, cambia entre **`stable`** y **`dev`** en **Ajustes → Versión y Actualizaciones** o mediante CLI / Git:

```bash
npx @agy-tools/apt --channel dev
# O cambia una instalación existente a la rama dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Estructura del Proyecto

```text
apt/
├── plugin.json                             # Manifiesto del plugin Antigravity 2.0
├── mcp_config.json                         # Registro del servidor MCP Coordinator
├── hooks.json                              # Hooks PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logotipo vectorial
│   └── workflow-*.svg                      # 20 SVGs de flujo claro/oscuro en los 10 idiomas
├── rules/AGENTS.md                         # Reglas persistentes de Coordinator y Worktree
├── skills/coord/SKILL.md                   # Instrucciones de la skill /coord
├── mcp/server.mjs                          # Servidor MCP Stdio (apt_coordinator, 9 herramientas)
├── scripts/
│   ├── hook-handler.mjs                    # Extracción al finalizar, deduplicación y sincronía v20
│   └── run-hook.{sh,cmd}                   # Envoltorios multiplataforma para hooks
├── lib/
│   ├── db.mjs                              # Esquema WAL node:sqlite nativo y bloqueo transaccional
│   ├── engines/
│   │   ├── index.mjs                       # Registro de motores y banderas de capacidad
│   │   ├── antigravity-engine.mjs          # Adaptador de ejecución Antigravity LS
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # Descubrimiento local de solo lectura de ~/.claude/projects
│   │   ├── claude-ssh.mjs                  # Constructor OpenSSH, mapeo de rutas y sonda manual
│   │   ├── claude-ssh-packer.mjs           # Empaquetador sin disco stdin_review
│   │   ├── claude-ssh-mirror.mjs           # Sincronización incremental remote_mirror y GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Pullback controlado PT_PULL_V1 y aplicación atómica
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # Motor de fallback en dos fases por modo y global
│   ├── install-guard.mjs                   # Detector de doble instalación y guía de limpieza
│   ├── ls-client.mjs                       # Cliente local ConversationService
│   ├── memory.mjs                          # Índice ligero en dos niveles, temas y bloqueos
│   ├── migration.mjs                       # Migración atómica entre procesos v1.x -> v2.0.0
│   ├── model-format.mjs                    # Catálogo en dos niveles, esfuerzo e inherit
│   ├── slash-commands.mjs                  # Descubrimiento de comandos / y Skills inline
│   ├── sqlite-migration.mjs                # Migración sin pérdidas JSON -> apt.db WAL
│   ├── store.mjs                           # Registro aislado, thr-NNN, decisiones y uiPrefs
│   ├── tasks.mjs                           # Tareas (tsk-NNN), expedientes y sincronía de Pendientes
│   ├── transcript.mjs                      # Analizador de historial, caché LRU y duración
│   ├── updater.mjs                         # Comprobador dual-channel, hot reload y actualizador
│   ├── version-drift.mjs                   # Vigilancia de 41 archivos y desfase entre procesos
│   └── watchdog.mjs                        # Patrulla en segundo plano por proyecto
├── sidecars/threads/
│   ├── sidecar.json                        # Manifiesto Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Servidor API local (rev 41, 51 capacidades)
│   ├── index.html                          # Panel APT, expedientes, mesa Todos y ajustes
│   ├── theme.css                           # Sistema visual hairline --pt-* (claro y oscuro)
│   └── app.js                              # Sondeo en vivo, 13 uiPrefs, 3 motores y estado UI
└── tests/*.test.mjs                        # Suite de pruebas Node.js sin dependencias
```

### Pruebas

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Comunidad: [LINUX DO](https://linux.do) | Licencia: [MIT License](./LICENSE)
