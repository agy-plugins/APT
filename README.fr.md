<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Un espace d'ingénierie parallèle multi-agents pour <strong>Antigravity 2.0 Desktop</strong> : découpez le travail depuis une seule session Coordinator, orchestrez des threads en arrière-plan et centralisez les décisions en attente.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
    <img src="https://img.shields.io/badge/dependencies-z%C3%A9ro%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zéro dépendance" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <strong>Français</strong> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## Vidéo de Présentation

Démo commentée de 52 secondes : le Coordinator découpe et répartit les tâches, les threads s'exécutent dans des Git Worktrees isolés et les décisions en attente sont centralisées dans le panneau.

https://github.com/user-attachments/assets/56eb5b33-3a30-4787-b021-05840e671e81

## 7 Capacités Clés de la 3.x

| Capacité | Description |
| --- | --- |
| 🧭 **Coordinator et orchestration des tâches (cœur)** | Liez la discussion principale comme Coordinator persistant via `/coord` pour décomposer les tâches et orchestrer les sous-agents de façon asynchrone. Les threads de code tournent dans des Git Worktrees isolés, tandis que la recherche et la revue restent en lecture seule ; les threads rendent compte une fois terminés avant la validation de fusion. |
| 🧠 **Base de connaissances et extraction de règles** | Extrait automatiquement conventions, contraintes d'architecture et retours d'expérience dans une mémoire partagée à deux niveaux (index concis toujours chargé et documents thématiques à la demande). Les nouveaux threads héritent de ces règles pour limiter les approximations et dérives. |
| 📥 **File des décisions en attente** | Centralise blocages, validations de fusion et archivages en haut du tableau avec 1 à 3 actions rapides et des instructions complémentaires libres, réduisant les changements de contexte et le coût décisionnel. |
| 📁 **Gestion des dossiers de tâches** | Maintient un dossier structuré par tâche (`tsk-NNN`) suivant threads liés, chronologie d'exécution et documents associés, avec mises à jour IA en arrière-plan et revue par Diff ligne par ligne en cas de conflit ou de mode validation. |
| ✅ **Suivi des tâches et de l'avancement (Todos)** | Agrège les points à traiter dans l'espace Todos avec vues Liste et Gantt (phases / chronologie réelle), synchronisées sans perte dans les deux sens avec les dossiers de tâches et des listes `.md` externes. |
| ✨ **Interface adaptative et ergonomie** | Mise en page réactive entre vues larges et barres latérales étroites, avec citations de texte sélectionné, pièces jointes image, recherche et tri bidirectionnel des archives, interface multilingue et préférences d'affichage persistées. |
| 🤖 **Multi-moteurs et modèles tiers** | Orchestre Antigravity, Codex CLI et Claude Code (en local ou à distance via SSH) depuis une interface unifiée, avec routage par défaut par mode et bascule automatique vers un modèle de secours en cas d'indisponibilité. |

## Flux de Travail Principal

<p align="center">
  <img src="./assets/workflow-fr-light.svg#gh-light-mode-only" width="100%" alt="Flux de Travail Principal de APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-fr-dark.svg#gh-dark-mode-only" width="100%" alt="Flux de Travail Principal de APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>L'humain se concentre sur les décisions clés ; le Coordinator orchestre de façon asynchrone les threads de code, de recherche en lecture seule et de revue avec restitution sur le tableau.</sub></p>

## Démarrage Rapide

> Zéro dépendance d'exécution (`npm install` non requis). Nécessite Node.js >= 22.13.0 (`node:sqlite` intégré) ; les hooks basculent automatiquement sur `agy-node` si le Node système est antérieur.

**Option 1 : installation `npx` (recommandée)** — Clone le plugin dans `~/.gemini/config/plugins/apt` avec vérification et installation des mises à jour intégrées depuis les Paramètres du tableau.

```bash
npx @agy-tools/apt                 # Canal stable (branche main)
npx @agy-tools/apt --channel dev   # Pré-version (branche dev)
npx @agy-tools/apt doctor          # Diagnostic d'environnement (git, Node, détection de double installation)
npx @agy-tools/apt status          # Version, branche et canal de mise à jour
```

<details>
<summary><strong>Option 2 : <code>git clone</code> manuel</strong></summary>

```bash
# macOS / Linux (branche stable main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (branche stable main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ Activer le Plugin | 2️⃣ Épingler le Coordinator | 3️⃣ Ouvrir le Tableau |
| :---: | :---: | :---: |
| Activez **APT** dans **Customizations → Plugins**. | Tapez `/coord` dans le chat principal pour fixer le Coordinator. | Cliquez sur **`+`** en haut à droite pour voir statut, dossiers et tâches. |

<details>
<summary><strong>Référence Technique et Contrats de Protocole (Guide Développeur)</strong></summary>

### Outils MCP du Coordinator (`apt_coordinator`, 9 Outils)

| Outil | Rôle |
| --- | --- |
| `init_project_coordinator` | Lie la session courante en `[Coordinator]`, attache les hooks de cycle de vie et initialise l'index léger `.agents/rules/project-memory.md`. |
| `dispatch_thread` | Lance un thread isolé en arrière-plan (`worktree` / `readonly` / `review`) via Antigravity, `codex` ou `claude` CLI avec isolation Git Worktree optionnelle. |
| `list_threads` | Synchronise et liste les threads actifs ou archivés du projet avec IDs `thr-NNN`, `runState`, progression d'étapes, statut Git et dernier résumé. |
| `get_thread_detail` | Rafraîchit et inspecte métadonnées, statut Git et résumé d'un thread via `thr-NNN` (compatible `#N`) ou UUID de conversation. |
| `send_thread_message` | Envoie une instruction complémentaire à un Worker Thread existant en arrière-plan sans quitter `[Coordinator]`. |
| `archive_thread` | Archive le thread et supprime sûrement Worktree et branche propres et fusionnés (y compris équivalents `cherry-pick`). |
| `update_project_memory` | Gère la mémoire à deux niveaux (`.agents/rules/project-memory.md` `<= 60` lignes et `.agents/memory/<topic>.md`), avec synchronisation automatique des Worktrees actifs. |
| `manage_decisions` | Enregistre, liste, résout ou masque les **Décisions en Attente** épinglées avec boutons rapides et réponses libres (`custom_reply`). |
| `manage_tasks` | Crée, met à jour, associe des threads, termine et archive les tâches par projet (`tsk-NNN`), tout en gérant Dossiers et documents liés. |

### Protocole Central, Matrice de Capacités et Sécurité

- **Protocole et Persistance** : Basé sur les hooks `v20` (`PreInvocation` / `PreToolUse` / `Stop`) et `node:sqlite` WAL natif (`apt.db`), applique l'isolation Fail-Closed `thr-NNN` / `tsk-NNN`, la persistance SSR des 13 préférences `uiPrefs` entre redémarrages (`ui_prefs_persistence`), le découpage IA de la mémoire, la migration atomique `v1.x -> v2.0.0` et la garde contre la double installation (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Espace de Travail et Contrat API (`API rev 41` / `51` Capacités)** : `sidecars/threads/main.mjs` expose `51` `SERVER_CAPABILITIES`, couvrant tâches et étiquettes (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Dossiers et validation Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), espace agrégé Todos (`task_todos_workbench`), contrôles de thread et réveil automatique (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), langue et repli (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`), plus moteurs externes et SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`).
- **Multi-Moteurs, OpenSSH Tri-Mode et Sessions Externes** : Exécute **Antigravity** (`update_steps` et réveil), **Codex CLI** et **Claude Code**, unifiant **Sessions Externes** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) pour la découverte locale en lecture seule et l'archivage doux de `~/.codex/sessions` et `~/.claude/projects`. Claude OpenSSH (`claude-ssh.mjs`) offre l'empaquetage sans disque `stdin_review` (`claude-ssh-packer.mjs` avec ré-empaquetage `reviewContext` sur relances et sérialisation par hôte), les instantanés incrémentaux `remote_mirror` (`claude-ssh-mirror.mjs` avec filtres Couche A `mirrorExcludePatterns` + `.aptmirrorignore`, exemptions Couche B `secretScanExemptPaths`, interrupteur `mirrorContentSecretScanMode` et pullback contrôlé) et le mappage `remote_workspace`.
- **Surveillance de Dérive et Rechargement à Chaud** : `lib/version-drift.mjs` surveille `41` fichiers critiques pour comparer les instantanés MCP inter-processus, conserver les alertes de rechargement et recharger MCP dans l'app (`hot_reload_mcp`).

### Évolution 3.x et Historique

- **v3.1.x** : Espace agrégé Todos (Liste / Gantt et synchro `.md` externe), persistance SSR de 13 `uiPrefs`, repli de modèle par mode et global, démarrage à froid sans dégradation sur 6 projets et Diff ligne par ligne sur conflits View D.
- **v3.0.0** : Uniformisation visuelle du panneau, espace réactif C+D (voies étroites / double volet large) et alignement de la mise en page du dossier de tâche.
- **v2.x & v1.x** : Protocole `v20`, `apt_coordinator` à 9 outils, SQLite WAL `apt.db`, mémoire en couches, support Codex / Claude et transport SSH, plus migration sans perte `v1.x -> v2.0.0` (ancien dossier conservé en lecture seule).

</details>

<details>
<summary><strong>Canal Dev, Structure du Projet et Tests</strong></summary>

### Canal de Développement (`dev`)

Sur une installation Git propre, basculez entre **`stable`** et **`dev`** dans **Paramètres → Version et Mises à jour** ou via CLI / Git :

```bash
npx @agy-tools/apt --channel dev
# Ou basculez une installation existante vers la branche dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Structure du Projet

```text
apt/
├── plugin.json                             # Manifeste du plugin Antigravity 2.0
├── mcp_config.json                         # Déclaration du serveur MCP Coordinator
├── hooks.json                              # Hooks PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logo vectoriel
│   └── workflow-*.svg                      # 20 SVG clair/sombre adaptatifs pour les 10 langues
├── rules/AGENTS.md                         # Règles persistantes Coordinator & Worktree
├── skills/coord/SKILL.md                   # Instructions de la skill /coord
├── mcp/server.mjs                          # Serveur MCP Stdio (apt_coordinator, 9 outils)
├── scripts/
│   ├── hook-handler.mjs                    # Extraction finale, déduplication et synchro v20
│   └── run-hook.{sh,cmd}                   # Lanceurs multiplateformes pour les hooks
├── lib/
│   ├── db.mjs                              # Schéma WAL node:sqlite natif et verrou transactionnel
│   ├── engines/
│   │   ├── index.mjs                       # Registre des moteurs et indicateurs de capacité
│   │   ├── antigravity-engine.mjs          # Adaptateur d'exécution Antigravity LS
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # Découverte locale en lecture seule de ~/.claude/projects
│   │   ├── claude-ssh.mjs                  # Constructeur OpenSSH, mappage de chemins et sonde
│   │   ├── claude-ssh-packer.mjs           # Empaqueteur sans disque stdin_review
│   │   ├── claude-ssh-mirror.mjs           # Synchro incrémentale remote_mirror et GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Pullback contrôlé PT_PULL_V1 et application atomique
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # Moteur de repli en deux phases par mode et global
│   ├── install-guard.mjs                   # Détecteur de double installation et guide de retrait
│   ├── ls-client.mjs                       # Client local ConversationService
│   ├── memory.mjs                          # Index léger deux niveaux, sujets et verrous
│   ├── migration.mjs                       # Migration atomique inter-processus v1.x -> v2.0.0
│   ├── model-format.mjs                    # Catalogue deux niveaux, effort et inherit
│   ├── slash-commands.mjs                  # Découverte de commandes / et Skills inline
│   ├── sqlite-migration.mjs                # Migration sans perte JSON -> apt.db WAL
│   ├── store.mjs                           # Registre isolé, thr-NNN, décisions et uiPrefs
│   ├── tasks.mjs                           # Tâches (tsk-NNN), dossiers et synchro Todos
│   ├── transcript.mjs                      # Analyseur d'historique, cache LRU et durée
│   ├── updater.mjs                         # Vérificateur dual-channel, hot reload et mise à jour
│   ├── version-drift.mjs                   # Surveillance de 41 fichiers et dérive inter-processus
│   └── watchdog.mjs                        # Patrouille en arrière-plan par projet
├── sidecars/threads/
│   ├── sidecar.json                        # Manifeste Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Serveur API local (rev 41, 51 capacités)
│   ├── index.html                          # Tableau APT, dossiers, espace Todos et paramètres
│   ├── theme.css                           # Jetons de style --pt-* (thèmes clair et sombre)
│   └── app.js                              # Polling en direct, 13 uiPrefs, 3 moteurs et état UI
└── tests/*.test.mjs                        # Suite de tests Node.js sans dépendances
```

### Tests

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Communauté : [LINUX DO](https://linux.do) | Licence : [MIT License](./LICENSE)
