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

## Aspectos Destacados

| Función | Lo que obtienes |
| --- | --- |
| 🧭 **Coordinator Tranquilo** | Mantén tu ventana principal enfocada en el alcance y las decisiones, con archivado por lotes en un clic y arranque en frío sin degradación en 6 proyectos (`#93`, estado `booting` y guarda de foco). |
| 📋 **Tareas del Coordinator (`#39`)** | Mesa responsiva C+D **`v3.0.0`** (riel izquierdo hasta `380px`, títulos en 2 líneas, cápsula de progreso e icono `26px`), **`v3.1.0-rc.2`** Diff línea a línea en conflictos de View D, **`v3.1.0-rc.3`** tarjeta Siguiente Foco en View D y orden `Desc/Asc` en View B/Archivados, carga diferida y archivado doble. |
| 🌿 **Paralelismo en 3 Vías** | Ejecuta ediciones en Worktree, investigación de solo lectura sin copias y revisiones entre modelos con duración en tiempo real y valores predeterminados propios. |
| 🤖 **Antigravity + Codex + Claude Code** | Ejecuta en Antigravity, **Codex CLI** o **Claude Code** (`#71`) con preajustes por modo, fallback por modo y global en **`v3.1.0-rc.2`** (`#92`), sesiones externas y soft-archive (`#32`, `#36`). |
| 📥 **Decisiones Pendientes** | Los hilos completados informan automáticamente; responde con botones rápidos, instrucciones libres, enlaces inline `thr-NNN` a vista previa (con pila de retorno) y lectura rápida (`#38`). |
| 👀 **UI Style 1 y Vista Previa (`#40`)** | Estética Style 1 (6 skins y 19 animaciones), View D `0.00px`, **`v3.1.0-rc.2`** 3 anchos (`960px`/`1440px`/`Fill`) y `uiPrefs` SSR, **`v3.1.0-rc.3`** **`#94`** mesa **Todos** (Lista A / Gantt D, listas `.md` montadas, `rev 41` / `13` `uiPrefs`), salto desde barra a View D, `update_steps` y `/skills`. |
| 🧠 **Memoria de Proyecto en Capas** | Aislamiento `thr-NNN`, índice ligero, temas bajo demanda, división con IA, más **`#90`/`#91`/`#93`** sin tormenta de disco en `/api/state`, single-flight en `ListConversations`, cachés `O(1)`/`O(K)` y `O(T + M)` y guarda de carreras. |
| 🔄 **Migración, Guardia y Actualizador** | Actualización sin pérdidas v1.x, guardia doble, recuperación por timeout (`#38`), desfase MCP entre procesos y recarga persistente (`#41`), y notas EN/ZH 1:1. |

## Flujo de Trabajo Principal

<p align="center">
  <img src="./assets/workflow-es-light.svg#gh-light-mode-only" width="100%" alt="Flujo de Trabajo Principal de APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-es-dark.svg#gh-dark-mode-only" width="100%" alt="Flujo de Trabajo Principal de APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Tú decides, el Coordinator distribuye entre las vías Worktree, Solo Lectura y Revisión, y los resultados regresan al panel para actuar con un clic.</sub></p>

## Inicio Rápido

> Cero dependencias externas: la ejecución del plugin APT requiere Node.js >= 22.13.0 para `node:sqlite` WAL nativo (`apt.db`), con respaldo automático `agy-node` en hooks (`run-hook.{sh,cmd}`) y sin `npm install`.

**Opción 1: Instalación en un clic con `npx` (Recomendado)** — Clona el historial `.git` completo en `~/.gemini/config/plugins/apt`, conservando por completo el actualizador en caliente de doble canal sin introducir ningún `node_modules` en tiempo de ejecución.

```bash
npx @agy-tools/apt                 # Canal estable (rama main por defecto)
npx @agy-tools/apt --channel dev   # Prelanzamiento (rama dev)
npx @agy-tools/apt doctor          # Diagnóstico (git, Node >= 22.13.0 / agy-node, guardia)
npx @agy-tools/apt status          # Estado de solo lectura (versión, rama, updateChannel)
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
| Activa **APT** en **Customizations → Plugins**. | Escribe `/coord` en tu chat principal para fijarlo como Coordinator permanente. | Haz clic en **`+`** en la barra lateral superior derecha para ver el estado en vivo, vista previa y decisiones. |

<details>
<summary><strong>Guía de Actualización y Migración de v1.x a v2.0.0</strong></summary>

1. **Migración de Estado Sin Configuración**: Al iniciar APT `v2.0.0` por primera vez, `lib/migration.mjs` adquiere un bloqueo atómico entre procesos (`.apt-state-migration.lock`) y copia el estado persistente en modo de solo lectura desde `~/.gemini/antigravity/project-threads/` hacia `~/.gemini/antigravity/apt/` (reescribiendo rutas `codex-runs/` y `memories/` dentro de `registry.json`, verificando recuentos/tamaños/integridad JSON y dejando el directorio anterior intacto como respaldo de solo lectura).
2. **Actualización en el Sitio vs. Directorio Limpio**:
   - Ejecutar `git pull` dentro del directorio existente `~/.gemini/config/plugins/project-threads` funciona sin falsos avisos de conflicto (`legacy_dir_inplace`).
   - Si clonas desde cero en `~/.gemini/config/plugins/apt` mientras `~/.gemini/config/plugins/project-threads` sigue existiendo, la guardia de doble instalación te avisa en el encabezado, en la tarjeta de Ajustes y en las notificaciones MCP con un comando manual copiable para eliminarlo (APT nunca borra directorios de plugins automáticamente).
3. **Transición de Coordinator Heredado**: Los Coordinators existentes vinculados en v1.x reciben un aviso único `[APT v2.0 Migration Notice]` que presenta `apt_coordinator`, junto con un banner descartable en el panel Threads para cambiar de Coordinator (incluyendo creación y cambio a un nuevo Coordinator en un clic desde el modal de revinculación) o descartarlo permanentemente.

</details>

<details>
<summary><strong>Herramientas MCP y Detalles Técnicos</strong></summary>

### Herramientas MCP (`apt_coordinator`, 9 Herramientas)

| Herramienta | Propósito |
| --- | --- |
| `init_project_coordinator` | Vincula la sesión actual como `[Coordinator]`, adjunta hooks de ciclo de vida e inicializa el índice ligero `.agents/rules/project-memory.md` con reglas predeterminadas de fusión y archivado. |
| `dispatch_thread` | Lanza un hilo aislado en segundo plano (`worktree` / `readonly` / `review`) mediante `ConversationService` de Antigravity, `codex` CLI o `claude` CLI externo (`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`), creando un Git Worktree cuando hace falta e inyectando recomendaciones de temas coincidentes. |
| `list_threads` | Sincroniza y lista hilos activos o archivados dentro del ámbito del proyecto actual con IDs `thr-NNN` por proyecto, `runState`, progreso de pasos, estado Git y el resumen más reciente. |
| `get_thread_detail` | Actualiza e inspecciona metadatos completos, estado Git y resumen de un único hilo por `thr-NNN` local del proyecto (compatible con `#N` heredado) o UUID de conversación. |
| `send_thread_message` | Envía una instrucción de seguimiento en segundo plano a un Worker Thread existente sin salir de `[Coordinator]`. |
| `archive_thread` | Archiva un hilo y elimina de forma segura su Git Worktree limpio ya fusionado (incluidos commits equivalentes por `cherry-pick`) y su rama. |
| `update_project_memory` | Lee, lista, añade, reemplaza o elimina memoria compartida en dos niveles: índice ligero (`.agents/rules/project-memory.md`, `<= 60` líneas) y archivos temáticos bajo demanda (`.agents/memory/<topic>.md`), sincronizando automáticamente los Worktrees activos. |
| `manage_decisions` | Registra (`add`), lista (`list`), resuelve (`resolve`) u oculta (`dismiss`) tarjetas fijadas de **Pending Decisions** con 1–3 botones rápidos y respuestas personalizadas de texto libre (`custom_reply`). |
| `manage_tasks` | Crea (`create`), actualiza (`update`), lista (`list`), vincula/desvincula hilos (`link_thread` / `unlink_thread`), completa (`complete`), archiva (`archive`) y gestiona dosieres y documentos vinculados (`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`) para tareas del Coordinator aisladas por proyecto (`tsk-NNN`). |

### Arquitectura y Mecánica del Flujo de Trabajo

- **Protocolo `v20`, Migración Atómica y Guardia de Doble Instalación (`#33`)**: Protegido mediante hooks `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` realiza una migración atómica sin pérdidas entre procesos del estado `project-threads` a `apt` con verificación en staging, reversión ante estados dañados y autorreparación en tiempo de ejecución en `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` examina `~/.gemini/config/plugins/` para distinguir instalaciones únicas limpias, `legacy_dir_inplace` inofensivo y copias conflictivas `dual_install` sin eliminar archivos automáticamente, mientras que los Coordinators heredados reciben una notificación única `apt_coordinator` y una tarjeta de transición descartable en el panel (`POST /api/migration_notice_dismiss`).
- **Tareas del Coordinator y Panel Agrupado (`#39`)**: Gestión de tareas `tsk-NNN` aisladas por proyecto (`lib/tasks.mjs` y la novena herramienta MCP `manage_tasks`) con `create`, `update`, `list`, `link_thread` / `unlink_thread`, `complete` y `archive` con consistencia transaccional en `node:sqlite` WAL (`lib/db.mjs`). La `API rev 41` del Sidecar (`51` capacidades incluyendo `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp`, `thread_unarchive`, `model_fallback_settings`, `ui_prefs_persistence` y `task_todos_workbench`) incorpora vistas agrupada/plana, vinculación `taskId` al despachar, modales de tarea (con editor de etiquetas tipo chip, `#76`), búsqueda unificada en Archivados sobre un grupo transversal de etiquetas con menú desplegable buscable estilo GitHub Issues (calificadores `label:`/`-label:`/`is:`/`task:` y truncado `+N`) y carga diferida en lotes de 15/20 elementos, carga bajo demanda de hilos archivados vinculados y un modal de archivado con doble botón (**`Archive Task Only`** frente a **`Archive Task & Threads (N)`**) respaldado por comprobación previa fail-closed en vivo de `GetConversation` `runState` (concurrencia acotada y `archive_thread` `forceWorktree: false`) para limpiar de forma segura Worktrees limpios y fusionados preservando los modificados, sin fusionar o en ejecución. El panel **Task Dossier** (`#49`, SQLite `v2` + `.agents/tasks/<localId>.md`) añade una vista de 3 pestañas (Resumen / Cronología / Documentos) con casillas interactivas de hoja de ruta y vista previa Markdown segura acotada al espacio de trabajo. La actualización asíncrona en segundo plano mediante sesión side de solo lectura (`#52`) guarda cambios con protección optimista contra conflictos y archivado silencioso sin bloquear al Coordinator principal. La edición interactiva de tareas en View D y el avance simple/múltiple `[BOARD_TODO_ADVANCE]` (`#57`) permiten alternar, añadir, editar y eliminar elementos de la hoja de ruta con recuperación optimista de conflictos por SHA/hash de línea y envío directo al Coordinator, mientras que la actualización automática de dos capas (`#58`) combina sincronización determinista sin tokens en hitos con organización en segundo plano limitada por bloqueo atómico único por proyecto, antirrecursión y ajustes globales o de proyecto. El ajuste opcional `requireReview` (`#70`, desactivado globalmente por defecto con 3 estados por proyecto) retiene los borradores de IA de actualizaciones en segundo plano/manuales y actualizaciones completas del Coordinator (`update_dossier`) para revisar el Diff línea por línea y confirmar su aplicación o descarte (con confirmación integrada ante base desactualizada) en View D sin bloquear la cronología determinista y muestra la procedencia `conflictSource` en conflictos y diffs (`#79`). La paridad de View B (`#54`) incorpora anillo de ventana de contexto con desglose en 9 grupos y `tok/s`, citas flotantes por selección (`Ctrl+L` / `item.textBlock` nativo), adjuntos de doble motor (menú `+` con pegado explícito de imagen desde el portapapeles y temporización reforzada de subida, pegado/arrastre a pantalla completa con filtrado Web/Office/BMP, archivos de Worktree y autorreparación de capacidades en View B), botón de solicitud de fusión de Worktree, saltos clicables de ruta/línea y subpestaña unificada de Sesiones Externas (Codex y Claude Code) en Archivados (`#73`) con diseño plegable. Además, `v2.4.0` añade el compañero emocional `#goal-companion` con 6 aspectos SVG y atmósfera completa en la tarjeta del Coordinator, tokens atómicos de cita inline, localización automática multinivel desde insignias de decisión, 21 controles plegables unificados con preferencia de movimiento ortogonal (`normal` / `soft` / `off`), aislamiento de `item.error` no fatal en Codex (`#55`) y refuerzo ante compactación y bloqueo de edición indebida del Coordinator (`#56`), y en `v2.6.0` añade enfoque paralelo multitarea con una minilista plegable de vías en `#goal-companion` para fijar cualquier tarea activa o vía de hilo sin vincular preservando alertas globales y decisiones pendientes independientes.
- **`v3.0.0` Unificación Visual Style 1, Mesa de Trabajo Responsiva C+D y Alineación de View D (`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: Unifica tarjetas, bloques anidados, filas planas al pasar el cursor, IDs monoespaciados sin borde, micropíldoras, pistas segmentadas y controles de formulario bajo la línea fina suave Style 1 (simétrica en claro/oscuro y con `statusTint` activo/inactivo), manteniendo al 100 % las 6 skins SVG de `#goal-companion`, la minilista multipista y las exactas `19` animaciones `infinite` (`0` `transition: all`). Actualiza Hilos de Trabajo a un diseño responsivo C+D de fuente única mediante `ResizeObserver` (`>= 640px`) + CSS `@container pt-threads`: carriles de estado no vacíos bajo `640px` y mesa de trabajo maestro-detalle integrada a ancho completo por encima, con barra de progreso en cápsula de texto suave Scheme 1 de `18px` (`.pt-ctask-master-prog`), riel izquierdo con altura fija de 9–10 elementos (`min(640px, calc(100vh - 96px))`), doble pestaña derecha (`Activos | Archivados`) e icono fantasma retráctil de `26px` bajo demanda (`dec-239`, ocultando el botón global redundante en modo ancho). Alinea el Dosier View D a `0.00px` entre estados de barra de desplazamiento mediante `scrollbar-gutter: stable` compartido, convierte `.pt-dossier-tabs` en un deslizador neutro Style 1 con controles de tareas discretos (casilla cuadrada de completado frente a círculo discontinuo para avance por lotes, asas suaves y acciones visibles al pasar o tocar) y aplica divisores finos atenuados de `1px` en la parte superior de Resumen en Vivo, Memoria/Worktree, Archivados/Sesiones Externas y menús flotantes de filtro por etiqueta.
- **`v3.1.0-rc.2` Arranque en Frío sin Degradación en 6 Proyectos (`#93`), Persistencia SSR de 9 Preferencias `uiPrefs` (`API rev 40` / `50` Capacidades), Diff Línea a Línea en Banner de Conflicto View D y Línea Principal `v3.1.0` (`#92` / `#90` / `#91`)**: Elimina bloqueos del bucle de eventos en `/_sidecar/get-conversation-metadata` mediante caché asíncrona, unifica `ListConversations` en single-flight global entre proyectos con desconexión `AbortSignal` y retroceso exponencial, incorpora vía rápida con 0 hilos activos para evitar falsas degradaciones y combina el estado inicial `booting` con guarda anti-anticipación de foco en el frontend para erradicar falsos destellos de Coordinator no vinculado en 6 proyectos concurrentes (`#93`). Persiste atómicamente las 9 preferencias globales de apariencia y vista (skin del compañero, movimiento, ancho de diseño, tinte de estado, agrupación, 3 secciones plegables y pestaña activa de Ajustes) en `settings.json.uiPrefs` con escritura rápida, hidratación SSR sin parpadeo en el primer fotograma (`pt-client-boot` + `<html data-*>`) y migración automática única desde `localStorage` heredado para sobrevivir a recargas y cambios de puerto. Reutiliza el staging `#70` y el motor Diff línea a línea (con respaldo de solo lectura para conflictos heredados) para desplegar la comparativa Diff directamente en el banner de conflicto de View D, integrado con la línea principal `v3.1.0` (`lib/fallback.mjs` con 41 archivos vigilados, fallback por modo y global final `#92` con 7 barreras rápidas, reutilización única/reversión de Worktree, exclusión mutua bidireccional, rigor monotónico, bloqueo fail-closed `claude_ssh_secret_detected`, `.o2-fb-pill` y banner en View B; 3 anchos `960px`/`1440px`/`Fill`, riel de hasta `380px` y títulos en 2 líneas; barra `#goal-companion` hacia View D y enlaces inline `thr-NNN` con pila de retorno; endurecimiento de rendimiento y concurrencia `#90`/`#91`).
- **`v3.1.0-rc.3` Mesa Agregada Todos (`#94` / `API rev 41` / `51` Capacidades `task_todos_workbench`), Evolución de View D, Ordenación Simétrica y `uiPrefs` de 13 Claves**: Añade la 4.ª pestaña principal **Todos** en la barra superior con doble vista (**`Lista de Ejecución Refinada A | Gantt Dual por Fase/Tiempo Real Refinado D`**), respaldada por `GET /api/task_todos`, `POST /api/task_todos_action` solo POST, avance por lotes `[BOARD_TODO_ADVANCE]` entre tareas y paridad zero-I/O en instantáneas degradadas mediante `liveTaskRoadmapCache` + `scopeTodoSummaryCache` para `tasksDigest` y `#cnt-todos`. Admite archivos `.md` del espacio de trabajo en lista blanca y listas externas multisección `<appDataDir>/brain/<uuid>/*.md` (omitiendo bloques de código cercados, conservando enlaces inline/`thr-NNN`/píldoras de prioridad, subnotas `Day 1..4` y escritura bidireccional sin pérdida de bytes). Actualiza los dosieres de tarea única de View D con una tarjeta pura Style 1 sin bordes **Siguiente Foco** (`.pt-dossier-next-card` con píldoras de `thr-NNN` activos / `dec-NNN` pendientes y prioridad unificada), e incorpora selectores simétricos **`Desc | Asc`** (descendente por defecto) en detalles de View B y el panel principal **Archivados** (incluyendo `.pt-arch-sort-mini` en anchos reducidos y agrupación por marca temporal al final), todo conectado a la persistencia SSR de **13 claves en `settings.json.uiPrefs`** entre reinicios (`todoViewMode`, `todoGanttMode`, `detailArchivedSortOrder`, `archivedSortOrder`), manteniendo `theme.css` en exactas `19` reglas `infinite` / `0` `transition: all` y cero `U+00B7` o triángulos/rombos Unicode en los 10 READMEs.
- **Archivado por Modo, Limpieza por Lotes y Decisiones**: Los hilos de solo lectura y Review pueden archivarse de forma autónoma tras informar; los hilos Worktree permanecen abiertos hasta la aceptación del usuario y reconocen tanto fusiones normales como commits `cherry-pick` antes de eliminar Worktrees limpios bajo `../.worktrees/<repo>/<thread-slug>`. Un botón **`Archive Ready`** en la cabecera del Coordinator vuelve a verificar Worktrees limpios y fusionados en el servidor y despacha una solicitud estructurada `[BOARD_ACTION]` de archivado por lotes mediante `#pt-modal`, mientras que la pestaña Archivados añade un filtro **`All / Pending Worktree`** con recuentos en vivo (cero sobrecarga de subprocesos LS/Git para hilos archivados). Las tarjetas de decisión explícitas admiten `send_coordinator`, `archive_thread`, `dismiss` y `custom_reply` integrado (con reclamación idempotente, auditoría `dismissReason` / `dismissSource` y supresión de `merge_ready` tras resolver), deduplicadas frente a avisos automáticos de Worktree. Cuando un hilo Worker Antigravity archivado se restaura y vuelve a ejecutarse (`#86`), los hooks `PreInvocation` / `Stop` junto con la conciliación incremental cada 12s de `ListConversations` + `transcript.jsonl` (con guardia anti-falsa-resurrección, migración automática de Coordinator retirado y seguridad ante Worktree eliminado) lo reactivan automáticamente, reenvían `[THREAD_COMPLETION_SYNC]` y actualizan el Dossier de tarea, junto al botón manual **`Restaurar`** respaldado por `POST /api/thread_unarchive` (solo POST).
- **Memoria Compartida de Proyecto en Dos Capas y División con IA**: Mantiene `.agents/rules/project-memory.md` como índice ligero conciso (`<= 60` líneas / `~4KB`) con detalles por módulo en archivos `.agents/memory/<topic>.md` bajo demanda emparejados por palabras clave al despachar. Admite migración sin pérdidas en un clic de memoria plana heredada (conservando un archivo `legacy` verificado con reversión atómica y un modal que aclara que solo afecta al estado local), una acción **`Split with AI`** en tarjetas temáticas `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) para descomponer en temas semánticos y limpiar `legacy`, convenciones gestionadas de fusión/archivado y bloqueos de archivo por repositorio.
- **Aislamiento Fail-Closed, Watchdog y Desbloqueo de `update_steps` (`#40`)**: Aísla hilos, vínculos, decisiones y memoria mediante metadatos en vivo de `GetConversation` y la raíz del repositorio Git (`get_thread_detail`, `send_thread_message` y `archive_thread` exigen ámbito de proyecto salvo al pasar `scope: "*"`; las búsquedas por `thr-NNN` local del proyecto y `#N` heredado se limitan estrictamente al proyecto). Un watchdog no bloqueante en segundo plano por proyecto (`lib/watchdog.mjs`) vigila ejecuciones bloqueadas, tareas largas `run_command` en segundo plano y desajustes de estado con aplazamiento, enfriamiento y deduplicación por reclamación atómica. En `dispatch_thread` y turnos posteriores, `SendUserCascadeMessage` adjunta `customAgentSpec` (`AGENT_SURFACE_CLI`) junto a un `plannerConfig` concreto (con reintento fail-open si LS rechaza el campo) para desbloquear listas en vivo `update_steps` exclusivamente en hilos Worker sin contaminar Coordinators.
- **Modelos en 3 Modos, Slash Skills, Telemetría de Duración y Rendimiento UI (`#36`)**: Selector en dos niveles de familia de modelo + esfuerzo de razonamiento con cambio en mitad del hilo mostrando una píldora de borrador **"Next message uses ..."** y restablecimiento en un clic, normalización unificada **`Extra High`**, tres valores predeterminados independientes por modo (Worktree / Read-Only / Review), resolución nativa **`inherit` (Seguir al Coordinator)**, autocompletado integrado de comandos `/` y Skills (`lib/slash-commands.mjs`) con selección en sitio con clave sin parpadeos (`#pt-slash-menu`), supresión de robo de foco del puntero (`.is-kb-nav`), inyección `[pt-skill-trigger]` y avisos de traspaso a la ventana principal, además de telemetría sin RPC adicional para tokens/compactación y duración acumulada multiturno, en tiempo real y congelada al archivar. El panel de estilo Swarm utiliza tokens aislados `--pt-*`, etiquetas de estado y metadatos estructurados, nombres reales de proyecto vía `ReadProject`, diseños estabilizados `.chat-stream` / `.trace-box`, preservación del desplazamiento al sondear mediante `beginBoardScrollPreserve` y reconciliación DOM en sitio con clave (`#o2-overview-top` / `#o2-threads-list`), sección de hilos plegable con persistencia en `localStorage` manteniendo `#o2-overview-top` activo en vivo, carga diferida de 15/20 elementos en archivados, actualización `data-rel-ts` en sitio, cajones integrados 1:1 **`Preview`** con control de parada/cancelación en vivo, apertura externa **`Open ↗`**, selector de idioma UI en Ajustes `Auto / 简体中文 / 繁體中文 / English` con hidratación sin parpadeos y cambio en vivo sin recarga ni condiciones de carrera (manteniendo el idioma de chat de los hilos de trabajo, `#78`) y cobertura completa de 20 SVG de flujo claro/oscuro en los 10 idiomas.
- **Motores CLI Independientes (Codex CLI y Claude Code `#71`), Transporte SSH en Tres Modos (`#72`, `#75`), Ajustes Unificados y Espacio de Sesiones Externas (`#27`, `#30`-`#32`, `#34`, `#36`, `#73`)**: Se ejecuta fuera de Antigravity LS directamente en Git Worktrees aislados (o ámbitos de solo lectura/revisión) mediante `codex exec` / `codex exec resume` y **Claude Code CLI** (`claude -p --output-format stream-json --verbose` / `--resume`, `lib/engines/`). La ruta Codex desempaqueta estáticamente los shims npm `codex.js` en Windows directo al binario nativo `codex.exe` (`native-from-shim`) y prefiere `node.exe` CUI genuino frente a hosts GUI (con caché de sondeo alineada de 60s). `lib/engines/codex-external-sessions.mjs` (`#32`) y `lib/engines/claude-external-sessions.mjs` (`#73`) impulsan el espacio unificado **Sesiones Externas** (filtro `All | Codex | Claude`, escaneo estrictamente local sin marcación SSH implícita cuando SSH está activo), descubriendo sesiones no gestionadas en `~/.codex/sessions` y `~/.claude/projects` acotadas al repositorio y worktrees del proyecto con vista previa de solo lectura y comandos copiables `codex resume` / `claude --resume`, mientras `lib/engines/codex-external-archives.mjs` (`#36`, `#73`) guarda marcadores reversibles de soft-archive por proyecto e indexados por motor en SQLite `apt.db` (tabla `external_codex_archives`, sin tocar `~/.codex/` ni `~/.claude/`), cortocircuito `stamp` tras autorización y acciones por lotes sobre la vista filtrada. La ruta Claude Code añade sondeo asíncrono (`/api/claude_probe`, estado de sesión, verificación de Git Bash en Windows y modelos de `~/.claude/settings.json`), modo de permisos en Worktree (`bypassPermissions` / `acceptEdits` / `auto`, ocultado automáticamente en Ajustes y en el cajón de despacho cuando queda bloqueado por `stdin_review`, `remote_mirror` o modos sin Worktree y restaurado sin pérdidas al volver), esfuerzo incluyendo `xhigh` / `max`, telemetría de subagentes, escritura en caché/coste USD, adjuntos de imagen, copia de `claude --resume` y transporte OpenSSH de tres modos (`stdin_review` sin disco con empaquetador diff/archivos, preflight de secretos y tamaño máximo, `POST /api/claude_ssh_preview`, cero conexiones SSH implícitas al cargar/guardar ajustes y bloqueo de Worktree/imágenes; `remote_mirror` en `lib/engines/claude-ssh-mirror.mjs` con sincronización incremental unidireccional por Git bundle/delta hacia instantáneas remotas aisladas desbloqueando `Read,Grep,Glob` en solo lectura/revisión sin montajes compartidos ni escritura en `.git/` local, vista previa en seco sin SSH y bloqueo de Worktree/imágenes, junto con exclusiones en unión de Capa A (`mirrorExcludePatterns` y `.aptmirrorignore` en la raíz, omitiendo empaquetado y escaneo de secretos) y exenciones por ruta exacta solo de proyecto en Capa B (`secretScanExemptPaths`, `#80`, prohibiendo archivos sensibles con aviso en vista previa), además del interruptor explícito local para escaneo de secretos en contenido de `remote_mirror` (`mirrorContentSecretScanMode`: `strict` / `off`, `#84`, leído solo desde `settings.json` local y nunca de `.aptmirrorignore`, manteniendo exclusiones `.env`/claves/binarios/Capa A, omitiendo caché limpia de OID en `off` y sin afectar `stdin_review`), además de edición bidireccional controlada en `remote_mirror` con `mirrorWriteMode` local (`off` / `review_patch` / `auto_apply`, `#82`, con cápsula segmentada unificada y avisos reactivos de escritura): desbloquea `createWorktree: true` con `Edit`/`Write` y `acceptEdits` (sin `Bash`), cero `.git` remoto, retorno `PT_PULL_V1` al Worktree y revisión/conflictos Diff en View B mediante `GET /api/mirror_pullback_detail` y `POST /api/mirror_pullback_action` (solo POST); más `remote_workspace` con mapeo host-a-POSIX por prefijo más largo, guardia de concurrencia por host (per-host) `serialOnly` 409, reempaquetado automático del `reviewContext` inicial en turnos posteriores de `stdin_review` y `POST /api/claude_probe` explícito). Ajustes combina barra de pestañas fijas acoplada sin huecos al encabezado con máscara opaca de ancho completo, cápsulas segmentadas unificadas e interruptores deslizantes puros con guardados atómicos por modo (`worktree` / `readonly` / `review`) de `[Engine] + [Model] + [Effort]` (`codex.modeModels.*` / `claude.modeModels.*`), catálogo sin conexión, aislamiento `worktree_removed`, confirmación `danger-full-access` e instalación en lista blanca de `@openai/codex` (`POST /api/codex_install`).
- **Sondeo Resiliente, Ruta Rápida de Lectura, Observabilidad y Actualizador Bilingüe (`#38`)**: Aligera `/api/state` con presupuesto temporal de 7s para instantáneas degradadas y tarjeta de recuperación ante timeout inicial (**`Retry Now`**), acelera MCP `manage_decisions(list)` con lectura síncrona local (cero RPC LS / procesos Git), registra peticiones lentas y diagnósticos de proceso en `sidecar.log`, y aplica cachés LRU de Transcript (48 MB / 256) y eventos CLI (Codex y Claude, 16 MB / 128 cada uno) con almacenamiento `node:sqlite` WAL `apt.db` (`lib/db.mjs`, `lib/sqlite-migration.mjs`) sin bloqueos de archivos heredados ni `sync-claims/`. Combina actualizaciones seguras en doble canal **`stable`** / **`dev`** mediante `--ff-only` y notas bilingües 1:1 inglés/chino de GitHub Release en `lib/updater.mjs` (con límite inferior SemVer y `git_commit_fallback`) junto a la supervisión de `41` archivos en `lib/version-drift.mjs`, detección bidireccional `<meta name="pt-client-boot">`, y en `v2.1.1` (`#41`) instantáneas de ejecución MCP entre procesos (`runtime/mcp-<pid>.json`) con avisos persistentes `pending-reload.json` tras reinicios en caliente del Sidecar — ampliado en `#81` con recarga en caliente de MCP dentro de la app mediante `RefreshMcpServers` / `GetMcpServerStates` (disparo automático fail-open al actualizar y control en un clic `POST /api/hot_reload` en el banner y Ajustes, protegido por coincidencia exacta de `pluginRoot`, guardia de herramientas en curso `mcp-<pid>.inflight.json` y sondeo acotado de instantáneas sin recargar toda la ventana).

</details>

<details>
<summary><strong>Canal Dev, Estructura del Proyecto y Pruebas</strong></summary>

### Canal de Desarrollo y Prelanzamiento (`dev`)

Puedes cambiar entre **`stable`** y **`dev`** dentro de Sidecar **Settings → Version & Updates** (en instalaciones Git limpias), o usar la CLI / Git directamente:

```bash
# Instalar el canal dev en un clic
npx @agy-tools/apt --channel dev

# O clonar la rama dev directamente
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# O cambiar una instalación existente a dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Estructura del Proyecto

```text
apt/
├── plugin.json                             # Manifiesto del plugin Antigravity 2.0
├── mcp_config.json                         # Registro del servidor MCP Coordinator
├── hooks.json                              # Hooks de ciclo de vida PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logotipo vectorial del plugin y del repositorio
│   └── workflow-*.svg                      # 20 diagramas de flujo de 3 vías en 10 idiomas adaptables al tema (claro/oscuro)
├── rules/AGENTS.md                         # Reglas persistentes de Coordinator y aislamiento de Worktree
├── skills/coord/SKILL.md                   # Instrucciones del flujo de trabajo de la skill /coord
├── mcp/server.mjs                          # Servidor MCP stdio (apt-coordinator, 9 herramientas, avisos de desfase y conflicto)
├── scripts/
│   ├── hook-handler.mjs                    # Extracción al finalizar, deduplicación, aviso de migración y renovación v20
│   └── run-hook.{sh,cmd}                   # Envoltorios multiplataforma para ejecutar hooks
├── lib/
│   ├── db.mjs                              # Esquema node:sqlite WAL nativo, consultas preparadas, transacciones, CAS y métricas
│   ├── engines/
│   │   ├── index.mjs                       # Registro de motores de ejecución, indicadores de capacidad y normalización
│   │   ├── antigravity-engine.mjs          # Adaptador de ejecución de hilos en Antigravity LS
│   │   ├── claude-client.mjs               # Sonda asíncrona Claude CLI, comprobación Git Bash, auth y resolución de configuración
│   │   ├── claude-engine.mjs               # Ejecutor Claude Code stream-json run/resume, permisos y telemetría de coste
│   │   ├── claude-events.mjs               # Analizador stream-json Claude, caché LRU de 16MB y autorreparación de rutas
│   │   ├── claude-external-sessions.mjs    # Descubrimiento local y vista previa de solo lectura de ~/.claude/projects
│   │   ├── claude-ssh-mirror.mjs           # Sincronización incremental unidireccional remote_mirror, preflight sin SSH y GC de instantáneas
│   │   ├── claude-ssh-mirror-pullback.mjs  # Retorno controlado PT_PULL_V1 sin .git, guardas CAS/seguridad y aplicacion atomica
│   │   ├── claude-ssh-packer.mjs           # Empaquetador stdin_review sin disco, límite de tamaño y detección de secretos
│   │   ├── claude-ssh.mjs                  # Constructor OpenSSH, mapeo POSIX, cierre remoto por PID y sonda explícita
│   │   ├── codex-engine.mjs                # Ejecutor Codex CLI exec/resume, seguimiento de PID y formato de etiquetas
│   │   ├── codex-client.mjs                # Sonda de entorno sin coste, catálogo offline, autenticación e instalador npm seguro
│   │   ├── codex-events.mjs                # Analizador de flujo JSONL, caché LRU de 16MB y autorreparación de rutas
│   │   ├── codex-external-archives.mjs     # Almacén local reversible de soft-archive por proyecto (Codex y Claude)
│   │   └── codex-external-sessions.mjs     # Descubrimiento y vista previa de solo lectura acotada de ~/.codex/sessions
│   ├── fallback.mjs                        # Motor de fallback en dos fases por modo y fallback global final (#92)
│   ├── install-guard.mjs                   # Detector de doble instalación y guía copiable de eliminación manual
│   ├── ls-client.mjs                       # Cliente local ConversationService y resolución del directorio de estado apt
│   ├── memory.mjs                          # Índice ligero en dos niveles, temas bajo demanda, bloqueos y migración sin pérdidas
│   ├── migration.mjs                       # Migración atómica sin pérdidas entre procesos (project-threads -> apt)
│   ├── model-format.mjs                    # Catálogo de modelos en dos niveles, formato de esfuerzo y resolución inherit
│   ├── slash-commands.mjs                  # Descubrimiento inline de comandos / y Skills, caché de catálogo y generador de disparadores
│   ├── sqlite-migration.mjs                # Migración atómica sin pérdidas desde JSON heredado a apt.db WAL con respaldo
│   ├── store.mjs                           # Registro por ámbito, secuencias thr-NNN, decisiones, duración y acciones por lotes
│   ├── tasks.mjs                           # Lista de tareas del Coordinator por ámbito (tsk-NNN), vínculos y consistencia 1:N en SQLite
│   ├── transcript.mjs                      # Analizador de Transcript, caché LRU de 48MB, tareas/pasos asíncronos y duración
│   ├── updater.mjs                         # Comprobador de actualizaciones en doble canal y actualizador local fast-forward seguro
│   ├── version-drift.mjs                   # Huella en 41 archivos, desfase MCP entre procesos y recarga persistente
│   └── watchdog.mjs                        # Patrulla en segundo plano no bloqueante por proyecto y recuperación ante bloqueos
├── sidecars/threads/
│   ├── sidecar.json                        # Manifiesto Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Servidor API local (rev 41), estado compacto, sonda Claude y rutas de revinculación
│   ├── index.html                          # Panel APT estilo Swarm, banners de conflicto/migración, ajustes y vista previa
│   ├── theme.css                           # Tokens de diseño con ámbito --pt-* (temas claro y oscuro)
│   └── app.js                              # Sondeo en vivo, menú slash, modelo borrador, Codex/Claude y UI de migración
└── tests/*.test.mjs                        # Suite de pruebas Node.js sin dependencias
```

### Pruebas

```bash
node --test tests/*.test.mjs
```

</details>

---

Comunidad: [LINUX DO](https://linux.do) | Licencia: [MIT License](./LICENSE)
