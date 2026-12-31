<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Un espacio de trabajo de ingeniería paralela multiagente para <strong>Antigravity 2.0 Desktop</strong>: divide tareas desde una sola sesión Coordinator, orquesta hilos en segundo plano y centraliza las decisiones pendientes.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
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

Demostración narrada de 52 segundos: el Coordinator divide y asigna tareas, los hilos trabajan en Git Worktrees aislados y las decisiones pendientes aparecen en el panel lateral.

https://github.com/user-attachments/assets/fd7a6a78-ef67-4e7a-821c-0dea3c6d7dee

## Capacidades Clave

| Módulo | Mecanismo central |
| --- | --- |
| 🧭 **Coordinator y orquestación de hilos** | Fija un Coordinator permanente mediante `/coord` para lanzar tres tipos de hilos de forma asíncrona: edición en Git Worktree aislado, diagnóstico en solo lectura y revisión de código; los resultados regresan para aprobar el merge. |
| 🧠 **Base de conocimiento y sincronización de reglas** | Mantiene una memoria compartida de dos niveles (índice permanente y archivos temáticos bajo demanda), extrayendo e inyectando reglas del proyecto en cada hilo para acotar el contexto y reducir alucinaciones. |
| 📥 **Tablero de decisiones** | Centraliza bloqueos, aprobaciones de merge y solicitudes de archivado que requieren intervención humana, con acciones rápidas y respuesta personalizada por elemento. |
| 📁 **Gestión de expedientes de tareas** | Mantiene automáticamente por tarea (`tsk-NNN`) los hilos vinculados, la cronología de ejecución y los documentos de referencia, con actualización incremental en segundo plano y revisión Diff línea a línea ante conflictos o modo aprobación. |
| ✅ **Panel de pendientes y progreso (Todos)** | Agrupa los elementos pendientes entre tareas en vistas Lista y Gantt (fases / cronología real), sincronizadas sin pérdida en ambos sentidos con los expedientes y listas `.md` externas. |
| ✨ **Barra lateral e interacción** | Se adapta entre vistas anchas divididas y barras laterales estrechas; admite citas por selección, adjuntos de imagen, búsqueda y ordenación bidireccional del archivo, cambio de idioma y preferencias persistentes en local. |
| 🤖 **Multimotor y modelos de terceros** | Integra Antigravity, Codex CLI y Claude Code (local y remoto vía SSH), con enrutamiento predeterminado por tipo de hilo y respaldo automático ante indisponibilidad. |

## Arquitectura y Flujo de Trabajo

<p align="center">
  <img src="./assets/workflow-es-light.svg#gh-light-mode-only" width="100%" alt="Arquitectura y Flujo de Trabajo de APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-es-dark.svg#gh-dark-mode-only" width="100%" alt="Arquitectura y Flujo de Trabajo de APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>El Coordinator descompone tareas, sincroniza la base de conocimiento y orquesta tres vías paralelas; los resultados y decisiones pendientes vuelven al panel para revisión.</sub></p>

## Inicio Rápido

> Sin dependencias en tiempo de ejecución (no requiere `npm install`). Requiere Node.js >= 22.13.0 (`node:sqlite` integrado); los hooks recurren automáticamente a `agy-node` si el Node del sistema es anterior.

**Opción 1: instalación con `npx` (recomendada)** — Clona el plugin en `~/.gemini/config/plugins/apt` con comprobación e instalación de actualizaciones integradas desde la página de Ajustes del panel.

```bash
npx @agy-tools/apt                 # Canal estable (rama main)
npx @agy-tools/apt --channel dev   # Prelanzamiento (rama dev)
npx @agy-tools/apt doctor          # Diagnóstico de entorno (git, Node, detección de instalación duplicada)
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

### Herramientas MCP del Coordinator (`apt_coordinator`, 10 Herramientas)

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
| `manage_task_todos` | Realiza CRUD por línea (`list` / `insert` / `update` / `delete` / `batch`) sobre pendientes Markdown del expediente mediante claves estables. |

### Protocolo Central, Matriz de Capacidades y Seguridad

- **Protocolo y Persistencia**: Basado en hooks `v20` (`PreInvocation` / `PreToolUse` / `Stop`, `DIRECTIVE_VERSION = 28`) y `node:sqlite` WAL nativo (`apt.db`), aplica aislamiento Fail-Closed `thr-NNN` / `tsk-NNN`, persistencia SSR de las 14 preferencias `uiPrefs` entre reinicios (`ui_prefs_persistence`), división asistida por IA y ordenamiento con un clic de memoria (`memory_tidy`), migración atómica `v1.x -> v2.0.0` y guardia de doble instalación (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Panel de Trabajo y Contrato API (`API rev 52` / `63` Capacidades)**: `sidecars/threads/main.mjs` expone `63` `SERVER_CAPABILITIES`, cubriendo tareas y etiquetas (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Expediente y aprobación Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), panel de pendientes Todos (`task_todos_workbench`), controles de hilo y reactivación automática (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), idioma, ordenamiento de memoria, prompts externos, habilidades, actualizador y respaldo (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`, `memory_tidy`, `update_dismiss_and_fallback`, `detached_bundle_update`, `controlled_sidecar_restart`, `prompt_mounts`, `prompt_mounts_model_filter`, `skills_panel`, `skills_manage`), además de motores externos y SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `remote_access_gateway`, `remote_access_tailscale_serve`, `remote_access_streaming_and_attachments`, `remote_access_client_diagnostics`).
- **Multimotor, OpenSSH Tri-Modo y Sesiones Externas**: Ejecuta **Antigravity** (`update_steps` y reactivación), **Codex CLI** y **Claude Code**, unificando **Sesiones Externas** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) para descubrimiento local de solo lectura y archivado suave de `~/.codex/sessions` y `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) ofrece empaquetado sin disco `stdin_review` (`claude-ssh-packer.mjs` con reempaquetado automático de `reviewContext` en turnos siguientes y serialización por host), snapshots incrementales `remote_mirror` (`claude-ssh-mirror.mjs` con filtros Capa A `mirrorExcludePatterns` + `.aptmirrorignore`, exenciones Capa B `secretScanExemptPaths`, selector `mirrorContentSecretScanMode` y pullback controlado) y mapeo `remote_workspace`.
- **Vigilancia de Desfase y Recarga en Caliente**: `lib/version-drift.mjs` vigila `65` archivos esenciales para comparar snapshots MCP entre procesos, emitir avisos persistentes y recargar MCP en la app (`hot_reload_mcp`).

### Evolución 3.x y Legado

- **v3.2.0-rc.2** (prelanzamiento `dev`): gestión de habilidades Fase 1 y 2 (`tsk-102` / `tsk-104`, `skills_panel`, `skills_manage`) con la tercera subpestaña "Skills" en Biblioteca, escaneo seguro de múltiples directorios y Windows Junction, visibilidad nativa en los 3 motores, sincronía `.agents/.claude/.codex/skills` en Worktrees, puente ligero en el cajón de envío, importación de carpetas externas (copia segura en proyecto / copia global o Junction con protección contra autobucles), activación/desactivación atómica sin pérdidas mediante `.disabled`, eliminación segura que solo desvincula enlaces simbólicos/Junction, protección de solo lectura `403` para `builtin`/`plugin`, sincronía de caché del menú `/` y bloqueo remoto `403` (`REMOTE_BLOCKED_ROUTES`); doble salvaguarda para servidores MCP locales agregados de terceros (como `agy-fast`) bloqueando escritura/ejecución mediante `PreToolUse` en Coordinator e hilos de actualización de expediente en solo lectura y exigiendo `cwd` absoluto del Worktree en prompts y `rules/AGENTS.md`; y `API rev 52` (`63` capacidades / `65` archivos vigilados).
- **v3.2.0-rc.1** (prelanzamiento `dev`): montaje de prompts externos con filtrado por patrón de modelo y estimación pico de Tokens por turno entre modelos y roles (`tsk-100`, `prompt_mounts`, `prompt_mounts_model_filter`), organización con un clic por IA del índice ligero y temas de memoria (`tsk-099`, `memory_tidy`, `DIRECTIVE_VERSION = 28`), actualizador con adaptador proxy, respaldo 403/429, política de omisión, worker offline `.bundle.gz` y reinicio controlado de Sidecar (`tsk-096`), herramienta MCP `manage_task_todos` (10 herramientas) y fusión estructurada Delta Rebase-on-Latest (`#97`), sincronía de pista del compañero (`tsk-094`), redimensionado de la columna izquierda de Gantt y 14 `uiPrefs` (`tsk-095`), endurecimiento `atomic-fs` en Windows, ajustes de vista estrecha en iOS APTRemote y `API rev 50` (`61` capacidades / `64` archivos vigilados).
- **v3.1.0**: Módulo opcional integrado de Acceso Remoto (`#95`: sobrecarga nula por defecto, carga diferida de `lib/remote/*`, alojamiento automático seguro con Tailscale Serve, adjuntos de 12 MB, streaming 206 Fail-Closed, gzip asíncrono por niveles, ahorro de tráfico del 99.86% con `sinceStamp`, envío de diagnósticos anonimizados y cliente nativo iOS 26 Liquid Glass), panel agregado de Todos (`#94`: Lista / Gantt y sincronía bidireccional sin pérdida con `.md` externo), arranque simultáneo en varios proyectos sin falso estado sin vincular y persistencia SSR de 13 `uiPrefs` (`#93`), Diff línea a línea en conflictos de View D, respaldo de modelo por modo y global (`#92`), optimización de concurrencia y memoria (`#90`/`#91`), `API rev 45` (`55` capacidades / `55` archivos vigilados) y renovación de los 10 README y 20 SVG de flujo.
- **v3.0.0**: Unificación visual del panel y tarjetas, vista adaptable C+D (carriles estrechos / panel doble ancho) y alineación del expediente de tarea.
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
├── mcp/server.mjs                          # Servidor MCP Stdio (apt_coordinator, 10 herramientas)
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
│   ├── remote/                             # Pasarela remota opcional, Tailscale, streaming 206 y diagnóstico
│   ├── slash-commands.mjs                  # Descubrimiento de comandos / y Skills inline
│   ├── sqlite-migration.mjs                # Migración sin pérdidas JSON -> apt.db WAL
│   ├── store.mjs                           # Registro aislado, thr-NNN, decisiones y uiPrefs
│   ├── tasks.mjs                           # Tareas (tsk-NNN), expedientes y sincronía de Pendientes
│   ├── transcript.mjs                      # Analizador de historial, caché LRU y duración
│   ├── prompts.mjs                         # Prompts externos, filtros de modelo y pico de Tokens
│   ├── release-bundle.mjs                  # Empaquetador y verificador offline .bundle.gz
│   ├── skills.mjs                          # Escaneo multidirectorio, importación, .disabled y borrado seguro
│   ├── task-todos.mjs                      # CRUD unificado por línea en Markdown con clave estable
│   ├── updater.mjs                         # Comprobador dual-channel, hot reload y actualizador
│   ├── update-worker.mjs                   # Worker aislado de actualización offline
│   ├── version-drift.mjs                   # Vigilancia de 65 archivos y desfase entre procesos
│   └── watchdog.mjs                        # Patrulla en segundo plano por proyecto
├── sidecars/threads/
│   ├── sidecar.json                        # Manifiesto Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Servidor API local (rev 52, 63 capacidades)
│   ├── index.html                          # Panel APT, expedientes, mesa Todos y ajustes
│   ├── theme.css                           # Variables de estilo --pt-* (temas claro y oscuro)
│   ├── app.js                              # Sondeo en vivo, 14 uiPrefs, 3 motores y estado UI
│   └── remote/                             # Emparejamiento, shell y shim preload sin scripts inline
├── ios/APTRemote/                          # Cliente nativo SwiftUI iOS 26 Liquid Glass
└── tests/*.test.mjs                        # Suite de pruebas Node.js sin dependencias
```

### Pruebas

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Comunidad: [LINUX DO](https://linux.do) | Licencia: [MIT License](./LICENSE)
