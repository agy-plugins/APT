<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Protégez votre attention et gardez le développement parallèle par IA serein et ordonné dans <strong>Antigravity 2.0 Desktop</strong>.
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

Découvrez la démonstration commentée de 52 secondes présentant la répartition par le Coordinator, l'isolation Worktree et les Décisions en Attente.

https://github.com/user-attachments/assets/56eb5b33-3a30-4787-b021-05840e671e81

## Points Forts

| Fonctionnalité | Ce que vous obtenez |
| --- | --- |
| 🧭 **Coordinator Serein** | Gardez votre fenêtre principale centrée sur le cadrage et les décisions, avec archivage groupé en un clic et démarrage à froid sans dégradation sur 6 projets (`#93`, état `booting` et garde de focus). |
| 📋 **Tâches Coordinator (`#39`)** | Espace réactif C+D **`v3.0.0`** (rail gauche jusqu'à `380px`, titres sur 2 lignes, capsule de progression et icône `26px`), **`v3.1.0-rc.2`** Diff ligne par ligne en bannière de conflit View D, **`v3.1.0-rc.3`** carte Prochain Focus View D et tri `Desc/Asc` View B/Archivés, chargement différé et archivage double. |
| 🌿 **Parallélisme sur 3 Voies** | Exécutez des modifications en Worktree, des recherches en lecture seule sans copie et des revues multi-modèles avec durée en temps réel et préréglages dédiés. |
| 🤖 **Antigravity + Codex + Claude Code** | Exécutez sur Antigravity, **Codex CLI** ou **Claude Code** (`#71`) avec défauts par mode, repli par mode et global en **`v3.1.0-rc.2`** (`#92`), sessions externes et soft-archive (`#32`, `#36`). |
| 📥 **Décisions en Attente** | Les threads terminés remontent automatiquement ; agissez via boutons rapides, instructions libres, liens inline `thr-NNN` vers l'aperçu (avec pile de retour) et lecture rapide (`#38`). |
| 👀 **UI Style 1 & Aperçu (`#40`)** | UI Style 1 (6 thèmes et 19 animations), View D `0.00px`, **`v3.1.0-rc.2`** 3 largeurs (`960px`/`1440px`/`Fill`) et `uiPrefs` SSR, **`v3.1.0-rc.3`** **`#94`** espace **Todos** (Liste A / Gantt D, checklists `.md` montées, `rev 41` / `13` `uiPrefs`), saut barre vers View D, `update_steps` et `/skills`. |
| 🧠 **Mémoire Projet en Couches** | Isolation `thr-NNN`, index léger, sujets à la demande, découpage IA, plus **`#90`/`#91`/`#93`** sans tempête disque `/api/state`, single-flight `ListConversations`, caches `O(1)`/`O(K)` et `O(T + M)` et garde anti-course. |
| 🔄 **Migration, Garde & Mise à Jour** | Mise à niveau sans perte v1.x, garde double, reprise sur timeout (`#38`), dérive MCP inter-processus et rechargement persistant (`#41`), et notes EN/ZH 1:1. |

## Flux de Travail Principal

<p align="center">
  <img src="./assets/workflow-fr-light.svg#gh-light-mode-only" width="100%" alt="Flux de Travail Principal de APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-fr-dark.svg#gh-dark-mode-only" width="100%" alt="Flux de Travail Principal de APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Vous décidez, le Coordinator répartit sur les voies Worktree, Lecture seule et Revue, puis les résultats reviennent au tableau pour une action en un clic.</sub></p>

## Démarrage Rapide

> Zéro dépendance externe : l'exécution du plugin APT requiert Node.js >= 22.13.0 pour `node:sqlite` WAL natif (`apt.db`), avec repli automatique `agy-node` dans les hooks (`run-hook.{sh,cmd}`) et sans `npm install`.

**Option 1 : Installation en un clic via `npx` (Recommandé)** — Clone l'historique `.git` complet dans `~/.gemini/config/plugins/apt`, préservant intégralement le module de mise à jour à chaud double canal sans aucun `node_modules` à l'exécution.

```bash
npx @agy-tools/apt                 # Canal stable (branche main par défaut)
npx @agy-tools/apt --channel dev   # Pré-version (branche dev)
npx @agy-tools/apt doctor          # Diagnostic (git, Node >= 22.13.0 / agy-node, garde)
npx @agy-tools/apt status          # État en lecture seule (version, branche, updateChannel)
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
| Activez **APT** dans **Customizations → Plugins**. | Tapez `/coord` dans votre discussion principale pour l'épingler en Coordinator permanent. | Cliquez sur **`+`** dans la barre latérale en haut à droite pour voir l'état en direct, l'aperçu et les décisions. |

<details>
<summary><strong>Guide de Mise à Niveau et de Migration de v1.x vers v2.0.0</strong></summary>

1. **Migration d'État Sans Configuration**: Au premier démarrage d'APT `v2.0.0`, `lib/migration.mjs` acquiert un verrou atomique inter-processus (`.apt-state-migration.lock`) et copie l'état persistant en lecture seule depuis `~/.gemini/antigravity/project-threads/` vers `~/.gemini/antigravity/apt/` (réécrivant les chemins `codex-runs/` et `memories/` dans `registry.json`, vérifiant le nombre de fichiers, les tailles et l'intégrité JSON, tout en laissant l'ancien répertoire intact comme sauvegarde en lecture seule).
2. **Mise à Niveau sur Place vs Répertoire Propre**:
   - Exécuter `git pull` dans le répertoire existant `~/.gemini/config/plugins/project-threads` fonctionne sans faux avertissement de conflit (`legacy_dir_inplace`).
   - Si vous clonez à neuf dans `~/.gemini/config/plugins/apt` alors que `~/.gemini/config/plugins/project-threads` existe toujours, la garde de double installation vous alerte dans l'en-tête, la carte Paramètres et les notifications MCP avec une commande manuelle copiable de suppression (APT ne supprime jamais automatiquement de répertoire de plugin).
3. **Transition d'Ancien Coordinator**: Les Coordinators existants liés en v1.x reçoivent un avis unique `[APT v2.0 Migration Notice]` présentant `apt_coordinator`, ainsi qu'une bannière masquable dans le panneau Threads pour changer de Coordinator (y compris création et bascule vers un nouveau Coordinator en un clic depuis la fenêtre modale de réassociation) ou la fermer définitivement.

</details>

<details>
<summary><strong>Outils MCP et Détails Techniques</strong></summary>

### Outils MCP (`apt_coordinator`, 9 Outils)

| Outil | Rôle |
| --- | --- |
| `init_project_coordinator` | Lie la session courante comme `[Coordinator]`, attache les hooks de cycle de vie et initialise l'index léger `.agents/rules/project-memory.md` avec les règles par défaut de fusion et d'archivage. |
| `dispatch_thread` | Lance un thread isolé en arrière-plan (`worktree` / `readonly` / `review`) via `ConversationService` d'Antigravity, `codex` CLI ou `claude` CLI externe (`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`), en créant un Git Worktree si besoin et en injectant les recommandations de sujets correspondants. |
| `list_threads` | Synchronise et liste les threads actifs ou archivés limités au projet courant avec IDs `thr-NNN` par projet, `runState`, progression des étapes, état Git et dernier résumé. |
| `get_thread_detail` | Rafraîchit et inspecte les métadonnées complètes, l'état Git et le résumé d'un thread unique par `thr-NNN` local au projet (héritage `#N` pris en charge) ou UUID de conversation. |
| `send_thread_message` | Envoie une instruction de suivi en arrière-plan à un Worker Thread existant sans quitter `[Coordinator]`. |
| `archive_thread` | Archive un thread et supprime en toute sécurité son Git Worktree propre déjà fusionné (y compris commits équivalents par `cherry-pick`) ainsi que sa branche. |
| `update_project_memory` | Lit, liste, ajoute, remplace ou supprime la mémoire partagée à deux niveaux : index léger (`.agents/rules/project-memory.md`, `<= 60` lignes) et fichiers thématiques à la demande (`.agents/memory/<topic>.md`), synchronisés automatiquement vers les Worktrees actifs. |
| `manage_decisions` | Enregistre (`add`), liste (`list`), résout (`resolve`) ou masque (`dismiss`) les cartes épinglées **Pending Decisions** avec 1–3 boutons rapides et réponses libres personnalisées (`custom_reply`). |
| `manage_tasks` | Crée (`create`), met à jour (`update`), liste (`list`), lie/délie des threads (`link_thread` / `unlink_thread`), termine (`complete`), archive (`archive`) et gère les dossiers de tâche et documents liés (`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`) pour les tâches Coordinator isolées par projet (`tsk-NNN`). |

### Architecture et Mécanismes du Flux

- **Protocole `v20`, Migration Atomique & Garde de Double Installation (`#33`)**: Protégé par les hooks `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` effectue une migration atomique sans perte inter-processus de l'état `project-threads` vers `apt` avec vérification en zone tampon, retour arrière sur état corrompu et auto-réparation à l'exécution dans `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` analyse `~/.gemini/config/plugins/` pour distinguer une installation unique propre, un `legacy_dir_inplace` bénin et des copies conflictuelles `dual_install` sans jamais supprimer automatiquement, tandis que les anciens Coordinators reçoivent un avis unique `apt_coordinator` et une carte de transition masquable (`POST /api/migration_notice_dismiss`).
- **Tâches Coordinator & Vue Groupée (`#39`)**: Gestion de tâches `tsk-NNN` isolées par projet (`lib/tasks.mjs` et le 9e outil MCP `manage_tasks`) prenant en charge `create`, `update`, `list`, `link_thread` / `unlink_thread`, `complete` et `archive` avec cohérence transactionnelle `node:sqlite` WAL (`lib/db.mjs`). L'`API rev 41` du Sidecar (`51` capacités dont `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp`, `thread_unarchive`, `model_fallback_settings`, `ui_prefs_persistence` et `task_todos_workbench`) ajoute les vues groupée/à plat, la liaison `taskId` à l'envoi, les modales de tâches (avec éditeur de libellés en puces, `#76`), la recherche unifiée dans Archivés sur un vivier d'étiquettes multi-états avec menu déroulant cherchable façon GitHub Issues (qualificateurs `label:`/`-label:`/`is:`/`task:` et troncature `+N`) ainsi que chargement paresseux par lots de 15/20 éléments, le chargement à la demande des threads archivés liés et une modale d'archivage à double bouton (**`Archive Task Only`** vs **`Archive Task & Threads (N)`**) adossée à une pré-vérification fail-closed en direct via `GetConversation` `runState` (concurrence bornée et `archive_thread` `forceWorktree: false`) afin de supprimer en toute sécurité les Worktrees propres fusionnés tout en préservant ceux qui sont modifiés, non fusionnés ou en cours. Le tiroir **Task Dossier** (`#49`, SQLite `v2` + `.agents/tasks/<localId>.md`) offre une vue en 3 onglets (Aperçu / Chronologie / Documents) avec cases à cocher de feuille de route interactives et aperçu Markdown intégré sécurisé limité au dépôt. L'actualisation asynchrone en arrière-plan via session side en lecture seule (`#52`) enregistre les mises à jour avec protection optimiste contre les conflits et archivage silencieux sans bloquer le Coordinator principal. L'édition interactive de tâches dans View D et l'envoi unitaire/multiple `[BOARD_TODO_ADVANCE]` (`#57`) permettent de cocher, ajouter, modifier et supprimer des tâches avec reprise optimiste sur conflit SHA/hash de ligne et transmission directe au Coordinator, tandis que la mise à jour automatique à deux niveaux (`#58`) combine journalisation déterministe sans jeton sur les jalons et organisation en arrière-plan sous verrouillage transactionnel unique par projet, antirécursion et réglages globaux/projet. L'option `requireReview` (`#70`, désactivée par défaut globalement avec surcharge à 3 états par projet) met en attente les brouillons d'IA issus des actualisations en arrière-plan/manuelles et des mises à jour complètes du Coordinator (`update_dossier`) pour une inspection Diff ligne par ligne et une confirmation explicite d'écrasement ou d'abandon (avec confirmation intégrée en cas de base obsolète) dans View D sans bloquer le journal déterministe, tout en affichant l'origine `conflictSource` sur les conflits et diffs (`#79`). La parité View B (`#54`) ajoute l'anneau de fenêtre de contexte avec détail en 9 groupes et `tok/s`, les citations flottantes sur sélection (`Ctrl+L` / `item.textBlock` natif), les pièces jointes double moteur (menu `+` avec collage explicite d'image depuis le presse-papiers et synchronisation renforcée du sélecteur, collage/glisser-déposer plein écran avec filtrage Web/Office/BMP, fichiers Worktree et auto-réparation des capacités dans View B), un bouton de demande de fusion Worktree, des liens cliquables fichier/ligne et un sous-onglet unifié Sessions Externes (Codex & Claude Code) dans Archivés (`#73`) avec vue repliable. En complément pour la `v2.4.0`, APT ajoute le compagnon `#goal-companion` à 6 thèmes SVG avec ambiance sur toute la carte Coordinator, les jetons atomiques de citation en ligne, le dépliage hiérarchique automatique depuis les badges de décision, 21 contrôles repliables unifiés avec préférence d'animation orthogonale (`normal` / `soft` / `off`), l'isolation des `item.error` non fatals Codex (`#55`) ainsi que la réinjection après compactage et le garde-fou d'édition Coordinator (`#56`), et introduit en `v2.6.0` la focalisation parallèle multi-tâches avec une mini-liste repliable de pistes dans `#goal-companion` permettant d'épingler une tâche active ou une piste de thread autonome tout en conservant les alertes globales et les décisions en attente non rattachées.
- **`v3.0.0` Unification Visuelle Style 1, Espace Réactif C+D et Alignement View D (`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: Harmonise cartes, blocs imbriqués, lignes plates au survol, identifiants monospace sans bordure, micropuces, pistes segmentées et contrôles de saisie selon le style trait fin feutré Style 1 (symétrique clair/sombre et `statusTint` actif/inactif) tout en préservant à 100 % les 6 habillages SVG de `#goal-companion`, la mini-liste multipiste et exactement `19` animations `infinite` (`0` `transition: all`). Dote les Fils de Travail d'une disposition réactive C+D à source unique pilotée par `ResizeObserver` (`>= 640px`) + CSS `@container pt-threads` : couloirs d'état non vides sous `640px` et espace maître-détail pleine largeur au-dessus, avec barre de progression en capsule de texte feutrée Scheme 1 de `18px` (`.pt-ctask-master-prog`), rail gauche à hauteur fixe pour 9–10 éléments (`min(640px, calc(100vh - 96px))`), doubles onglets à droite (`Actifs | Archivés`) et icône fantôme de repli `26px` à la demande à droite (`dec-239`, masquant le bouton global redondant en mode large). Aligne le Dossier View D à `0.00px` avec ou sans barre de défilement via `scrollbar-gutter: stable` partagé, convertit `.pt-dossier-tabs` en glissière neutre Style 1 avec tâches épurées (case carrée de complétion vs cercle pointillé d'avancement groupé, poignées discrètes et actions révélées au survol/tactile) et unifie les séparateurs fins dégradés `1px` en haut des sections Aperçu en Direct, Mémoire/Worktree, Archivés/Sessions Externes et filtres par étiquette.
- **`v3.1.0-rc.2` Démarrage à Froid sans Dégradation sur 6 Projets (`#93`), Persistance SSR de 9 Préférences `uiPrefs` (`API rev 40` / `50` Capacités), Diff Ligne par Ligne dans la Bannière de Conflit View D & Ligne Principale `v3.1.0` (`#92` / `#90` / `#91`)** : Supprime le blocage de la boucle d'événements sur `/_sidecar/get-conversation-metadata` via un cache asynchrone, regroupe `ListConversations` en single-flight global inter-projets avec déconnexion `AbortSignal` et backoff exponentiel, ajoute un chemin rapide à 0 thread actif contre les fausses dégradations et associe l'état initial `booting` aux gardes anti-préemption `focus` côté interface pour éliminer tout faux flash de Coordinator non lié sur 6 projets simultanés (`#93`). Enregistre de façon atomique les 9 préférences globales d'apparence et de vue (thème compagnon, animation, largeur, teinte d'état, groupement, 3 sections repliables et onglet Paramètres) dans `settings.json.uiPrefs` avec sauvegarde rapide, hydratation SSR sans scintillement au premier affichage (`pt-client-boot` + `<html data-*>`) et migration unique automatique depuis `localStorage` afin de survivre aux rechargements et changements de port. Réutilise la mise en attente `#70` et le moteur Diff ligne par ligne (avec repli en lecture seule pour les conflits historiques) pour déployer la comparaison Diff en un clic depuis la bannière de conflit View D, aux côtés de la ligne `v3.1.0` (`lib/fallback.mjs` sur 41 fichiers, repli par mode et ultime global `#92` à 7 garde-fous, réutilisation unique/rollback Worktree, exclusion mutuelle bidirectionnelle, sévérité monotone, blocage fail-closed `claude_ssh_secret_detected`, `.o2-fb-pill` et bannière View B ; 3 largeurs `960px`/`1440px`/`Fill`, rail jusqu'à `380px` et titres sur 2 lignes ; barre `#goal-companion` vers View D et liens `thr-NNN` avec pile de retour ; durcissement perf/concurrence `#90`/`#91`).
- **`v3.1.0-rc.3` Espace Agrégé Todos (`#94` / `API rev 41` / `51` Capacités `task_todos_workbench`), Évolution View D, Tri Symétrique & `uiPrefs` à 13 Clés** : Ajoute un 4e onglet principal **Todos** dans la barre supérieure avec double vue (**`Liste d'Exécution Raffinée A | Gantt Double Mode Phases/Temps Réel Raffiné D`**), soutenu par `GET /api/task_todos`, `POST /api/task_todos_action` strictement POST, envoi groupé `[BOARD_TODO_ADVANCE]` inter-tâches et parité zéro-I/O en mode dégradé via `liveTaskRoadmapCache` + `scopeTodoSummaryCache` pour `tasksDigest` et `#cnt-todos`. Prend en charge les fichiers `.md` de l'espace de travail sur liste blanche et les checklists externes multisections `<appDataDir>/brain/<uuid>/*.md` (en ignorant les blocs de code clôturés, avec liens inline/`thr-NNN`/pilules de priorité, sous-notes `Day 1..4` et réécriture bidirectionnelle sans perte d'octets). Modernise les dossiers unitaires View D avec une carte pure Style 1 sans bordure **Prochain Focus** (`.pt-dossier-next-card` avec pilules `thr-NNN` actifs / `dec-NNN` en attente et priorité unifiée), et ajoute des bascules symétriques **`Desc | Asc`** (décroissant par défaut) aux détails View B et au panneau principal **Archivés** (incluant `.pt-arch-sort-mini` en largeur étroite et regroupement des horodatages en bas), le tout connecté à la persistance SSR sur **13 clés `settings.json.uiPrefs`** entre redémarrages (`todoViewMode`, `todoGanttMode`, `detailArchivedSortOrder`, `archivedSortOrder`), tout en conservant `theme.css` à exactement `19` règles `infinite` / `0` `transition: all` et zéro `U+00B7` ou triangles/losanges Unicode dans les 10 README.
- **Archivage par Mode, Nettoyage Groupé & Décisions**: Les threads en lecture seule et Review peuvent s'archiver automatiquement après rapport ; les threads Worktree restent ouverts jusqu'à validation utilisateur et reconnaissent autant les fusions classiques que les commits `cherry-pick` avant de supprimer les Worktrees propres sous `../.worktrees/<repo>/<thread-slug>`. Un bouton d'en-tête **`Archive Ready`** côté Coordinator revérifie côté serveur les Worktrees propres et fusionnés et envoie une requête structurée `[BOARD_ACTION]` d'archivage groupé via `#pt-modal`, tandis que l'onglet Archivés ajoute un filtre **`All / Pending Worktree`** avec compteurs en direct (zéro surcoût de sous-processus LS/Git pour les threads archivés). Les cartes de décision explicites prennent en charge `send_coordinator`, `archive_thread`, `dismiss` et `custom_reply` intégré (avec prise en charge idempotente, audit `dismissReason` / `dismissSource` et suppression de `merge_ready` après résolution), dédupliquées face aux suggestions automatiques de Worktree. Lorsqu'un thread Worker Antigravity archivé est restauré et relancé (`#86`), les hooks `PreInvocation` / `Stop` ainsi que le rapprochement incrémental toutes les 12s `ListConversations` + `transcript.jsonl` (garde anti-fausse-résurrection, migration auto de Coordinator retiré et repli sans erreur si le Worktree est supprimé) le réveillent automatiquement, renvoient `[THREAD_COMPLETION_SYNC]` et mettent à jour le dossier de tâche, complétés par le bouton manuel **`Restaurer`** via `POST /api/thread_unarchive` (POST uniquement).
- **Mémoire Projet Partagée à Deux Couches & Découpage IA**: Maintient `.agents/rules/project-memory.md` comme index léger concis (`<= 60` lignes / `~4KB`) et place les détails par module dans `.agents/memory/<topic>.md` à la demande selon les mots-clés à l'envoi. Prend en charge la migration sans perte en un clic de la mémoire plate héritée (conservant une archive `legacy` vérifiée avec rollback atomique et modale précisant la portée purement locale), une action **`Split with AI`** sur les cartes `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) pour découper en sujets sémantiques et nettoyer `legacy`, des conventions gérées de fusion/archivage et des verrous de fichier par dépôt.
- **Isolation Fail-Closed, Watchdog & Déblocage `update_steps` (`#40`)**: Cloisonne threads, liaisons, décisions et mémoire via les métadonnées en direct `GetConversation` et la racine du dépôt Git (`get_thread_detail`, `send_thread_message` et `archive_thread` exigent une portée projet sauf si `scope: "*"` est passé ; les recherches par `thr-NNN` local au projet et `#N` hérité sont strictement bornées au projet). Un watchdog non bloquant en arrière-plan par projet (`lib/watchdog.mjs`) surveille les exécutions bloquées, les tâches `run_command` longues en arrière-plan et les décalages d'état avec mise en veille, délai de recharge et déduplication atomique. Lors de `dispatch_thread` et des tours suivants, `SendUserCascadeMessage` joint `customAgentSpec` (`AGENT_SURFACE_CLI`) avec un `plannerConfig` concret (et repli fail-open si rejeté par LS) pour débloquer `update_steps` exclusivement pour les threads Worker sans polluer les Coordinators.
- **Modèles sur 3 Modes, Commandes Slash, Télémétrie de Durée & Perf UI (`#36`)**: Sélecteur à deux niveaux famille de modèle + effort de réflexion avec bascule en cours de thread affichant la pilule brouillon **"Next message uses ..."** et réinitialisation en un clic, normalisation unifiée **`Extra High`**, trois valeurs par défaut indépendantes selon le mode (Worktree / Read-Only / Review), résolution native **`inherit` (Suivre le Coordinator)**, autocomplétion intégrée des commandes `/` et Skills (`lib/slash-commands.mjs`) avec sélection en place à clé sans scintillement (`#pt-slash-menu`), suppression du vol de focus par le pointeur (`.is-kb-nav`), injection `[pt-skill-trigger]` et bannières de relais vers la fenêtre principale, ainsi que télémétrie sans RPC supplémentaire pour jetons/compactions et durée cumulée multi-tours, incrémentée en direct et figée à l'archivage. Le tableau de style Swarm s'appuie sur les jetons isolés `--pt-*`, des puces de statut et métadonnées structurées, les vrais noms de projet via `ReadProject`, des mises en page stabilisées `.chat-stream` / `.trace-box`, la préservation du défilement au polling via `beginBoardScrollPreserve` et la réconciliation DOM en place par clé (`#o2-overview-top` / `#o2-threads-list`), une section de threads repliable persistée en `localStorage` tout en gardant `#o2-overview-top` actif, le chargement paresseux par 15/20 des archives, le rafraîchissement en place `data-rel-ts`, des tiroirs intégrés 1:1 **`Preview`** avec arrêt/annulation en direct, ouverture externe **`Open ↗`**, sélecteur de langue d'interface dans Paramètres `Auto / 简体中文 / 繁體中文 / English` avec hydratation sans clignotement et bascule à chaud sans conflit ni rechargement (tout en conservant la langue de conversation des workers, `#78`) et couverture complète des 20 SVG de flux clair/sombre dans les 10 langues.
- **Moteurs CLI Indépendants (Codex CLI & Claude Code `#71`), Transport SSH Tri-Mode (`#72`, `#75`), Paramètres Unifiés & Espace Sessions Externes (`#27`, `#30`-`#32`, `#34`, `#36`, `#73`)**: S'exécute hors d'Antigravity LS directement dans des Git Worktrees isolés (ou portées lecture seule/revue) via `codex exec` / `codex exec resume` et **Claude Code CLI** (`claude -p --output-format stream-json --verbose` / `--resume`, `lib/engines/`). Le chemin Codex dépaquète statiquement les shims npm `codex.js` sous Windows directement vers le binaire natif `codex.exe` (`native-from-shim`) et privilégie un véritable `node.exe` CUI face aux hôtes GUI (avec cache de sonde aligné sur 60s). `lib/engines/codex-external-sessions.mjs` (`#32`) et `lib/engines/claude-external-sessions.mjs` (`#73`) alimentent l'espace unifié **Sessions Externes** (filtrage `All | Codex | Claude`, analyse locale stricte sans connexion SSH implicite lorsque le transport SSH est actif), découvrant les sessions non gérées dans `~/.codex/sessions` et `~/.claude/projects` limitées au dépôt et aux worktrees avec aperçu en lecture seule et commandes copiables `codex resume` / `claude --resume`, tandis que `lib/engines/codex-external-archives.mjs` (`#36`, `#73`) stocke des marqueurs réversibles de soft-archive indexés par moteur et par projet dans SQLite `apt.db` (table `external_codex_archives`, sans modifier `~/.codex/` ni `~/.claude/`), avec court-circuit `stamp` post-autorisation et actions groupées sur la vue filtrée. Le chemin Claude Code fournit une sonde asynchrone (`/api/claude_probe`, état de connexion, validation Git Bash sous Windows et modèles `~/.claude/settings.json`), les modes de permission Worktree (`bypassPermissions` / `acceptEdits` / `auto`, masqués automatiquement dans Paramètres et le tiroir d'envoi lorsqu'ils sont verrouillés par `stdin_review`, `remote_mirror` ou hors Worktree, puis restaurés sans perte au retour), l'effort jusqu'à `xhigh` / `max`, la télémétrie sous-agents, écriture cache/coût USD, les pièces jointes image, la copie `claude --resume` et un transport OpenSSH tri-mode (`stdin_review` sans disque avec empileur diff/fichiers, détection préalable de secrets et plafond d'octets, `POST /api/claude_ssh_preview`, zéro appel SSH implicite lors des paramètres et blocage Worktree/images ; `remote_mirror` via `lib/engines/claude-ssh-mirror.mjs` assurant une synchronisation incrémentale unidirectionnelle par Git bundle/delta vers des instantanés distants isolés débloquant `Read,Grep,Glob` en lecture seule/revue sans montage partagé ni écriture dans `.git/` local, prévisualisation à sec sans SSH et blocage Worktree/images, ainsi que les exclusions en union de Couche A (`mirrorExcludePatterns` et `.aptmirrorignore` à la racine, évitant l'empaquetage et l'analyse de secrets) et les exemptions par chemin exact strictement locales au projet de Couche B (`secretScanExemptPaths`, `#80`, bloquant les fichiers sensibles avec alerte en prévisualisation), ainsi que l'interrupteur explicite local d'analyse de secrets du contenu source sous `remote_mirror` (`mirrorContentSecretScanMode` : `strict` / `off`, `#84`, lu uniquement depuis `settings.json` local, conservant les exclusions `.env`/clés/binaires/Couche A, sautant la mise en cache OID sain en mode `off` et laissant `stdin_review` intact), ainsi que l'édition bidirectionnelle contrôlée `remote_mirror` via `mirrorWriteMode` local (`off` / `review_patch` / `auto_apply`, `#82`, en capsule segmentée unifiée avec indications d'écriture réactives) : débloque `createWorktree: true` avec `Edit`/`Write` verrouillés en `acceptEdits` (sans `Bash`), sans `.git` distant, retour `PT_PULL_V1` vers le Worktree et revue/conflits Diff dans View B via `GET /api/mirror_pullback_detail` et `POST /api/mirror_pullback_action` (POST uniquement) ; plus `remote_workspace` avec correspondance préfixe hôte-vers-POSIX, verrou de concurrence par hôte (per-host) `serialOnly` 409, réempaquetage automatique du `reviewContext` initial sur les relances `stdin_review` et `POST /api/claude_probe` explicite). Paramètres associe une barre d'onglets fixes plaquée sans interstice sous l'en-tête avec fond opaque pleine largeur, des capsules segmentées unifiées et des interrupteurs glissières épurés aux sauvegardes atomiques par mode (`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` (`codex.modeModels.*` / `claude.modeModels.*`), catalogue hors ligne, isolation `worktree_removed`, confirmation `danger-full-access` et installation en liste blanche de `@openai/codex` (`POST /api/codex_install`).
- **Polling Résilient, Chemin Rapide de Lecture, Observabilité & Mise à Jour Bilingue (`#38`)**: Allège `/api/state` avec budget temps de 7s pour instantanés dégradés et carte de reprise après timeout initial (**`Retry Now`**), accélère MCP `manage_decisions(list)` via lecture locale synchrone (zéro RPC LS / processus Git), journalise requêtes lentes et diagnostics processus dans `sidecar.log`, et applique un cache LRU Transcript de 48 Mo + 256 entrées et des caches CLI (Codex et Claude, 16 Mo + 128 entrées chacun) avec stockage `node:sqlite` WAL `apt.db` (`lib/db.mjs`, `lib/sqlite-migration.mjs`) remplaçant les anciens verrous fichier et `sync-claims/`. Associe mises à jour sûres double canal **`stable`** / **`dev`** en `--ff-only` et notes GitHub Release bilingues 1:1 anglais/chinois dans `lib/updater.mjs` (avec borne SemVer et `git_commit_fallback`) à la surveillance de `41` fichiers dans `lib/version-drift.mjs`, la détection `<meta name="pt-client-boot">`, ainsi qu'en `v2.1.1` (`#41`) aux instantanés d'exécution MCP inter-processus (`runtime/mcp-<pid>.json`) et alertes persistantes `pending-reload.json` après redémarrage à chaud du Sidecar — enrichi dans `#81` par le rechargement à chaud MCP intégré via `RefreshMcpServers` / `GetMcpServerStates` (déclenchement automatique fail-open après mise à jour et bouton en un clic `POST /api/hot_reload` dans la bannière et Paramètres, protégé par correspondance exacte `pluginRoot`, garde des appels en cours `mcp-<pid>.inflight.json` et sondage borné sans recharger toute la fenêtre).

</details>

<details>
<summary><strong>Canal Dev, Structure du Projet et Tests</strong></summary>

### Canal Développement & Pré-versions (`dev`)

Vous pouvez basculer entre **`stable`** et **`dev`** dans Sidecar **Settings → Version & Updates** (pour des installations Git propres), ou utiliser la CLI / Git directement :

```bash
# Installer directement le canal dev
npx @agy-tools/apt --channel dev

# Ou cloner directement la branche dev
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# Ou basculer une installation existante vers dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Structure du Projet

```text
apt/
├── plugin.json                             # Manifeste du plugin Antigravity 2.0
├── mcp_config.json                         # Enregistrement du serveur MCP Coordinator
├── hooks.json                              # Hooks de cycle de vie PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logo vectoriel du plugin et du dépôt
│   └── workflow-*.svg                      # 20 diagrammes en 10 langues à 3 voies adaptés aux thèmes clair/sombre
├── rules/AGENTS.md                         # Règles persistantes de Coordinator et d'isolation Worktree
├── skills/coord/SKILL.md                   # Instructions de flux de la skill /coord
├── mcp/server.mjs                          # Serveur MCP stdio (apt-coordinator, 9 outils, avis dérive & conflit)
├── scripts/
│   ├── hook-handler.mjs                    # Extraction de fin, déduplication, avis de migration & renouvellement v20
│   └── run-hook.{sh,cmd}                   # Lanceurs multiplateformes des hooks
├── lib/
│   ├── db.mjs                              # Schéma node:sqlite WAL natif, requêtes préparées, transactions, CAS et métriques
│   ├── engines/
│   │   ├── index.mjs                       # Registre des moteurs d'exécution, capacités & normalisation
│   │   ├── antigravity-engine.mjs          # Adaptateur d'exécution de threads Antigravity LS
│   │   ├── claude-client.mjs               # Sonde asynchrone Claude CLI, vérif Git Bash, auth & résolution des réglages
│   │   ├── claude-engine.mjs               # Exécuteur Claude Code stream-json run/resume, permissions & suivi des coûts
│   │   ├── claude-events.mjs               # Analyseur stream-json Claude, cache LRU 16 Mo & auto-réparation des chemins
│   │   ├── claude-external-sessions.mjs    # Découverte locale et aperçu en lecture seule scopés de ~/.claude/projects
│   │   ├── claude-ssh-mirror.mjs           # Sync incrémentale unidirectionnelle remote_mirror, aperçu sans SSH & GC des instantanés
│   │   ├── claude-ssh-mirror-pullback.mjs  # Retour controle PT_PULL_V1 sans .git, gardes CAS/securite et application atomique
│   │   ├── claude-ssh-packer.mjs           # Empaqueteur stdin_review sans disque, garde secrets & limite d'octets
│   │   ├── claude-ssh.mjs                  # Constructeur OpenSSH, mappage POSIX, arrêt PID distant & sonde manuelle
│   │   ├── codex-engine.mjs                # Exécuteur Codex CLI exec/resume, suivi PID & formatage des libellés
│   │   ├── codex-client.mjs                # Sonde d'environnement sans coût, catalogue hors ligne, auth & installation npm sûre
│   │   ├── codex-events.mjs                # Analyseur JSONL, cache LRU 16 Mo & auto-réparation des chemins
│   │   ├── codex-external-archives.mjs     # Stockage local réversible de soft-archive par projet (Codex & Claude)
│   │   └── codex-external-sessions.mjs     # Découverte et aperçu en lecture seule scopés de ~/.codex/sessions
│   ├── fallback.mjs                        # Moteur de repli en deux phases par mode et ultime global (#92)
│   ├── install-guard.mjs                   # Détecteur de double installation & guide copiable de suppression manuelle
│   ├── ls-client.mjs                       # Client local ConversationService & résolution du dossier d'état apt
│   ├── memory.mjs                          # Index léger 2 couches, sujets à la demande, verrous & migration sans perte
│   ├── migration.mjs                       # Migration atomique sans perte inter-processus (project-threads -> apt)
│   ├── model-format.mjs                    # Catalogue modèles 2 niveaux, formatage d'effort & résolution inherit
│   ├── slash-commands.mjs                  # Découverte inline / & Skills, cache du catalogue & constructeur de déclencheurs
│   ├── sqlite-migration.mjs                # Migration atomique sans perte des JSON hérités vers apt.db WAL avec sauvegarde
│   ├── store.mjs                           # Registre scopé, séquences thr-NNN, décisions, durée & actions groupées
│   ├── tasks.mjs                           # Liste de tâches Coordinator par projet (tsk-NNN), liaisons & cohérence 1:N SQLite
│   ├── transcript.mjs                      # Analyseur Transcript, cache LRU 48 Mo, tâches/étapes async & durée
│   ├── updater.mjs                         # Vérificateur de mises à jour double canal & mise à jour locale fast-forward sûre
│   ├── version-drift.mjs                   # Empreinte sur 41 fichiers, dérive MCP inter-processus et rechargement persistant
│   └── watchdog.mjs                        # Patrouille non bloquante par projet en arrière-plan & reprise sur blocage
├── sidecars/threads/
│   ├── sidecar.json                        # Manifeste Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Serveur API local (rev 41), état compact, sonde Claude & routes de réassociation
│   ├── index.html                          # Tableau APT style Swarm, bannières conflit/migration, paramètres & aperçu
│   ├── theme.css                           # Jetons de design scopés --pt-* (thèmes clair et sombre)
│   └── app.js                              # Polling en direct, menu slash, modèle brouillon, Codex/Claude & UI migration
└── tests/*.test.mjs                        # Suite de tests Node.js sans dépendances
```

### Tests

```bash
node --test tests/*.test.mjs
```

</details>

---

Communauté : [LINUX DO](https://linux.do) | Licence : [MIT License](./LICENSE)
