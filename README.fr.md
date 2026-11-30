<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Protégez votre attention et gardez le développement parallèle par IA serein et ordonné dans <strong>Antigravity 2.0 Desktop</strong>.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v2.0.1-38BDF8?style=flat-square" alt="Version v2.0.1" />
    <img src="https://img.shields.io/badge/dependencies-z%C3%A9ro%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zéro dépendance" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <a href="./README.pt.md">Português</a> | <a href="./README.es.md">Español</a> | <strong>Français</strong> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## Points Forts

| Fonctionnalité | Ce que vous obtenez |
| --- | --- |
| 🧭 **Coordinator Serein** | Gardez votre fenêtre principale centrée sur le cadrage et les décisions, avec archivage groupé en un clic pour les Worktrees prêts. |
| 🌿 **Parallélisme sur 3 Voies** | Exécutez des modifications en Worktree, des recherches en lecture seule sans copie et des revues multi-modèles avec durée en temps réel et préréglages dédiés. |
| 🤖 **Antigravity + Codex CLI** | Exécutez des tâches sur Antigravity ou sur **Codex CLI** externe avec défauts par mode, catalogue hors ligne de secours, aperçu intégré et suivi des sessions CLI externes (`#32`). |
| 📥 **Décisions en Attente** | Les threads terminés remontent automatiquement ; agissez via des boutons rapides ou envoyez directement des instructions personnalisées. |
| 👀 **Aperçu Intégré & / Skills** | Inspectez les étapes en direct, déclenchez des `/skills` et commandes, arrêtez des exécutions ou changez de modèle avec indicateur de brouillon pour le message suivant pendant que le watchdog surveille les blocages. |
| 🧠 **Mémoire Projet en Couches** | Isolation stricte `thr-NNN` par projet avec index léger, sujets à la demande et découpage par IA en un clic pour la mémoire héritée. |
| 🔄 **Migration Atomique & Garde** | Mise à niveau sans perte inter-processus depuis v1.x (`project-threads` -> `apt`), garde anti-double installation, création et bascule vers un nouveau Coordinator en un clic et bannières de dérive de rechargement (`#33`, `#35`). |

## Flux de Travail Principal

<p align="center">
  <img src="./assets/workflow-en-light.svg#gh-light-mode-only" width="100%" alt="Flux de Travail Principal de APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-en-dark.svg#gh-dark-mode-only" width="100%" alt="Flux de Travail Principal de APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Vous décidez, le Coordinator répartit sur les voies Worktree, Lecture seule et Revue, puis les résultats reviennent au tableau pour une action en un clic.</sub></p>

## Démarrage Rapide

> Zéro dépendance externe : fonctionne nativement sur le runtime Node.js ESM intégré à Antigravity 2.0 (sans `npm install`).

```bash
# macOS / Linux (branche stable main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (branche stable main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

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
| `dispatch_thread` | Lance un thread isolé en arrière-plan (`worktree` / `readonly` / `review`) via `ConversationService` d'Antigravity ou `codex` CLI externe (`engine`, `reasoningEffort`, `sandboxMode`), en créant un Git Worktree si besoin et en injectant les recommandations de sujets correspondants. |
| `list_threads` | Synchronise et liste les threads actifs ou archivés limités au projet courant avec IDs `thr-NNN` par projet, `runState`, progression des étapes, état Git et dernier résumé. |
| `get_thread_detail` | Rafraîchit et inspecte les métadonnées complètes, l'état Git et le résumé d'un thread unique par `thr-NNN` local au projet (héritage `#N` pris en charge) ou UUID de conversation. |
| `send_thread_message` | Envoie une instruction de suivi en arrière-plan à un Worker Thread existant sans quitter `[Coordinator]`. |
| `archive_thread` | Archive un thread et supprime en toute sécurité son Git Worktree propre déjà fusionné (y compris commits équivalents par `cherry-pick`) ainsi que sa branche. |
| `update_project_memory` | Lit, liste, ajoute, remplace ou supprime la mémoire partagée à deux niveaux : index léger (`.agents/rules/project-memory.md`, `<= 60` lignes) et fichiers thématiques à la demande (`.agents/memory/<topic>.md`), synchronisés automatiquement vers les Worktrees actifs. |
| `manage_decisions` | Enregistre (`add`), liste (`list`), résout (`resolve`) ou masque (`dismiss`) les cartes épinglées **Pending Decisions** avec 1–3 boutons rapides et réponses libres personnalisées (`custom_reply`). |
| `manage_tasks` | Crée (`create`), met à jour (`update`), liste (`list`), lie/délie des threads (`link_thread` / `unlink_thread`), termine (`complete`) ou archive (`archive`) des tâches Coordinator isolées par projet (`tsk-NNN`) regroupant threads actifs et archivés. |

### Architecture et Mécanismes du Flux

- **Protocole `v20`, Migration Atomique & Garde de Double Installation (`#33`)**: Protégé par les hooks `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` effectue une migration atomique sans perte inter-processus de l'état `project-threads` vers `apt` avec vérification en zone tampon, retour arrière sur état corrompu et auto-réparation à l'exécution dans `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` analyse `~/.gemini/config/plugins/` pour distinguer une installation unique propre, un `legacy_dir_inplace` bénin et des copies conflictuelles `dual_install` sans jamais supprimer automatiquement, tandis que les anciens Coordinators reçoivent un avis unique `apt_coordinator` et une carte de transition masquable (`POST /api/migration_notice_dismiss`).
- **Archivage par Mode, Nettoyage Groupé & Décisions**: Les threads en lecture seule et Review peuvent s'archiver automatiquement après rapport ; les threads Worktree restent ouverts jusqu'à validation utilisateur et reconnaissent autant les fusions classiques que les commits `cherry-pick` avant de supprimer les Worktrees propres sous `../.worktrees/<repo>/<thread-slug>`. Un bouton d'en-tête **`Archive Ready`** côté Coordinator revérifie côté serveur les Worktrees propres et fusionnés et envoie une requête structurée `[BOARD_ACTION]` d'archivage groupé via `#pt-modal`, tandis que l'onglet Archivés ajoute un filtre **`All / Pending Worktree`** avec compteurs en direct (zéro surcoût de sous-processus LS/Git pour les threads archivés). Les cartes de décision explicites prennent en charge `send_coordinator`, `archive_thread`, `dismiss` et `custom_reply` intégré (avec prise en charge idempotente et suppression de `merge_ready` après résolution), dédupliquées face aux suggestions automatiques de Worktree.
- **Mémoire Projet Partagée à Deux Couches & Découpage IA**: Maintient `.agents/rules/project-memory.md` comme index léger concis (`<= 60` lignes / `~4KB`) et place les détails par module dans `.agents/memory/<topic>.md` à la demande selon les mots-clés à l'envoi. Prend en charge la migration sans perte en un clic de la mémoire plate héritée (conservant une archive `legacy` vérifiée avec rollback atomique et modale précisant la portée purement locale), une action **`Split with AI`** sur les cartes `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) pour découper en sujets sémantiques et nettoyer `legacy`, des conventions gérées de fusion/archivage et des verrous de fichier par dépôt.
- **Isolation Fail-Closed, Watchdog & Étapes en Direct Anticipées**: Cloisonne threads, liaisons, décisions et mémoire via les métadonnées en direct `GetConversation` et la racine du dépôt Git (`get_thread_detail`, `send_thread_message` et `archive_thread` exigent une portée projet sauf si `scope: "*"` est passé ; les recherches par `thr-NNN` local au projet et `#N` hérité sont strictement bornées au projet). Un watchdog non bloquant en arrière-plan par projet (`lib/watchdog.mjs`) surveille les exécutions bloquées, les tâches `run_command` longues en arrière-plan et les décalages d'état avec mise en veille, délai de recharge et déduplication atomique, tandis que les prompts worker placent en tête le guidage parallèle `update_steps` dès le premier tour pour fiabiliser le suivi en direct.
- **Modèles sur 3 Modes, Commandes Slash, Télémétrie de Durée & Aperçu Natif**: Sélecteur à deux niveaux famille de modèle + effort de réflexion avec bascule en cours de thread affichant la pilule brouillon **"Next message uses ..."** et réinitialisation en un clic, normalisation unifiée **`Extra High`**, trois valeurs par défaut indépendantes selon le mode (Worktree / Read-Only / Review), résolution native **`inherit` (Suivre le Coordinator)**, autocomplétion intégrée des commandes `/` et Skills (`lib/slash-commands.mjs`) avec injection `[pt-skill-trigger]` et bannières de relais vers la fenêtre principale, ainsi que télémétrie sans RPC supplémentaire pour jetons/compactions et durée cumulée multi-tours, incrémentée en direct et figée à l'archivage. Le tableau de style Swarm s'appuie sur les jetons isolés `--pt-*`, des puces de statut et métadonnées structurées, les vrais noms de projet via `ReadProject`, des mises en page stabilisées `.chat-stream` / `.trace-box`, des tiroirs intégrés 1:1 **`Preview`** avec arrêt/annulation en direct, ouverture externe **`Open ↗`** et synchronisation automatique de langue `English / 简体中文 / 繁體中文`.
- **Moteur Codex CLI Indépendant, Paramètres Unifiés & Sessions Externes (`#27`, `#30`, `#31`, `#32`, `#34`)**: S'exécute hors d'Antigravity LS directement dans des Git Worktrees isolés (ou portées lecture seule/revue) via `codex exec` / `codex exec resume` locaux (`lib/engines/`), dépaquetant statiquement les shims npm `codex.js` sous Windows directement vers le binaire natif `codex.exe` (`native-from-shim`) et privilégiant un véritable `node.exe` CUI face aux hôtes GUI (avec cache de sonde aligné sur 60s), tandis que `lib/engines/codex-external-sessions.mjs` (`#32`) découvre en toute sécurité les sessions natives externes non gérées `~/.codex/sessions` strictement limitées au dépôt et aux worktrees du projet avec aperçu en lecture seule et commandes copiables `codex resume`. Unifie les sauvegardes atomiques par mode (`worktree` / `readonly` / `review`) `[Engine] + [Model] + [Effort]` (`codex.modeModels.*`), repli sur catalogue hors ligne (`$CODEX_HOME/models_cache.json` -> `codex debug models --bundled` -> `config.toml`), isolation `worktree_removed`, confirmation `danger-full-access` et installation en liste blanche de `@openai/codex` (`POST /api/codex_install`).
- **Polling Compact, Plafonds Mémoire & Garde de Rechargement sur Dérive**: Allège les charges fréquentes de `/api/state` en omettant les lourds `taskPrompt` / listes archivées / corps de mémoire (avec chargement à la demande et rendu paresseux côté UI), applique un cache LRU Transcript de 48 Mo + 256 entrées, un cache LRU d'événements Codex de 16 Mo + 128 entrées et un nettoyage automatique de `sync-claims/`, et combine des mises à jour sûres sur double canal **`stable`** (`origin/main` / `vX.Y.Z`) / **`dev`** (`origin/dev` pré-versions) en `--ff-only` (jamais `git reset --hard`) avec la surveillance de 30 fichiers de `lib/version-drift.mjs` et la détection bidirectionnelle `<meta name="pt-client-boot">`, affichant une bannière persistante de rechargement dans le tableau et des avis MCP dédupliqués.

</details>

<details>
<summary><strong>Canal Dev, Structure du Projet et Tests</strong></summary>

### Canal Développement & Pré-versions (`dev`)

Vous pouvez basculer entre **`stable`** et **`dev`** dans Sidecar **Settings → Version & Updates** (pour des installations Git propres), ou utiliser Git directement :

```bash
# Cloner directement la branche dev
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
│   └── workflow-*.svg                      # Diagrammes trilingues à 3 voies adaptés aux thèmes clair/sombre
├── rules/AGENTS.md                         # Règles persistantes de Coordinator et d'isolation Worktree
├── skills/coord/SKILL.md                   # Instructions de flux de la skill /coord
├── mcp/server.mjs                          # Serveur MCP stdio (apt-coordinator, 9 outils, avis dérive & conflit)
├── scripts/
│   ├── hook-handler.mjs                    # Extraction de fin, déduplication, avis de migration & renouvellement v20
│   └── run-hook.{sh,cmd}                   # Lanceurs multiplateformes des hooks
├── lib/
│   ├── engines/
│   │   ├── index.mjs                       # Registre des moteurs d'exécution, capacités & normalisation
│   │   ├── antigravity-engine.mjs          # Adaptateur d'exécution de threads Antigravity LS
│   │   ├── codex-engine.mjs                # Exécuteur Codex CLI exec/resume, suivi PID & formatage des libellés
│   │   ├── codex-client.mjs                # Sonde d'environnement sans coût, catalogue hors ligne, auth & installation npm sûre
│   │   ├── codex-events.mjs                # Analyseur JSONL, cache LRU 16 Mo & auto-réparation des chemins
│   │   └── codex-external-sessions.mjs     # Découverte et aperçu en lecture seule scopés de ~/.codex/sessions
│   ├── install-guard.mjs                   # Détecteur de double installation & guide copiable de suppression manuelle
│   ├── ls-client.mjs                       # Client local ConversationService & résolution du dossier d'état apt
│   ├── memory.mjs                          # Index léger 2 couches, sujets à la demande, verrous & migration sans perte
│   ├── migration.mjs                       # Migration atomique sans perte inter-processus (project-threads -> apt)
│   ├── model-format.mjs                    # Catalogue modèles 2 niveaux, formatage d'effort & résolution inherit
│   ├── slash-commands.mjs                  # Découverte inline / & Skills, cache du catalogue & constructeur de déclencheurs
│   ├── store.mjs                           # Registre scopé, séquences thr-NNN, décisions, durée & actions groupées
│   ├── tasks.mjs                           # Liste de tâches Coordinator par projet (tsk-NNN), liaisons & fusion tombstones
│   ├── transcript.mjs                      # Analyseur Transcript, cache LRU 48 Mo, tâches/étapes async & durée
│   ├── updater.mjs                         # Vérificateur de mises à jour double canal & mise à jour locale fast-forward sûre
│   ├── version-drift.mjs                   # Empreinte de démarrage sur 30 fichiers & détecteur de dérive de version
│   └── watchdog.mjs                        # Patrouille non bloquante par projet en arrière-plan & reprise sur blocage
├── sidecars/threads/
│   ├── sidecar.json                        # Manifeste Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Serveur API local (rev 18), état compact, garde d'install & routes de réassociation
│   ├── index.html                          # Tableau APT style Swarm, bannières conflit/migration, paramètres & aperçu
│   ├── theme.css                           # Jetons de design scopés --pt-* (thèmes clair et sombre)
│   └── app.js                              # Polling en direct, menu slash, modèle brouillon, Codex & UI de transition migration
└── tests/*.test.mjs                        # Suite de tests Node.js sans dépendances
```

### Tests

```bash
node --test tests/*.test.mjs
```

</details>

---

Communauté : [LINUX DO](https://linux.do) | Licence : [MIT License](./LICENSE) © 2026 [ShawnJim](https://github.com/ShawnJim)
