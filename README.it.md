<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Proteggi la tua attenzione e mantieni lo sviluppo parallelo con IA calmo e ordinato in <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v2.0.1-38BDF8?style=flat-square" alt="Version v2.0.1" />
    <img src="https://img.shields.io/badge/dependencies-zero%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zero dipendenze" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <strong>Italiano</strong> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## Punti di Forza

| Funzionalità | Cosa ottieni |
| --- | --- |
| 🧭 **Coordinator Calmo** | Mantieni la finestra principale concentrata su perimetro e decisioni, con archiviazione in blocco con un clic per i Worktree pronti. |
| 🌿 **Parallelismo su 3 Tracce** | Esegui modifiche su Worktree, ricerche in sola lettura senza copie e revisioni cross-modello con durata in tempo reale e impostazioni predefinite dedicate. |
| 🤖 **Antigravity + Codex CLI** | Esegui attività su Antigravity o **Codex CLI** esterno con predefiniti per modalità, catalogo offline di fallback, anteprima inline e monitoraggio di sessioni CLI esterne (`#32`). |
| 📥 **Decisioni in Sospeso** | I thread completati inviano automaticamente il riepilogo; agisci con pulsanti rapidi o invia direttamente istruzioni personalizzate. |
| 👀 **Anteprima Inline & / Skills** | Ispeziona i passaggi dal vivo, attiva `/skills` e comandi, interrompi esecuzioni o cambia modello con indicatore di bozza per il prossimo messaggio mentre il watchdog vigila sui blocchi. |
| 🧠 **Memoria Progetto a Livelli** | Isolamento rigoroso `thr-NNN` per progetto con indice snello, argomenti su richiesta e suddivisione tramite IA con un clic per la memoria legacy. |
| 🔄 **Migrazione Atomica & Guardia** | Aggiornamento senza perdite tra processi da v1.x (`project-threads` -> `apt`), guardia contro doppia installazione, creazione e cambio di nuovo Coordinator con un clic e banner di disallineamento al ricaricamento (`#33`, `#35`). |

## Flusso di Lavoro Principale

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="Flusso di Lavoro Principale di APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="Flusso di Lavoro Principale di APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Tu decidi, il Coordinator smista sulle tracce Worktree, Sola Lettura e Revisione, e i risultati tornano sulla bacheca per un'azione con un clic.</sub></p>

## Avvio Rapido

> Zero dipendenze esterne: funziona nativamente sul runtime Node.js ESM integrato in Antigravity 2.0 (nessun `npm install`).

```bash
# macOS / Linux (branch stabile main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (branch stabile main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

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
| `dispatch_thread` | Avvia un thread isolato in background (`worktree` / `readonly` / `review`) tramite `ConversationService` di Antigravity o `codex` CLI esterno (`engine`, `reasoningEffort`, `sandboxMode`), creando un Git Worktree quando necessario e iniettando i suggerimenti di argomenti pertinenti. |
| `list_threads` | Sincronizza ed elenca i thread attivi o archiviati nell'ambito del progetto corrente con ID `thr-NNN` per progetto, `runState`, avanzamento dei passaggi, stato Git e ultimo riepilogo. |
| `get_thread_detail` | Aggiorna e ispeziona metadati completi, stato Git e riepilogo di un singolo thread tramite `thr-NNN` locale del progetto (supportato anche `#N` legacy) o UUID della conversazione. |
| `send_thread_message` | Invia un'istruzione di follow-up in background a un Worker Thread esistente senza uscire da `[Coordinator]`. |
| `archive_thread` | Archivia un thread e rimuove in sicurezza il suo Git Worktree pulito e già unito (inclusi commit equivalenti via `cherry-pick`) insieme al relativo branch. |
| `update_project_memory` | Legge, elenca, accoda, sostituisce o elimina la memoria condivisa a due livelli: indice snello (`.agents/rules/project-memory.md`, `<= 60` righe) e file tematici su richiesta (`.agents/memory/<topic>.md`), sincronizzando automaticamente i Worktree attivi. |
| `manage_decisions` | Registra (`add`), elenca (`list`), risolve (`resolve`) o nasconde (`dismiss`) le schede fissate **Pending Decisions** con supporto a 1–3 pulsanti rapidi e risposte personalizzate in testo libero (`custom_reply`). |
| `manage_tasks` | Crea (`create`), aggiorna (`update`), elenca (`list`), collega/scollega thread (`link_thread` / `unlink_thread`), completa (`complete`) o archivia (`archive`) attività Coordinator isolate per progetto (`tsk-NNN`) che aggregano thread attivi e archiviati. |

### Architettura e Meccanica del Flusso

- **Protocollo `v20`, Migrazione Atomica & Guardia Doppia Installazione (`#33`)**: Protetto da hook `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` esegue una migrazione atomica senza perdite tra processi dallo stato `project-threads` ad `apt` con verifica in staging, rollback in caso di corruzione e autoriparazione a runtime in `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` analizza `~/.gemini/config/plugins/` per distinguere installazioni singole pulite, `legacy_dir_inplace` innocui e copie conflittuali `dual_install` senza mai eliminare file automaticamente, mentre i Coordinator legacy ricevono un avviso una tantum `apt_coordinator` e una scheda di transizione chiudibile (`POST /api/migration_notice_dismiss`).
- **Archiviazione per Modalità, Pulizia in Blocco & Decisioni**: I thread di sola lettura e Review possono archiviarsi autonomamente dopo il report; i thread Worktree restano aperti fino all'accettazione dell'utente e riconoscono sia merge regolari sia commit `cherry-pick` prima di rimuovere Worktree puliti sotto `../.worktrees/<repo>/<thread-slug>`. Un pulsante **`Archive Ready`** nell'intestazione del Coordinator riverifica lato server i Worktree puliti e uniti e invia una richiesta strutturata `[BOARD_ACTION]` di archiviazione in blocco tramite `#pt-modal`, mentre la scheda Archiviati aggiunge un filtro **`All / Pending Worktree`** con conteggi in tempo reale (zero overhead di sottoprocessi LS/Git per i thread archiviati). Le schede decisionali esplicite supportano `send_coordinator`, `archive_thread`, `dismiss` e `custom_reply` inline (con acquisizione idempotente e soppressione di `merge_ready` dopo la risoluzione), deduplicate rispetto ai suggerimenti automatici dei Worktree.
- **Memoria di Progetto Condivisa a Due Livelli & Suddivisione IA**: Mantiene `.agents/rules/project-memory.md` come indice snello conciso (`<= 60` righe / `~4KB`) con dettagli per modulo nei file `.agents/memory/<topic>.md` su richiesta abbinati per parole chiave all'avvio. Supporta la migrazione senza perdite in un clic della memoria piatta legacy (conservando un archivio `legacy` verificato con rollback atomico e un modale che chiarisce l'ambito solo locale), un'azione **`Split with AI`** sulle schede `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) per scomporre in argomenti semantici e pulire `legacy`, convenzioni gestite di merge/archiviazione e lock per repository.
- **Isolamento Fail-Closed, Watchdog & Passaggi Live Anticipati**: Isola thread, associazioni, decisioni e memoria tramite metadati live di `GetConversation` e la root del repository Git (`get_thread_detail`, `send_thread_message` e `archive_thread` richiedono ambito di progetto salvo passando `scope: "*"`; le ricerche `thr-NNN` locali al progetto e `#N` legacy sono strettamente limitate al progetto). Un watchdog non bloccante in background per progetto (`lib/watchdog.mjs`) controlla esecuzioni bloccate, task lunghi `run_command` in background e disallineamenti di stato con posticipo, cooldown e deduplicazione atomica, mentre i prompt dei worker antepongono la guida parallela `update_steps` fin dal primo turno per un tracciamento live più affidabile.
- **Modelli per 3 Modalità, Slash Skills, Telemetria di Durata & Anteprima Nativa**: Selettore a due livelli famiglia modello + livello di ragionamento con cambio a metà thread che mostra il pill di bozza **"Next message uses ..."** e ripristino con un clic, normalizzazione unificata **`Extra High`**, tre predefiniti indipendenti per modalità (Worktree / Read-Only / Review), risoluzione nativa **`inherit` (Segui il Coordinator)**, completamento automatico inline per comandi `/` e Skill (`lib/slash-commands.mjs`) con iniezione `[pt-skill-trigger]` e banner di passaggio alla finestra principale, oltre a telemetria senza RPC extra per token/compattazioni e durata accumulata multi-turno, incrementale dal vivo e congelata all'archiviazione. La bacheca in stile Swarm adotta token isolati `--pt-*`, badge di stato e metadati strutturati, nomi reali del progetto via `ReadProject`, layout stabilizzati `.chat-stream` / `.trace-box`, cassetti inline 1:1 **`Preview`** con arresto/annullamento dal vivo, apertura esterna **`Open ↗`** e sincronizzazione automatica della lingua `English / 简体中文 / 繁體中文`.
- **Motore Codex CLI Indipendente, Impostazioni Unificate & Sessioni Esterne (`#27`, `#30`, `#31`, `#32`, `#34`)**: Esegue al di fuori di Antigravity LS direttamente in Git Worktree isolati (o ambiti sola lettura/revisione) tramite `codex exec` / `codex exec resume` locali (`lib/engines/`), estraendo staticamente gli shim npm `codex.js` su Windows direttamente verso il binario nativo `codex.exe` (`native-from-shim`) e preferendo un vero `node.exe` CUI rispetto a host GUI (con cache di probe allineata a 60s), mentre `lib/engines/codex-external-sessions.mjs` (`#32`) individua in sicurezza le sessioni native esterne non gestite `~/.codex/sessions` limitate rigorosamente al repository e ai worktree del progetto con anteprima in sola lettura e suggerimenti copiabili `codex resume`. Unifica salvataggi atomici per modalità (`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` (`codex.modeModels.*`), catalogo offline di fallback (`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`), isolamento `worktree_removed`, conferma `danger-full-access` e installazione autorizzata di `@openai/codex` (`POST /api/codex_install`).
- **Polling Compatto, Limiti di Memoria & Guardia di Ricarica da Disallineamento**: Alleggerisce i payload frequenti `/api/state` omettendo `taskPrompt` pesanti / elenchi archiviati / corpi di memoria (con recupero su richiesta e rendering differito nell'UI), applica una cache LRU Transcript da 48 MB + 256 voci, una cache LRU eventi Codex da 16 MB + 128 voci e pulizia automatica di `sync-claims/`, e abbina aggiornamenti sicuri su doppio canale **`stable`** (`origin/main` / `vX.Y.Z`) / **`dev`** (`origin/dev` pre-release) via `--ff-only` (mai `git reset --hard`) al monitoraggio di 30 file in `lib/version-drift.mjs` e rilevamento bidirezionale `<meta name="pt-client-boot">`, mostrando un banner persistente di ricarica nella bacheca e avvisi MCP deduplicati.

</details>

<details>
<summary><strong>Canale Dev, Struttura del Progetto e Test</strong></summary>

### Canale di Sviluppo e Pre-Release (`dev`)

Puoi passare tra **`stable`** e **`dev`** in Sidecar **Settings → Version & Updates** (per installazioni Git pulite), oppure usare Git direttamente:

```bash
# Clona direttamente il branch dev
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
│   └── workflow-*.svg                      # Diagrammi trilingue a 3 tracce adattivi al tema (chiaro/scuro)
├── rules/AGENTS.md                         # Regole persistenti di Coordinator e isolamento Worktree
├── skills/coord/SKILL.md                   # Istruzioni del flusso di lavoro per la skill /coord
├── mcp/server.mjs                          # Server MCP stdio (apt-coordinator, 9 strumenti, avvisi disallineamento e conflitto)
├── scripts/
│   ├── hook-handler.mjs                    # Estrazione completamento, deduplicazione, avviso migrazione e rinnovo v20
│   └── run-hook.{sh,cmd}                   # Wrapper multipiattaforma per l'avvio degli hook
├── lib/
│   ├── engines/
│   │   ├── index.mjs                       # Registro motori di esecuzione, flag di capacità e normalizzazione
│   │   ├── antigravity-engine.mjs          # Adattatore esecuzione thread Antigravity LS
│   │   ├── codex-engine.mjs                # Runner Codex CLI exec/resume, tracciamento PID e formattazione etichette
│   │   ├── codex-client.mjs                # Probe ambiente a costo zero, catalogo offline, auth e installer npm sicuro
│   │   ├── codex-events.mjs                # Parser flusso JSONL, cache LRU 16MB e autoriparazione percorsi
│   │   └── codex-external-sessions.mjs     # Ricerca e anteprima in sola lettura per ambito di ~/.codex/sessions
│   ├── install-guard.mjs                   # Rilevatore doppia installazione e guida copiabile per rimozione manuale
│   ├── ls-client.mjs                       # Client locale ConversationService e risoluzione directory stato apt
│   ├── memory.mjs                          # Indice snello a due livelli, argomenti su richiesta, lock e migrazione senza perdite
│   ├── migration.mjs                       # Migrazione atomica senza perdite tra processi (project-threads -> apt)
│   ├── model-format.mjs                    # Catalogo modelli a due livelli, formattazione impegno e risoluzione inherit
│   ├── slash-commands.mjs                  # Rilevamento inline comandi / e Skill, cache catalogo e builder trigger
│   ├── store.mjs                           # Registro per ambito, sequenze thr-NNN, decisioni, durata e azioni in blocco
│   ├── tasks.mjs                           # Lista attività Coordinator per progetto (tsk-NNN), collegamenti e merge tombstone
│   ├── transcript.mjs                      # Parser Transcript, cache LRU 48MB, task/passaggi asincroni e durata
│   ├── updater.mjs                         # Controllo aggiornamenti su doppio canale e updater locale fast-forward sicuro
│   ├── version-drift.mjs                   # Impronta di avvio su 30 file e rilevatore ricarica per disallineamento
│   └── watchdog.mjs                        # Pattugliamento non bloccante per progetto in background e recupero blocchi
├── sidecars/threads/
│   ├── sidecar.json                        # Manifest Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Server API locale (rev 20), stato compatto, guardia installazione e route di riassociazione
│   ├── index.html                          # Bacheca APT stile Swarm, banner conflitto/migrazione, impostazioni e anteprima
│   ├── theme.css                           # Token di design con ambito --pt-* (temi chiaro e scuro)
│   └── app.js                              # Polling dal vivo, menu slash, bozza modello, Codex e UI transizione migrazione
└── tests/*.test.mjs                        # Suite di test Node.js a zero dipendenze
```

### Test

```bash
node --test tests/*.test.mjs
```

</details>

---

Community: [LINUX DO](https://linux.do) | Licenza: [MIT License](./LICENSE) © 2026 [ShawnJim](https://github.com/ShawnJim)
