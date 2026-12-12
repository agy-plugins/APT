<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Uno spazio di lavoro di ingegneria parallela multi-agente per <strong>Antigravity 2.0 Desktop</strong>: suddividi le attività da una sola sessione Coordinator, orchestra thread in background e centralizza le decisioni in sospeso.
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

Demo commentata di 52 secondi: il Coordinator suddivide e assegna le attività, i thread lavorano in Git Worktree isolati e le decisioni in sospeso vengono gestite nella bacheca laterale.

https://github.com/user-attachments/assets/7198ddff-1ff8-44e3-8e5e-ff631f6e0d06

## 7 Capacità Chiave della 3.x

| Capacità | Descrizione |
| --- | --- |
| 🧭 **Coordinator e orchestrazione attività (cuore)** | Associa la chat principale come Coordinator persistente tramite `/coord` per scomporre il lavoro e orchestrare sotto-agenti in modo asincrono. I thread di modifica codice operano in Git Worktree isolati, mentre ricerca e revisione operano in sola lettura; al termine inviano il resoconto per l'approvazione del merge. |
| 🧠 **Knowledge base ed estrazione regole** | Estrae automaticamente convenzioni di progetto, vincoli architetturali ed esperienza pregressa in una memoria condivisa a due livelli (indice sintetico sempre caricato e documenti tematici su richiesta). I nuovi thread ereditano tali regole per ridurre errori e derive. |
| 📥 **Coda delle decisioni in sospeso** | Centralizza blocchi, approvazioni di merge e conferme di archiviazione in cima alla bacheca con 1–3 azioni rapide e istruzioni personalizzate, riducendo i cambi di contesto e l'onere decisionale. |
| 📁 **Gestione dossier attività** | Mantiene un dossier strutturato per ciascuna attività (`tsk-NNN`) tracciando thread collegati, cronologia di esecuzione e documenti allegati, con aggiornamenti IA in background e revisione Diff riga per riga in caso di conflitti o modalità di approvazione. |
| ✅ **Gestione attività e avanzamento (Todos)** | Aggrega le voci in sospeso tra le attività nell'area Todos con viste Lista e Gantt (fasi / timeline reale), sincronizzate senza perdite in entrambe le direzioni con i dossier e le checklist `.md` esterne. |
| ✨ **Interfaccia adattiva ed ergonomia** | Layout reattivo tra viste ampie e barre laterali strette, con citazioni dal testo selezionato, allegati immagine, ricerca e ordinamento bidirezionale in Archivio, UI multilingua e preferenze di vista persistenti. |
| 🤖 **Multi-motore e modelli di terze parti** | Orchestra Antigravity, Codex CLI e Claude Code (in locale o remoto via SSH) da un'unica interfaccia, con instradamento predefinito per modalità e fallback automatico quando un modello non è disponibile. |

## Flusso di Lavoro Principale

<p align="center">
  <img src="./assets/workflow-it-light.svg#gh-light-mode-only" width="100%" alt="Flusso di Lavoro Principale di APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-it-dark.svg#gh-dark-mode-only" width="100%" alt="Flusso di Lavoro Principale di APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Le persone si concentrano sulle decisioni chiave; il Coordinator orchestra in modo asincrono thread di codice, ricerca in sola lettura e revisione con risultati raccolti in bacheca.</sub></p>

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

### Strumenti MCP del Coordinator (`apt_coordinator`, 9 Strumenti)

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

### Protocollo Centrale, Matrice Capacità e Sicurezza

- **Protocollo e Persistenza**: Basato su hook `v20` (`PreInvocation` / `PreToolUse` / `Stop`) e `node:sqlite` WAL nativo (`apt.db`), applica isolamento Fail-Closed `thr-NNN` / `tsk-NNN`, persistenza SSR delle 13 preferenze `uiPrefs` tra riavvii (`ui_prefs_persistence`), suddivisione IA della memoria, migrazione atomica `v1.x -> v2.0.0` e guardia contro doppia installazione (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Area di Lavoro e Contratto API (`API rev 41` / `51` Capacità)**: `sidecars/threads/main.mjs` espone `51` `SERVER_CAPABILITIES`, coprendo attività ed etichette (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Dossier e approvazione Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), area aggregata Todos (`task_todos_workbench`), controlli thread e riattivazione automatica (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), lingua e fallback (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`), oltre a motori esterni e SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`).
- **Multi-Motore, OpenSSH Tri-Modalità e Sessioni Esterne**: Esegue **Antigravity** (`update_steps` e riattivazione), **Codex CLI** e **Claude Code**, unificando **Sessioni Esterne** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) per la scoperta locale in sola lettura e soft-archive di `~/.codex/sessions` e `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) offre impacchettamento senza disco `stdin_review` (`claude-ssh-packer.mjs` con re-impacchettamento `reviewContext` nei turni successivi e serializzazione per host), snapshot incrementali `remote_mirror` (`claude-ssh-mirror.mjs` con filtri Livello A `mirrorExcludePatterns` + `.aptmirrorignore`, esenzioni Livello B `secretScanExemptPaths`, interruttore `mirrorContentSecretScanMode` e pullback controllato) e mappatura `remote_workspace`.
- **Monitoraggio Deriva e Ricaricamento a Caldo**: `lib/version-drift.mjs` monitora `41` file principali per confrontare snapshot MCP tra processi, mantenere avvisi di ricarica e ricaricare MCP in-app (`hot_reload_mcp`).

### Evoluzione 3.x e Storico

- **v3.1.x**: Area aggregata Todos (Lista / Gantt e sincronia `.md` esterna), persistenza SSR di 13 `uiPrefs`, fallback modello per modalità e globale, avvio a freddo senza degrado su 6 progetti e Diff riga per riga nei conflitti View D.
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
├── mcp/server.mjs                          # Server MCP Stdio (apt_coordinator, 9 strumenti)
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
│   ├── slash-commands.mjs                  # Scoperta comandi / e Skill inline
│   ├── sqlite-migration.mjs                # Migrazione senza perdite JSON -> apt.db WAL
│   ├── store.mjs                           # Registro isolato, thr-NNN, decisioni e uiPrefs
│   ├── tasks.mjs                           # Attività (tsk-NNN), dossier e sincronia Todos
│   ├── transcript.mjs                      # Parser cronologia, cache LRU e durata
│   ├── updater.mjs                         # Verifica dual-channel, hot reload e aggiornamento
│   ├── version-drift.mjs                   # Monitoraggio 41 file e deriva tra processi
│   └── watchdog.mjs                        # Pattuglia in background per progetto
├── sidecars/threads/
│   ├── sidecar.json                        # Manifesto Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Server API locale (rev 41, 51 capacità)
│   ├── index.html                          # Bacheca APT, dossier, area Todos e impostazioni
│   ├── theme.css                           # Token di stile --pt-* (temi chiaro e scuro)
│   └── app.js                              # Polling dal vivo, 13 uiPrefs, 3 motori e stato UI
└── tests/*.test.mjs                        # Suite di test Node.js a zero dipendenze
```

### Test

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | Licenza: [MIT License](./LICENSE)
