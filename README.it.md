<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Proteggi la tua attenzione e mantieni lo sviluppo parallelo con IA calmo e ordinato in <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-zero%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zero dipendenze" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <strong>Italiano</strong> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## Video di Presentazione

Guarda la demo commentata di 52 secondi dedicata alla distribuzione tramite Coordinator, all'isolamento Worktree e alle Decisioni in Sospeso.

https://github.com/user-attachments/assets/7198ddff-1ff8-44e3-8e5e-ff631f6e0d06

## Punti di Forza

| Funzionalità | Cosa ottieni |
| --- | --- |
| 🧭 **Coordinator Calmo** | Mantieni la finestra principale concentrata su perimetro e decisioni, con archiviazione in blocco in un clic e avvio a freddo senza degrado su 6 progetti (`#93`, stato `booting` e guardia focus). |
| 📋 **Attività Coordinator (`#39`)** | Area reattiva C+D **`v3.0.0`** (colonna sinistra fino a `380px`, titoli su 2 righe, capsula progresso e icona `26px`), **`v3.1.0-rc.2`** Diff riga per riga nei conflitti View D, **`v3.1.0-rc.3`** scheda Prossimo Focus View D e ordinamento `Desc/Asc` View B/Archiviati, lazy loading e archiviazione doppia. |
| 🌿 **Parallelismo su 3 Tracce** | Esegui modifiche su Worktree, ricerche in sola lettura senza copie e revisioni cross-modello con durata in tempo reale e impostazioni predefinite dedicate. |
| 🤖 **Antigravity + Codex + Claude Code** | Esegui su Antigravity, **Codex CLI** o **Claude Code** (`#71`) con predefiniti per modalità, fallback per modalità e globale in **`v3.1.0-rc.2`** (`#92`), sessioni esterne e soft-archive (`#32`, `#36`). |
| 📥 **Decisioni in Sospeso** | I thread completati inviano automaticamente il riepilogo; agisci con pulsanti rapidi, istruzioni libere, link inline `thr-NNN` all'anteprima (con stack di ritorno) e lettura veloce (`#38`). |
| 👀 **UI Style 1 & Anteprima (`#40`)** | UI Style 1 (6 skin e 19 animazioni), View D `0.00px`, **`v3.1.0-rc.2`** 3 larghezze (`960px`/`1440px`/`Fill`) e `uiPrefs` SSR, **`v3.1.0-rc.3`** **`#94`** banco **Todos** (Lista A / Gantt D, checklist `.md` montate, `rev 41` / `13` `uiPrefs`), salto da barra a View D, `update_steps` e `/skills`. |
| 🧠 **Memoria Progetto a Livelli** | Isolamento `thr-NNN`, indice snello, argomenti su richiesta, suddivisione IA, più **`#90`/`#91`/`#93`** zero tempeste di lettura `/api/state`, single-flight `ListConversations`, cache `O(1)`/`O(K)` e `O(T + M)` e protezione race. |
| 🔄 **Migrazione, Guardia & Updater** | Aggiornamento senza perdite v1.x, guardia doppia, recupero timeout (`#38`), disallineamento MCP tra processi e ricarica persistente (`#41`), e note EN/ZH 1:1. |

## Flusso di Lavoro Principale

<p align="center">
  <img src="./assets/workflow-it-light.svg#gh-light-mode-only" width="100%" alt="Flusso di Lavoro Principale di APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-it-dark.svg#gh-dark-mode-only" width="100%" alt="Flusso di Lavoro Principale di APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Tu decidi, il Coordinator smista sulle tracce Worktree, Sola Lettura e Revisione, e i risultati tornano sulla bacheca per un'azione con un clic.</sub></p>

## Avvio Rapido

> Zero dipendenze esterne: il runtime del plugin APT richiede Node.js >= 22.13.0 per `node:sqlite` WAL nativo (`apt.db`), con fallback automatico `agy-node` negli hook (`run-hook.{sh,cmd}`) e senza `npm install`.

**Opzione 1: Installazione in un clic con `npx` (Consigliato)** — Clona la cronologia `.git` completa in `~/.gemini/config/plugins/apt`, mantenendo intatto l'updater a caldo su doppio canale senza introdurre alcun `node_modules` a runtime.

```bash
npx @agy-tools/apt                 # Canale stabile (branch main predefinito)
npx @agy-tools/apt --channel dev   # Pre-release (branch dev)
npx @agy-tools/apt doctor          # Diagnostica (git, Node >= 22.13.0 / agy-node, guardia)
npx @agy-tools/apt status          # Stato in sola lettura (versione, branch, updateChannel)
```

<details>
<summary><strong>Opzione 2: <code>git clone</code> manuale</strong></summary>

```bash
# macOS / Linux (branch stabile main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (branch stabile main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ Attiva il Plugin | 2️⃣ Fissa il Coordinator | 3️⃣ Apri la Bacheca |
| :---: | :---: | :---: |
| Attiva **APT** in **Customizations → Plugins**. | Scrivi `/coord` nella chat principale per fissarlo come Coordinator sempre attivo. | Clicca su **`+`** nella barra laterale in alto a destra per stato dal vivo, anteprima e decisioni. |

<details>
<summary><strong>Guida all'Aggiornamento e Migrazione da v1.x a v2.0.0</strong></summary>

1. **Migrazione dello Stato Senza Configurazione**: Al primo avvio di APT `v2.0.0`, `lib/migration.mjs` acquisisce un lock atomico tra processi (`.apt-state-migration.lock`) e copia lo stato persistente in sola lettura da `~/.gemini/antigravity/project-threads/` a `~/.gemini/antigravity/apt/` (riscrivendo i percorsi `codex-runs/` e `memories/` in `registry.json`, verificando conteggi/dimensioni/integrità JSON e mantenendo intatta la directory precedente come backup in sola lettura).
2. **Aggiornamento In-Place vs. Directory Pulita**:
   - Eseguire `git pull` dentro l'esistente `~/.gemini/config/plugins/project-threads` funziona senza falsi avvisi di conflitto (`legacy_dir_inplace`).
   - Se cloni ex novo in `~/.gemini/config/plugins/apt` mentre `~/.gemini/config/plugins/project-threads` è ancora presente, la guardia di doppia installazione ti avvisa nell'intestazione, nella scheda Impostazioni e negli avvisi MCP con un comando manuale copiabile per la rimozione (APT non elimina mai automaticamente le directory dei plugin).
3. **Transizione di Coordinator Legacy**: I Coordinator esistenti associati in v1.x ricevono un avviso una tantum `[APT v2.0 Migration Notice]` che introduce `apt_coordinator`, oltre a un banner chiudibile nel pannello Threads per cambiare Coordinator (inclusa creazione e cambio a un nuovo Coordinator con un clic nel modale di riassociazione) o ignorarlo permanentemente.

</details>

<details>
<summary><strong>Strumenti MCP e Dettagli Tecnici</strong></summary>

### Strumenti MCP (`apt_coordinator`, 9 Strumenti)

| Strumento | Scopo |
| --- | --- |
| `init_project_coordinator` | Associa la sessione corrente come `[Coordinator]`, collega gli hook del ciclo di vita e inizializza l'indice snello `.agents/rules/project-memory.md` con le regole predefinite di merge e archiviazione. |
| `dispatch_thread` | Avvia un thread isolato in background (`worktree` / `readonly` / `review`) tramite `ConversationService` di Antigravity, `codex` CLI o `claude` CLI esterno (`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`), creando un Git Worktree quando necessario e iniettando i suggerimenti di argomenti pertinenti. |
| `list_threads` | Sincronizza ed elenca i thread attivi o archiviati nell'ambito del progetto corrente con ID `thr-NNN` per progetto, `runState`, avanzamento dei passaggi, stato Git e ultimo riepilogo. |
| `get_thread_detail` | Aggiorna e ispeziona metadati completi, stato Git e riepilogo di un singolo thread tramite `thr-NNN` locale del progetto (supportato anche `#N` legacy) o UUID della conversazione. |
| `send_thread_message` | Invia un'istruzione di follow-up in background a un Worker Thread esistente senza uscire da `[Coordinator]`. |
| `archive_thread` | Archivia un thread e rimuove in sicurezza il suo Git Worktree pulito e già unito (inclusi commit equivalenti via `cherry-pick`) insieme al relativo branch. |
| `update_project_memory` | Legge, elenca, accoda, sostituisce o elimina la memoria condivisa a due livelli: indice snello (`.agents/rules/project-memory.md`, `<= 60` righe) e file tematici su richiesta (`.agents/memory/<topic>.md`), sincronizzando automaticamente i Worktree attivi. |
| `manage_decisions` | Registra (`add`), elenca (`list`), risolve (`resolve`) o nasconde (`dismiss`) le schede fissate **Pending Decisions** con supporto a 1–3 pulsanti rapidi e risposte personalizzate in testo libero (`custom_reply`). |
| `manage_tasks` | Crea (`create`), aggiorna (`update`), elenca (`list`), collega/scollega thread (`link_thread` / `unlink_thread`), completa (`complete`), archivia (`archive`) e gestisce dossier e documenti collegati (`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`) per le attività Coordinator isolate per progetto (`tsk-NNN`). |

### Architettura e Meccanica del Flusso

- **Protocollo `v20`, Migrazione Atomica & Guardia Doppia Installazione (`#33`)**: Protetto da hook `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` esegue una migrazione atomica senza perdite tra processi dallo stato `project-threads` ad `apt` con verifica in staging, rollback in caso di corruzione e autoriparazione a runtime in `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` analizza `~/.gemini/config/plugins/` per distinguere installazioni singole pulite, `legacy_dir_inplace` innocui e copie conflittuali `dual_install` senza mai eliminare file automaticamente, mentre i Coordinator legacy ricevono un avviso una tantum `apt_coordinator` e una scheda di transizione chiudibile (`POST /api/migration_notice_dismiss`).
- **Attività Coordinator & Vista Raggruppata (`#39`)**: Gestione di attività `tsk-NNN` isolate per progetto (`lib/tasks.mjs` e il 9° strumento MCP `manage_tasks`) con `create`, `update`, `list`, `link_thread` / `unlink_thread`, `complete` e `archive` con consistenza transazionale su `node:sqlite` WAL (`lib/db.mjs`). L'`API rev 41` del Sidecar (`51` capacità tra cui `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp`, `thread_unarchive`, `model_fallback_settings`, `ui_prefs_persistence` e `task_todos_workbench`) aggiunge viste raggruppata/piatta, associazione `taskId` nel cassetto di avvio, modali per le attività (con editor a chip multi-etichetta, `#76`), ricerca unificata in Archiviati su un pool di etichette cross-stato con menu a discesa ricercabile in stile GitHub Issues (qualificatori `label:`/`-label:`/`is:`/`task:` e troncamento `+N`) e caricamento lazy a lotti di 15/20 elementi, caricamento su richiesta dei thread archiviati collegati e una modale di archiviazione a doppio pulsante (**`Archive Task Only`** vs **`Archive Task & Threads (N)`**) supportata da verifica preliminare fail-closed live di `GetConversation` `runState` (concorrenza limitata e `archive_thread` `forceWorktree: false`) per rimuovere in sicurezza i Worktree puliti e uniti preservando quelli modificati, non uniti o in esecuzione. Il cassetto **Task Dossier** (`#49`, SQLite `v2` + `.agents/tasks/<localId>.md`) offre una vista a 3 schede (Panoramica / Cronologia / Documenti) con caselle interattive della roadmap e anteprima Markdown inline sicura vincolata al workspace. L'aggiornamento asincrono in background tramite sessione side di sola lettura (`#52`) salva automaticamente con protezione ottimistica dai conflitti e archiviazione silenziosa senza bloccare il Coordinator principale. La modifica interattiva dei todo nella View D e l'avanzamento singolo/multiplo `[BOARD_TODO_ADVANCE]` (`#57`) consentono di spuntare, aggiungere, modificare ed eliminare voci della roadmap con recupero ottimistico dei conflitti SHA/hash di riga e invio diretto al Coordinator, mentre l'aggiornamento automatico a due livelli (`#58`) unisce tracciamento deterministico senza token sui milestone e riorganizzazione in background con blocco transazionale singolo per progetto, antirecursione e impostazioni globali/progetto. L'opzione `requireReview` (`#70`, disattivata globalmente per impostazione predefinita con override a 3 stati per progetto) mette in attesa le bozze IA provenienti da aggiornamenti in background/manuali e aggiornamenti completi del Coordinator (`update_dossier`) per l'ispezione Diff riga per riga e la conferma esplicita di sovrascrittura o scarto (con conferma inline per base obsoleta) in View D senza bloccare la cronologia deterministica, mostrando inoltre l'origine `conflictSource` nei conflitti e nei diff (`#79`). La parità della View B (`#54`) aggiunge l'anello della finestra di contesto con dettaglio in 9 gruppi e `tok/s`, citazioni mobili su selezione (`Ctrl+L` / `item.textBlock` nativo), allegati a doppio motore (menu `+` con incolla esplicita di immagini dagli appunti e temporizzazione rafforzata del selettore, incolla/trascinamento a schermo intero con filtro Web/Office/BMP, file Worktree e autoriparazione delle capacità in View B), pulsante di richiesta merge Worktree, link cliccabili percorso/riga e sottoscheda unificata Sessioni Esterne (Codex & Claude Code) in Archiviati (`#73`) con layout comprimibile. Per la `v2.4.0` APT introduce inoltre il compagno `#goal-companion` a 6 skin SVG con atmosfera sull'intera scheda del Coordinator, token atomici di citazione inline, apertura automatica multilivello dai badge decisionali, 21 controlli comprimibili unificati con preferenza di movimento ortogonale (`normal` / `soft` / `off`), isolamento degli `item.error` non fatali Codex (`#55`) e reiniezione dopo compattazione con blocco delle modifiche dirette del Coordinator (`#56`), e in `v2.6.0` aggiunge il focus parallelo multi-attività con una mini-lista comprimibile di tracce in `#goal-companion` per fissare qualsiasi attività attiva o traccia di thread non collegata mantenendo gli avvisi globali e le decisioni in sospeso scollegate.
- **`v3.0.0` Unificazione Visiva Style 1, Area Reattiva C+D e Allineamento View D (`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: Uniforma schede, blocchi annidati, righe piatte al passaggio, ID monospazio senza bordo, micro-pillole, selettori segmentati e controlli form al linguaggio a linea sottile tenue Style 1 (simmetrico tra tema chiaro/scuro e `statusTint` on/off), preservando al 100% tutte le 6 skin SVG di `#goal-companion`, la mini-lista multitraccia e le esatte `19` animazioni `infinite` (`0` `transition: all`). Aggiorna i Thread di Lavoro a un layout reattivo C+D a sorgente singola tramite `ResizeObserver` (`>= 640px`) + CSS `@container pt-threads`: corsie di stato non vuote sotto `640px` e vista master-detail integrata a tutta larghezza sopra, con barra di avanzamento a capsula di testo tenue Scheme 1 da `18px` (`.pt-ctask-master-prog`), colonna sinistra ad altezza fissa per 9–10 elementi (`min(640px, calc(100vh - 96px))`), doppie schede a destra (`Attivi | Archiviati`) e icona ghost di compressione `26px` su richiesta a destra (`dec-239`, nascondendo il pulsante globale ridondante in vista ampia). Allinea il Dossier View D a `0.00px` con o senza scrollbar tramite `scrollbar-gutter: stable` condiviso, trasforma `.pt-dossier-tabs` in uno slider neutro Style 1 con controlli todo sobri (casella quadrata di completamento vs cerchio tratteggiato di avanzamento in blocco, maniglie discrete e azioni visibili al passaggio/tocco) e applica sottili divisori sfumati da `1px` in alto in Panoramica Live, Memoria/Worktree, Archiviati/Sessioni Esterne e popover filtro per etichetta.
- **`v3.1.0-rc.2` Avvio a Freddo senza Degrado su 6 Progetti (`#93`), Persistenza SSR di 9 Preferenze `uiPrefs` (`API rev 40` / `50` Capacità), Diff Riga per Riga nel Banner Conflitto View D e Linea Principale `v3.1.0` (`#92` / `#90` / `#91`)**: Elimina i blocchi del ciclo eventi su `/_sidecar/get-conversation-metadata` con caching asincrono, unifica `ListConversations` in single-flight globale tra progetti con disconnessione `AbortSignal` e backoff esponenziale, introduce un percorso rapido a 0 thread attivi contro falsi degradi e abbina lo stato iniziale `booting` alle guardie anti-anticipo del focus lato frontend per eliminare falsi lampeggi di Coordinator non associato su 6 progetti simultanei (`#93`). Salva atomicamente tutte le 9 preferenze globali di aspetto e vista (skin del compagno, movimento, larghezza layout, tinta stato, raggruppamento, 3 sezioni comprimibili e scheda Impostazioni attiva) in `settings.json.uiPrefs` con salvataggio rapido, idratazione SSR priva di sfarfallio al primo frame (`pt-client-boot` + `<html data-*>`) e migrazione automatica una tantum da `localStorage` senza azzerarsi a ricarichi o cambi porta. Riutilizza lo staging `#70` e il motore Diff riga per riga (con fallback in sola lettura per i conflitti storici) per aprire con un clic il confronto Diff direttamente nel banner di conflitto della View D, insieme alla linea `v3.1.0` (`lib/fallback.mjs` con 41 file monitorati, fallback per modalità e globale finale `#92` a 7 barriere rapide, riutilizzo singolo/rollback Worktree, mutua esclusione bidirezionale, severità monotonica, blocco fail-closed `claude_ssh_secret_detected`, `.o2-fb-pill` e banner View B; 3 larghezze `960px`/`1440px`/`Fill`, barra sinistra fino a `380px` e titoli su 2 righe; barra `#goal-companion` verso View D e link `thr-NNN` con stack di ritorno; hardening `#90`/`#91`).
- **`v3.1.0-rc.3` Banco Aggregato Todos (`#94` / `API rev 41` / `51` Capacità `task_todos_workbench`), Evoluzione View D, Ordinamento Simmetrico e `uiPrefs` a 13 Chiavi**: Aggiunge la 4ª scheda principale **Todos** nella barra superiore con doppia vista (**`Lista Esecuzione Raffinata A | Gantt Doppio Fasi/Tempo Reale Raffinato D`**), supportata da `GET /api/task_todos`, `POST /api/task_todos_action` solo POST, avanzamento multiplo `[BOARD_TODO_ADVANCE]` tra attività e parità zero-I/O negli snapshot degradati via `liveTaskRoadmapCache` + `scopeTodoSummaryCache` per `tasksDigest` e `#cnt-todos`. Supporta file `.md` del workspace in whitelist e checklist esterne multisezione `<appDataDir>/brain/<uuid>/*.md` (saltando blocchi di codice recintati, mantenendo link inline/`thr-NNN`/pillole priorità, sotto-note `Day 1..4` e riscrittura bidirezionale lossless a livello di byte). Aggiorna i dossier a singola attività di View D con una scheda pura Style 1 senza bordi **Prossimo Focus** (`.pt-dossier-next-card` con pillole `thr-NNN` attive / `dec-NNN` in sospeso e priorità unificata), e aggiunge selettori simmetrici **`Desc | Asc`** (predefinito decrescente) nei dettagli View B e nel pannello principale **Archiviati** (inclusi `.pt-arch-sort-mini` su schermi stretti e raggruppamento timestamp in coda), tutto collegato alla persistenza SSR su **13 chiavi `settings.json.uiPrefs`** tra riavvii (`todoViewMode`, `todoGanttMode`, `detailArchivedSortOrder`, `archivedSortOrder`), mantenendo `theme.css` a esattamente `19` regole `infinite` / `0` `transition: all` e zero `U+00B7` o triangoli/rombi Unicode nei 10 README.
- **Archiviazione per Modalità, Pulizia in Blocco & Decisioni**: I thread di sola lettura e Review possono archiviarsi autonomamente dopo il report; i thread Worktree restano aperti fino all'accettazione dell'utente e riconoscono sia merge regolari sia commit `cherry-pick` prima di rimuovere Worktree puliti sotto `../.worktrees/<repo>/<thread-slug>`. Un pulsante **`Archive Ready`** nell'intestazione del Coordinator riverifica lato server i Worktree puliti e uniti e invia una richiesta strutturata `[BOARD_ACTION]` di archiviazione in blocco tramite `#pt-modal`, mentre la scheda Archiviati aggiunge un filtro **`All / Pending Worktree`** con conteggi in tempo reale (zero overhead di sottoprocessi LS/Git per i thread archiviati). Le schede decisionali esplicite supportano `send_coordinator`, `archive_thread`, `dismiss` e `custom_reply` inline (con acquisizione idempotente, audit `dismissReason` / `dismissSource` e soppressione di `merge_ready` dopo la risoluzione), deduplicate rispetto ai suggerimenti automatici dei Worktree. Quando un thread Worker Antigravity archiviato viene ripristinato e rieseguito (`#86`), gli hook `PreInvocation` / `Stop` insieme alla riconciliazione incrementale ogni 12s di `ListConversations` + `transcript.jsonl` (guardia anti-falsa-risurrezione, migrazione automatica di Coordinator ritirato e sicurezza per Worktree rimosso) lo riattivano automaticamente, reinviano `[THREAD_COMPLETION_SYNC]` e aggiornano il Dossier dell'attività, affiancati dal pulsante manuale **`Ripristina`** su `POST /api/thread_unarchive` (solo POST).
- **Memoria di Progetto Condivisa a Due Livelli & Suddivisione IA**: Mantiene `.agents/rules/project-memory.md` come indice snello conciso (`<= 60` righe / `~4KB`) con dettagli per modulo nei file `.agents/memory/<topic>.md` su richiesta abbinati per parole chiave all'avvio. Supporta la migrazione senza perdite in un clic della memoria piatta legacy (conservando un archivio `legacy` verificato con rollback atomico e un modale che chiarisce l'ambito solo locale), un'azione **`Split with AI`** sulle schede `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) per scomporre in argomenti semantici e pulire `legacy`, convenzioni gestite di merge/archiviazione e lock per repository.
- **Isolamento Fail-Closed, Watchdog & Sblocco `update_steps` (`#40`)**: Isola thread, associazioni, decisioni e memoria tramite metadati live di `GetConversation` e la root del repository Git (`get_thread_detail`, `send_thread_message` e `archive_thread` richiedono ambito di progetto salvo passando `scope: "*"`; le ricerche `thr-NNN` locali al progetto e `#N` legacy sono strettamente limitate al progetto). Un watchdog non bloccante in background per progetto (`lib/watchdog.mjs`) controlla esecuzioni bloccate, task lunghi `run_command` in background e disallineamenti di stato con posticipo, cooldown e deduplicazione atomica. In `dispatch_thread` e nei turni successivi, `SendUserCascadeMessage` allega `customAgentSpec` (`AGENT_SURFACE_CLI`) insieme a un `plannerConfig` concreto (con retry fail-open se rifiutato da LS) per sbloccare le checklist live `update_steps` esclusivamente nei thread Worker senza inquinare i Coordinator.
- **Modelli per 3 Modalità, Slash Skills, Telemetria di Durata & Prestazioni UI (`#36`)**: Selettore a due livelli famiglia modello + livello di ragionamento con cambio a metà thread che mostra il pill di bozza **"Next message uses ..."** e ripristino con un clic, normalizzazione unificata **`Extra High`**, tre predefiniti indipendenti per modalità (Worktree / Read-Only / Review), risoluzione nativa **`inherit` (Segui il Coordinator)**, completamento automatico inline per comandi `/` e Skill (`lib/slash-commands.mjs`) con selezione in-place con chiave senza sfarfallio (`#pt-slash-menu`), soppressione del furto di focus del puntatore (`.is-kb-nav`), iniezione `[pt-skill-trigger]` e banner di passaggio alla finestra principale, oltre a telemetria senza RPC extra per token/compattazioni e durata accumulata multi-turno, incrementale dal vivo e congelata all'archiviazione. La bacheca in stile Swarm adotta token isolati `--pt-*`, badge di stato e metadati strutturati, nomi reali del progetto via `ReadProject`, layout stabilizzati `.chat-stream` / `.trace-box`, preservazione dello scorrimento durante il polling tramite `beginBoardScrollPreserve` e riconciliazione DOM in-place con chiave (`#o2-overview-top` / `#o2-threads-list`), sezione thread comprimibile persistita in `localStorage` mantenendo `#o2-overview-top` live, caricamento lazy a lotti da 15/20 voci negli archivi, aggiornamento in-place `data-rel-ts`, cassetti inline 1:1 **`Preview`** con arresto/annullamento dal vivo, apertura esterna **`Open ↗`**, selettore della lingua UI nelle Impostazioni `Auto / 简体中文 / 繁體中文 / English` con idratazione zero-FOUC e cambio live senza race condition né ricaricamento (mantenendo la lingua di chat dei thread worker, `#78`) e copertura completa di tutti i 20 SVG di flusso chiaro/scuro nelle 10 lingue.
- **Motori CLI Indipendenti (Codex CLI & Claude Code `#71`), Trasporto SSH Tri-Mode (`#72`, `#75`), Impostazioni Unificate & Spazio Sessioni Esterne (`#27`, `#30`-`#32`, `#34`, `#36`, `#73`)**: Esegue al di fuori di Antigravity LS direttamente in Git Worktree isolati (o ambiti sola lettura/revisione) tramite `codex exec` / `codex exec resume` e **Claude Code CLI** (`claude -p --output-format stream-json --verbose` / `--resume`, `lib/engines/`). Il percorso Codex estrae staticamente gli shim npm `codex.js` su Windows direttamente verso il binario nativo `codex.exe` (`native-from-shim`) e preferisce un vero `node.exe` CUI rispetto a host GUI (con cache di probe allineata a 60s). `lib/engines/codex-external-sessions.mjs` (`#32`) e `lib/engines/claude-external-sessions.mjs` (`#73`) alimentano lo spazio unificato **Sessioni Esterne** (filtro `All | Codex | Claude`, scansione rigorosamente locale senza connessioni SSH implicite quando il trasporto SSH è attivo), individuando sessioni non gestite in `~/.codex/sessions` e `~/.claude/projects` limitate al repository e ai worktree con anteprima in sola lettura e suggerimenti copiabili `codex resume` / `claude --resume`, mentre `lib/engines/codex-external-archives.mjs` (`#36`, `#73`) salva marcatori reversibili di soft-archive per motore e per progetto in SQLite `apt.db` (tabella `external_codex_archives`, zero modifiche a `~/.codex/` e `~/.claude/`), cortocircuito `stamp` post-autorizzazione e azioni in blocco sulla vista filtrata. Il percorso Claude Code aggiunge sonda asincrona (`/api/claude_probe`, stato login, controllo Git Bash su Windows e modelli da `~/.claude/settings.json`), modalità permessi Worktree (`bypassPermissions` / `acceptEdits` / `auto`, nascosta automaticamente in Impostazioni e nel pannello di avvio quando bloccata da `stdin_review`, `remote_mirror` o modalità non-Worktree e ripristinata senza perdite al rientro), livelli di ragionamento fino a `xhigh` / `max`, telemetria subagent/scrittura cache/costo USD, allegati immagine, copia `claude --resume` e trasporto OpenSSH tri-mode (`stdin_review` senza disco con packer diff/file, preflight segreti/limite byte, `POST /api/claude_ssh_preview`, zero connessioni SSH implicite in caricamento/salvataggio impostazioni e blocco Worktree/immagini; `remote_mirror` in `lib/engines/claude-ssh-mirror.mjs` per sincronizzazione incrementale unidirezionale Git bundle/delta verso snapshot remoti isolati che sblocca `Read,Grep,Glob` in sola lettura/revisione senza mount condivisi né scritture in `.git/` locale, anteprima dry-run senza SSH e blocco Worktree/immagini, insieme alle esclusioni in unione del Livello A (`mirrorExcludePatterns` e `.aptmirrorignore` alla radice, saltando pacchettizzazione e scansione segreti) e alle esenzioni su percorso esatto solo di progetto del Livello B (`secretScanExemptPaths`, `#80`, bloccando i file sensibili con avviso in anteprima), oltre all'interruttore locale esplicito di scansione segreti sul contenuto per `remote_mirror` (`mirrorContentSecretScanMode`: `strict` / `off`, `#84`, letto esclusivamente da `settings.json` locale, mantenendo esclusioni `.env`/chiavi/binari/Livello A, evitando il caching di OID puliti con `off` e senza alterare `stdin_review`), oltre alla modifica bidirezionale controllata `remote_mirror` tramite `mirrorWriteMode` locale (`off` / `review_patch` / `auto_apply`, `#82`, con capsula segmentata unificata e suggerimenti reattivi di scrittura): sblocca `createWorktree: true` con `Edit`/`Write` e `acceptEdits` (senza `Bash`), zero `.git` remoto, pullback `PT_PULL_V1` sul Worktree e revisione/conflitti Diff in View B con `GET /api/mirror_pullback_detail` e `POST /api/mirror_pullback_action`; più `remote_workspace` con mappatura prefisso più lungo host-a-POSIX, blocco di concorrenza per host (per-host) `serialOnly` 409, reimpacchettamento automatico del `reviewContext` iniziale nei follow-up `stdin_review` e `POST /api/claude_probe` esplicito). Impostazioni abbina una barra schede fisse aderente senza fessure con maschera opaca a tutta larghezza, capsule segmentate unificate e interruttori a cursore puri a salvataggi atomici per modalità (`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` (`codex.modeModels.*` / `claude.modeModels.*`), catalogo offline, isolamento `worktree_removed`, conferma `danger-full-access` e installazione autorizzata di `@openai/codex` (`POST /api/codex_install`).
- **Polling Resiliente, Percorso Rapido di Lettura, Osservabilità & Updater Bilingue (`#38`)**: Alleggerisce `/api/state` con budget temporale di 7s per snapshot degradato e scheda di recupero da timeout iniziale (**`Retry Now`**), accelera MCP `manage_decisions(list)` con lettura locale sincrona (zero RPC LS / processi Git), registra richieste lente e diagnostica di processo in `sidecar.log`, e applica cache LRU Transcript (48 MB / 256) e flussi CLI (Codex e Claude, 16 MB / 128 ciascuno) con archiviazione `node:sqlite` WAL `apt.db` (`lib/db.mjs`, `lib/sqlite-migration.mjs`) che elimina i vecchi lock su file e `sync-claims/`. Combina aggiornamenti sicuri su doppio canale **`stable`** / **`dev`** via `--ff-only` e note GitHub Release bilingui 1:1 inglese/cinese in `lib/updater.mjs` (con controllo soglia SemVer e `git_commit_fallback`) al monitoraggio di `41` file in `lib/version-drift.mjs`, rilevamento bidirezionale `<meta name="pt-client-boot">`, e nella `v2.1.1` (`#41`) snapshot di esecuzione MCP tra processi (`runtime/mcp-<pid>.json`) con avvisi persistenti `pending-reload.json` dopo riavvio a caldo del Sidecar — potenziato in `#81` con ricarica a caldo MCP in-app tramite `RefreshMcpServers` / `GetMcpServerStates` (riavvio automatico fail-open dopo aggiornamento e pulsante one-click `POST /api/hot_reload` nel banner e in Impostazioni, protetto da corrispondenza esatta `pluginRoot`, guardia chiamate in corso `mcp-<pid>.inflight.json` e polling limitato senza ricaricare l'intera finestra).

</details>

<details>
<summary><strong>Canale Dev, Struttura del Progetto e Test</strong></summary>

### Canale di Sviluppo e Pre-Release (`dev`)

Puoi passare tra **`stable`** e **`dev`** in Sidecar **Settings → Version & Updates** (per installazioni Git pulite), oppure usare la CLI o Git direttamente:

```bash
# Installa il canale dev in un clic
npx @agy-tools/apt --channel dev

# Oppure clona direttamente il branch dev
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# Oppure passa un'installazione esistente a dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Struttura del Progetto

```text
apt/
├── plugin.json                             # Manifest del plugin Antigravity 2.0
├── mcp_config.json                         # Registrazione server MCP Coordinator
├── hooks.json                              # Hook del ciclo di vita PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logo vettoriale del plugin e del repository
│   └── workflow-*.svg                      # 20 diagrammi in 10 lingue a 3 tracce adattivi al tema (chiaro/scuro)
├── rules/AGENTS.md                         # Regole persistenti di Coordinator e isolamento Worktree
├── skills/coord/SKILL.md                   # Istruzioni del flusso di lavoro per la skill /coord
├── mcp/server.mjs                          # Server MCP stdio (apt-coordinator, 9 strumenti, avvisi disallineamento e conflitto)
├── scripts/
│   ├── hook-handler.mjs                    # Estrazione completamento, deduplicazione, avviso migrazione e rinnovo v20
│   └── run-hook.{sh,cmd}                   # Wrapper multipiattaforma per l'avvio degli hook
├── lib/
│   ├── db.mjs                              # Schema node:sqlite WAL nativo, query preparate, transazioni, CAS e metriche
│   ├── engines/
│   │   ├── index.mjs                       # Registro motori di esecuzione, flag di capacità e normalizzazione
│   │   ├── antigravity-engine.mjs          # Adattatore esecuzione thread Antigravity LS
│   │   ├── claude-client.mjs               # Sonda asincrona Claude CLI, verifica Git Bash, auth e risoluzione configurazione
│   │   ├── claude-engine.mjs               # Runner Claude Code stream-json run/resume, permessi e telemetria costi
│   │   ├── claude-events.mjs               # Parser stream-json Claude, cache LRU 16MB e autoriparazione percorsi
│   │   ├── claude-external-sessions.mjs    # Ricerca e anteprima locale in sola lettura per ambito di ~/.claude/projects
│   │   ├── claude-ssh-mirror.mjs           # Sync incrementale unidirezionale remote_mirror, anteprima senza SSH e GC snapshot
│   │   ├── claude-ssh-mirror-pullback.mjs  # Pullback controllato PT_PULL_V1 senza .git, controlli CAS/sicurezza e applicazione atomica
│   │   ├── claude-ssh-packer.mjs           # Packer stdin_review senza disco, controllo segreti e limite byte
│   │   ├── claude-ssh.mjs                  # Costruttore OpenSSH, mapping POSIX, kill remoto PID e sonda esplicita
│   │   ├── codex-engine.mjs                # Runner Codex CLI exec/resume, tracciamento PID e formattazione etichette
│   │   ├── codex-client.mjs                # Probe ambiente a costo zero, catalogo offline, auth e installer npm sicuro
│   │   ├── codex-events.mjs                # Parser flusso JSONL, cache LRU 16MB e autoriparazione percorsi
│   │   ├── codex-external-archives.mjs     # Archivio locale reversibile soft-archive per progetto (Codex & Claude)
│   │   └── codex-external-sessions.mjs     # Ricerca e anteprima in sola lettura per ambito di ~/.codex/sessions
│   ├── fallback.mjs                        # Motore di fallback a due fasi per modalità e fallback globale finale (#92)
│   ├── install-guard.mjs                   # Rilevatore doppia installazione e guida copiabile per rimozione manuale
│   ├── ls-client.mjs                       # Client locale ConversationService e risoluzione directory stato apt
│   ├── memory.mjs                          # Indice snello a due livelli, argomenti su richiesta, lock e migrazione senza perdite
│   ├── migration.mjs                       # Migrazione atomica senza perdite tra processi (project-threads -> apt)
│   ├── model-format.mjs                    # Catalogo modelli a due livelli, formattazione impegno e risoluzione inherit
│   ├── slash-commands.mjs                  # Rilevamento inline comandi / e Skill, cache catalogo e builder trigger
│   ├── sqlite-migration.mjs                # Migrazione atomica senza perdite da JSON legacy ad apt.db WAL con backup
│   ├── store.mjs                           # Registro per ambito, sequenze thr-NNN, decisioni, durata e azioni in blocco
│   ├── tasks.mjs                           # Lista attività Coordinator per progetto (tsk-NNN), collegamenti e consistenza 1:N SQLite
│   ├── transcript.mjs                      # Parser Transcript, cache LRU 48MB, task/passaggi asincroni e durata
│   ├── updater.mjs                         # Controllo aggiornamenti su doppio canale e updater locale fast-forward sicuro
│   ├── version-drift.mjs                   # Impronta su 41 file, disallineamento MCP tra processi e ricarica persistente
│   └── watchdog.mjs                        # Pattugliamento non bloccante per progetto in background e recupero blocchi
├── sidecars/threads/
│   ├── sidecar.json                        # Manifest Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Server API locale (rev 41), stato compatto, sonda Claude e route di riassociazione
│   ├── index.html                          # Bacheca APT stile Swarm, banner conflitto/migrazione, impostazioni e anteprima
│   ├── theme.css                           # Token di design con ambito --pt-* (temi chiaro e scuro)
│   └── app.js                              # Polling dal vivo, menu slash, bozza modello, Codex/Claude e UI migrazione
└── tests/*.test.mjs                        # Suite di test Node.js a zero dipendenze
```

### Test

```bash
node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | Licenza: [MIT License](./LICENSE)
