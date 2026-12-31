<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Uno spazio di lavoro di ingegneria parallela multi-agente per <strong>Antigravity 2.0 Desktop</strong>: suddividi le attività da una sola sessione Coordinator, orchestra thread in background e centralizza le decisioni in sospeso.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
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

Demo commentata di 52 secondi: il Coordinator suddivide e assegna le attività, i thread lavorano in Git Worktree isolati e le decisioni in sospeso vengono gestite nella bacheca laterale.

https://github.com/user-attachments/assets/7198ddff-1ff8-44e3-8e5e-ff631f6e0d06

## Capacità Chiave

| Modulo | Meccanismo centrale |
| --- | --- |
| 🧭 **Coordinator e orchestrazione dei thread** | Associa un Coordinator persistente tramite `/coord` per avviare in modo asincrono tre tipi di thread: modifica su Git Worktree isolato, analisi in sola lettura e revisione del codice; i risultati tornano per l'approvazione del merge. |
| 🧠 **Knowledge base e sincronizzazione regole** | Mantiene una memoria condivisa a due livelli (indice permanente e file tematici su richiesta), estraendo e iniettando le regole di progetto nei thread per delimitare il contesto e ridurre le allucinazioni. |
| 📥 **Bacheca delle decisioni** | Centralizza blocchi, approvazioni di merge e richieste di archiviazione che richiedono intervento umano, con azioni rapide e campo per risposte personalizzate. |
| 📁 **Gestione dossier attività** | Mantiene automaticamente per ogni attività (`tsk-NNN`) thread collegati, cronologia di esecuzione e documenti di riferimento, con aggiornamento incrementale in background e revisione Diff riga per riga in caso di conflitti o modalità approvazione. |
| ✅ **Gestione attività e avanzamento (Todos)** | Aggrega le voci tra le attività nelle viste Lista e Gantt (fasi / timeline reale), sincronizzate senza perdite in entrambe le direzioni con i dossier e le checklist `.md` esterne. |
| ✨ **Barra laterale e interazione** | Si adatta tra viste ampie divise e barre laterali strette; supporta citazioni da selezione, allegati immagine, ricerca e ordinamento bidirezionale in Archivio, cambio lingua e preferenze persistenti in locale. |
| 🤖 **Multi-motore e modelli di terze parti** | Integra Antigravity, Codex CLI e Claude Code (locale e remoto via SSH), con instradamento predefinito per tipo di thread e fallback automatico in caso di indisponibilità. |

## Architettura e Flusso di Lavoro

<p align="center">
  <img src="./assets/workflow-it-light.svg#gh-light-mode-only" width="100%" alt="Architettura e Flusso di Lavoro di APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-it-dark.svg#gh-dark-mode-only" width="100%" alt="Architettura e Flusso di Lavoro di APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Il Coordinator scompone le attività, sincronizza la knowledge base e orchestra tre tracce parallele; risultati e decisioni in sospeso tornano in bacheca per la revisione.</sub></p>

## Avvio Rapido

> Zero dipendenze runtime (`npm install` non richiesto). Richiede Node.js >= 22.13.0 (`node:sqlite` integrato); gli hook passano automaticamente ad `agy-node` se il Node di sistema è datato.

**Opzione 1: installazione con `npx` (consigliata)** — Clona il plugin in `~/.gemini/config/plugins/apt` con controllo e installazione degli aggiornamenti integrati dalla pagina Impostazioni della bacheca.

```bash
npx @agy-tools/apt                 # Canale stabile (branch main)
npx @agy-tools/apt --channel dev   # Pre-release (branch dev)
npx @agy-tools/apt doctor          # Diagnostica ambiente (git, Node, rilevamento doppia installazione)
npx @agy-tools/apt status          # Versione, branch e canale di aggiornamento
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
| Attiva **APT** in **Customizations → Plugins**. | Scrivi `/coord` nella chat principale per fissare il Coordinator. | Clicca su **`+`** in alto a destra per vedere stato, dossier e da fare. |

<details>
<summary><strong>Riferimento Tecnico e Contratti di Protocollo (Guida Sviluppatore)</strong></summary>

### Strumenti MCP del Coordinator (`apt_coordinator`, 10 Strumenti)

| Strumento | Scopo |
| --- | --- |
| `init_project_coordinator` | Associa la sessione corrente come `[Coordinator]`, collega gli hook di ciclo di vita e inizializza l'indice snello `.agents/rules/project-memory.md`. |
| `dispatch_thread` | Avvia un thread isolato in background (`worktree` / `readonly` / `review`) tramite Antigravity, `codex` o `claude` CLI con isolamento Git Worktree opzionale. |
| `list_threads` | Sincronizza ed elenca i thread attivi o archiviati del progetto con ID `thr-NNN`, `runState`, avanzamento fasi, stato Git e ultimo riepilogo. |
| `get_thread_detail` | Aggiorna e consulta metadati, stato Git e riepilogo di un singolo thread tramite `thr-NNN` (`#N` supportato) o UUID della conversazione. |
| `send_thread_message` | Invia istruzioni di follow-up a un Worker Thread esistente in background senza lasciare `[Coordinator]`. |
| `archive_thread` | Archivia il thread e rimuove in sicurezza Worktree e branch puliti e uniti (inclusi equivalenti `cherry-pick`). |
| `update_project_memory` | Gestisce la memoria a due livelli (`.agents/rules/project-memory.md` `<= 60` righe e `.agents/memory/<topic>.md`), sincronizzando automaticamente i Worktree attivi. |
| `manage_decisions` | Registra, elenca, risolve o nasconde **Decisioni in Sospeso** fissate in bacheca con pulsanti rapidi e risposte libere (`custom_reply`). |
| `manage_tasks` | Crea, aggiorna, collega thread, completa e archivia attività isolate del progetto (`tsk-NNN`), mantenendo Dossier e documenti collegati. |
| `manage_task_todos` | Esegue CRUD per riga (`list` / `insert` / `update` / `delete` / `batch`) sulle attività Markdown del dossier con chiavi stabili. |

### Protocollo Centrale, Matrice Capacità e Sicurezza

- **Protocollo e Persistenza**: Basato su hook `v20` (`PreInvocation` / `PreToolUse` / `Stop`, `DIRECTIVE_VERSION = 28`) e `node:sqlite` WAL nativo (`apt.db`), applica isolamento Fail-Closed `thr-NNN` / `tsk-NNN`, persistenza SSR delle 14 preferenze `uiPrefs` tra riavvii (`ui_prefs_persistence`), suddivisione IA e riordino con un clic della memoria (`memory_tidy`), migrazione atomica `v1.x -> v2.0.0` e guardia contro doppia installazione (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Area di Lavoro e Contratto API (`API rev 52` / `63` Capacità)**: `sidecars/threads/main.mjs` espone `63` `SERVER_CAPABILITIES`, coprendo attività ed etichette (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Dossier e approvazione Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), area aggregata Todos (`task_todos_workbench`), controlli thread e riattivazione automatica (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), lingua, riordino memoria, prompt esterni, skill, aggiornamento e fallback (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`, `memory_tidy`, `update_dismiss_and_fallback`, `detached_bundle_update`, `controlled_sidecar_restart`, `prompt_mounts`, `prompt_mounts_model_filter`, `skills_panel`, `skills_manage`), oltre a motori esterni e SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `remote_access_gateway`, `remote_access_tailscale_serve`, `remote_access_streaming_and_attachments`, `remote_access_client_diagnostics`).
- **Multi-Motore, OpenSSH Tri-Modalità e Sessioni Esterne**: Esegue **Antigravity** (`update_steps` e riattivazione), **Codex CLI** e **Claude Code**, unificando **Sessioni Esterne** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) per la scoperta locale in sola lettura e soft-archive di `~/.codex/sessions` e `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) offre impacchettamento senza disco `stdin_review` (`claude-ssh-packer.mjs` con re-impacchettamento `reviewContext` nei turni successivi e serializzazione per host), snapshot incrementali `remote_mirror` (`claude-ssh-mirror.mjs` con filtri Livello A `mirrorExcludePatterns` + `.aptmirrorignore`, esenzioni Livello B `secretScanExemptPaths`, interruttore `mirrorContentSecretScanMode` e pullback controllato) e mappatura `remote_workspace`.
- **Monitoraggio Deriva e Ricaricamento a Caldo**: `lib/version-drift.mjs` monitora `65` file principali per confrontare snapshot MCP tra processi, mantenere avvisi di ricarica e ricaricare MCP in-app (`hot_reload_mcp`).

### Evoluzione 3.x e Storico

- **v3.2.0-rc.2** (pre-release `dev`): gestione Skill Fase 1 e 2 (`tsk-102` / `tsk-104`, `skills_panel`, `skills_manage`) con terza sottoscheda "Skills" nella Libreria, scansione sicura multi-directory e Windows Junction, visibilità nativa sui 3 motori, sincronia `.agents/.claude/.codex/skills` nei Worktree, ponte leggero nel pannello di invio, importazione di cartelle esterne (copia sicura di progetto / copia globale o Junction con protezione anti-ciclo), attivazione/disattivazione atomica senza perdite tramite `.disabled`, rimozione sicura con sola scollegatura per symlink/Junction, protezione sola lettura `403` per `builtin`/`plugin`, sincronia cache del menu `/` e blocco remoto `403` (`REMOTE_BLOCKED_ROUTES`); doppia salvaguardia per server MCP locali aggregati di terze parti (es. `agy-fast`) che blocca scrittura/esecuzione tramite `PreToolUse` nel Coordinator e nei thread di aggiornamento dossier in sola lettura e impone `cwd` assoluto del Worktree nei prompt e in `rules/AGENTS.md`; e `API rev 52` (`63` capacità / `65` file monitorati).
- **v3.2.0-rc.1** (pre-release `dev`): montaggio di prompt esterni con filtro per modello e stima del picco effettivo di Token per turno tra modelli e ruoli (`tsk-100`, `prompt_mounts`, `prompt_mounts_model_filter`), riordino IA con un clic dell'indice snello e degli argomenti di memoria (`tsk-099`, `memory_tidy`, `DIRECTIVE_VERSION = 28`), updater con adattatore proxy, fallback 403/429, policy di esclusione, worker offline `.bundle.gz` e riavvio controllato del Sidecar (`tsk-096`), strumento MCP `manage_task_todos` (10 strumenti) e merge strutturato Delta Rebase-on-Latest (`#97`), sincronia della traccia companion (`tsk-094`), ridimensionamento colonna sinistra Gantt e 14 `uiPrefs` (`tsk-095`), rafforzamento `atomic-fs` su Windows, correzioni layout stretto iOS APTRemote e `API rev 50` (`61` capacità / `64` file monitorati).
- **v3.1.0**: Modulo opzionale integrato di Accesso Remoto (`#95`: sovraccarico nullo di default, caricamento differito `lib/remote/*`, auto-hosting sicuro Tailscale Serve, allegati da 12 MB, streaming 206 Fail-Closed, gzip asincrono a soglie, riduzione traffico del 99.86% con `sinceStamp`, invio log diagnostici anonimizzati e client nativo iOS 26 Liquid Glass), area aggregata Todos (`#94`: viste Lista / Gantt e sincronia bidirezionale senza perdite con checklist `.md` esterne), avvio multi-progetto senza falsi stati non associati e persistenza SSR di 13 `uiPrefs` (`#93`), Diff riga per riga nei conflitti View D, fallback modello per modalità e globale (`#92`), ottimizzazione concorrenza e memoria (`#90`/`#91`), `API rev 45` (`55` capacità / `55` file monitorati) e rinnovo dei 10 README con 20 SVG di flusso.
- **v3.0.0**: Stile visivo unificato per pannello e schede, area adattiva C+D (corsie strette / doppio pannello largo) e allineamento del layout del Dossier.
- **v2.x & v1.x**: Protocollo `v20`, `apt_coordinator` a 9 strumenti, SQLite WAL `apt.db`, memoria a livelli, supporto Codex / Claude e trasporto SSH, oltre a migrazione senza perdite `v1.x -> v2.0.0` (directory legacy mantenuta in sola lettura).

</details>

<details>
<summary><strong>Canale Dev, Struttura del Progetto e Test</strong></summary>

### Canale di Sviluppo (`dev`)

Su installazioni Git pulite, passa tra **`stable`** e **`dev`** in **Impostazioni → Versione e Aggiornamenti** oppure via CLI / Git:

```bash
npx @agy-tools/apt --channel dev
# Oppure passa un'installazione esistente al branch dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Struttura del Progetto

```text
apt/
├── plugin.json                             # Manifesto del plugin Antigravity 2.0
├── mcp_config.json                         # Registrazione server MCP Coordinator
├── hooks.json                              # Hook PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logo vettoriale
│   └── workflow-*.svg                      # 20 SVG chiaro/scuro adattivi in tutte le 10 lingue
├── rules/AGENTS.md                         # Regole persistenti Coordinator e Worktree
├── skills/coord/SKILL.md                   # Istruzioni della skill /coord
├── mcp/server.mjs                          # Server MCP Stdio (apt_coordinator, 10 strumenti)
├── scripts/
│   ├── hook-handler.mjs                    # Estrazione al completamento, deduplica e sincronia v20
│   └── run-hook.{sh,cmd}                   # Wrapper multipiattaforma per gli hook
├── lib/
│   ├── db.mjs                              # Schema WAL node:sqlite nativo e lock transazionale
│   ├── engines/
│   │   ├── index.mjs                       # Registro motori e flag di capacità
│   │   ├── antigravity-engine.mjs          # Adattatore esecuzione Antigravity LS
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # Scoperta locale in sola lettura di ~/.claude/projects
│   │   ├── claude-ssh.mjs                  # Costruttore OpenSSH, mappatura percorsi e sonda
│   │   ├── claude-ssh-packer.mjs           # Impacchettatore senza disco stdin_review
│   │   ├── claude-ssh-mirror.mjs           # Sincronizzazione incrementale remote_mirror e GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Pullback controllato PT_PULL_V1 e applicazione atomica
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # Motore di fallback in due fasi per modalità e globale
│   ├── install-guard.mjs                   # Rilevatore doppia installazione e guida rimozione
│   ├── ls-client.mjs                       # Client locale ConversationService
│   ├── memory.mjs                          # Indice snello a due livelli, argomenti e lock
│   ├── migration.mjs                       # Migrazione atomica inter-processo v1.x -> v2.0.0
│   ├── model-format.mjs                    # Catalogo a due livelli, effort e inherit
│   ├── remote/                             # Gateway remoto opzionale, Tailscale, stream 206 e diagnostica
│   ├── slash-commands.mjs                  # Scoperta comandi / e Skill inline
│   ├── sqlite-migration.mjs                # Migrazione senza perdite JSON -> apt.db WAL
│   ├── store.mjs                           # Registro isolato, thr-NNN, decisioni e uiPrefs
│   ├── tasks.mjs                           # Attività (tsk-NNN), dossier e sincronia Todos
│   ├── transcript.mjs                      # Parser cronologia, cache LRU e durata
│   ├── prompts.mjs                         # Prompt esterni, filtri modello e picco Token
│   ├── release-bundle.mjs                  # Impacchettatore e verificatore offline .bundle.gz
│   ├── skills.mjs                          # Scansione multi-directory, import, .disabled e rimozione sicura
│   ├── task-todos.mjs                      # CRUD unificato per riga Markdown con chiavi stabili
│   ├── updater.mjs                         # Verifica dual-channel, hot reload e aggiornamento
│   ├── update-worker.mjs                   # Worker isolato di aggiornamento offline
│   ├── version-drift.mjs                   # Monitoraggio 65 file e deriva tra processi
│   └── watchdog.mjs                        # Pattuglia in background per progetto
├── sidecars/threads/
│   ├── sidecar.json                        # Manifesto Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Server API locale (rev 52, 63 capacità)
│   ├── index.html                          # Bacheca APT, dossier, area Todos e impostazioni
│   ├── theme.css                           # Token di stile --pt-* (temi chiaro e scuro)
│   ├── app.js                              # Polling dal vivo, 14 uiPrefs, 3 motori e stato UI
│   └── remote/                             # Pairing, shell e preload shim senza script inline
├── ios/APTRemote/                          # Client nativo SwiftUI iOS 26 Liquid Glass
└── tests/*.test.mjs                        # Suite di test Node.js a zero dipendenze
```

### Test

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | Licenza: [MIT License](./LICENSE)
