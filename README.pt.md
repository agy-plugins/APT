<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Um workspace de engenharia paralela multiagente para o <strong>Antigravity 2.0 Desktop</strong>: divida tarefas a partir de uma única sessão Coordinator, orquestre threads em segundo plano e centralize decisões pendentes.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.2.0--rc.2-38BDF8?style=flat-square" alt="Version v3.2.0-rc.2" />
    <img src="https://img.shields.io/badge/dependencies-zero%20(Node.js%20ESM)-34D399?style=flat-square" alt="Zero dependências" />
    <img src="https://img.shields.io/badge/platform-Antigravity%202.0-818CF8?style=flat-square" alt="Antigravity 2.0" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-C084FC?style=flat-square" alt="MIT License" /></a>
  </p>

  <p>
    <a href="./README.md">English</a> | <a href="./README.zh-CN.md">简体中文</a> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.ja.md">日本語</a> | <a href="./README.ko.md">한국어</a> | <strong>Português</strong> | <a href="./README.es.md">Español</a> | <a href="./README.fr.md">Français</a> | <a href="./README.it.md">Italiano</a> | <a href="./README.ru.md">Русский</a>
  </p>
</div>

---

## Vídeo de Apresentação

Demonstração narrada de 52 segundos: o Coordinator divide e distribui tarefas, os threads executam em Git Worktrees isolados e as decisões pendentes são centralizadas no painel lateral.

https://github.com/user-attachments/assets/0afb7c4b-b6fa-4685-8439-e3a7d2b9e5c9

## Capacidades Principais

| Módulo | Mecanismo central |
| --- | --- |
| 🧭 **Coordinator e orquestração de threads** | Fixa um Coordinator persistente via `/coord` para disparar três tipos de threads de modo assíncrono: edição em Git Worktree isolado, diagnóstico somente leitura e revisão de código; os resultados retornam para aprovação do merge. |
| 🧠 **Base de conhecimento e sincronização de regras** | Mantém memória compartilhada em duas camadas (índice permanente e arquivos temáticos sob demanda), extraindo e injetando regras do projeto em cada thread para delimitar o contexto e reduzir alucinações. |
| 📥 **Painel de decisões** | Centraliza bloqueios, aprovações de merge e solicitações de arquivamento que exigem ação humana, com botões rápidos e entrada para resposta personalizada. |
| 📁 **Gestão de dossiês de tarefas** | Mantém automaticamente por tarefa (`tsk-NNN`) threads vinculados, linha do tempo de execução e documentos de referência, com atualização incremental em segundo plano e revisão Diff linha a linha em conflitos ou modo aprovação. |
| ✅ **Painel de pendências e progresso (Todos)** | Agrega pendências entre tarefas nas visualizações Lista e Gantt (fases / linha do tempo real), sincronizadas sem perdas nos dois sentidos com os dossiês e checklists `.md` externos. |
| ✨ **Barra lateral e interação** | Adapta-se entre painéis largos divididos e barras laterais estreitas; suporta citações por seleção, anexos de imagem, busca e ordenação bidirecional no arquivo, troca de idioma e preferências persistidas localmente. |
| 🤖 **Multimotor e modelos de terceiros** | Integra Antigravity, Codex CLI e Claude Code (local e remoto via SSH), com roteamento padrão por tipo de thread e fallback automático em caso de indisponibilidade. |

## Arquitetura e Fluxo de Trabalho

<p align="center">
  <img src="./assets/workflow-pt-light.svg#gh-light-mode-only" width="100%" alt="Arquitetura e Fluxo de Trabalho do APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-pt-dark.svg#gh-dark-mode-only" width="100%" alt="Arquitetura e Fluxo de Trabalho do APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>O Coordinator decompõe tarefas, sincroniza a base de conhecimento e orquestra três trilhas paralelas; resultados e decisões pendentes retornam ao painel para revisão.</sub></p>

## Início Rápido

> Zero dependências em execução (`npm install` não necessário). Requer Node.js >= 22.13.0 (`node:sqlite` integrado); os hooks recorrem automaticamente ao `agy-node` se o Node do sistema for mais antigo.

**Opção 1: instalação via `npx` (recomendada)** — Clona o plugin em `~/.gemini/config/plugins/apt` com verificações e instalação de atualizações integradas pela página de Configurações do painel.

```bash
npx @agy-tools/apt                 # Canal estável (branch main)
npx @agy-tools/apt --channel dev   # Pré-lançamento (branch dev)
npx @agy-tools/apt doctor          # Diagnóstico de ambiente (git, Node, detecção de instalação duplicada)
npx @agy-tools/apt status          # Versão, branch e canal de atualização
```

<details>
<summary><strong>Opção 2: <code>git clone</code> manual</strong></summary>

```bash
# macOS / Linux (branch estável main)
mkdir -p ~/.gemini/config/plugins && git clone https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt
```

```powershell
# Windows PowerShell (branch estável main)
New-Item -ItemType Directory -Force "$HOME\.gemini\config\plugins" | Out-Null; git clone https://github.com/agy-plugins/APT.git "$HOME\.gemini\config\plugins\apt"
```

</details>

| 1️⃣ Ativar Plugin | 2️⃣ Fixar Coordinator | 3️⃣ Abrir o Painel |
| :---: | :---: | :---: |
| Ative **APT** em **Customizations → Plugins**. | Digite `/coord` no chat principal para fixar o Coordinator. | Clique em **`+`** no canto superior direito para ver status, dossiês e tarefas. |

<details>
<summary><strong>Referência Técnica e Contratos de Protocolo (Guia de Desenvolvimento)</strong></summary>

### Ferramentas MCP do Coordinator (`apt_coordinator`, 10 Ferramentas)

| Ferramenta | Finalidade |
| --- | --- |
| `init_project_coordinator` | Vincula a sessão atual como `[Coordinator]`, anexa hooks de ciclo de vida e inicializa o índice enxuto `.agents/rules/project-memory.md`. |
| `dispatch_thread` | Inicia uma thread isolada em segundo plano (`worktree` / `readonly` / `review`) via Antigravity, `codex` ou `claude` CLI com isolamento opcional em Git Worktree. |
| `list_threads` | Sincroniza e lista threads ativas ou arquivadas do projeto com IDs locais `thr-NNN`, `runState`, progresso de etapas, status Git e resumo. |
| `get_thread_detail` | Atualiza e consulta metadados, status Git e resumo de uma thread via `thr-NNN` (suporta `#N` legado) ou UUID da conversa. |
| `send_thread_message` | Envia instruções de acompanhamento para uma Worker Thread existente em segundo plano sem sair do `[Coordinator]`. |
| `archive_thread` | Arquiva a thread e remove com segurança Worktree e branch limpos e mesclados (incluindo equivalentes `cherry-pick`). |
| `update_project_memory` | Gerencia a memória em duas camadas (`.agents/rules/project-memory.md` `<= 60` linhas e `.agents/memory/<topic>.md`), sincronizando Worktrees ativos. |
| `manage_decisions` | Registra, lista, resolve ou oculta **Decisões Pendentes** fixadas no painel com botões rápidos e respostas personalizadas (`custom_reply`). |
| `manage_tasks` | Cria, atualiza, vincula threads, conclui e arquiva tarefas do projeto (`tsk-NNN`), mantendo Dossiês e documentos vinculados. |
| `manage_task_todos` | Executa CRUD por linha (`list` / `insert` / `update` / `delete` / `batch`) em pendências Markdown do dossiê com endereçamento por chave estável. |

### Protocolo Central, Matriz de Capacidades e Segurança

- **Protocolo e Persistência**: Baseado em hooks `v20` (`PreInvocation` / `PreToolUse` / `Stop`, `DIRECTIVE_VERSION = 28`) e `node:sqlite` WAL nativo (`apt.db`), garante isolamento Fail-Closed `thr-NNN` / `tsk-NNN`, persistência SSR das 14 preferências `uiPrefs` entre reinicializações (`ui_prefs_persistence`), divisão assistida por IA e organização com um clique da memória (`memory_tidy`), migração atômica `v1.x -> v2.0.0` e guarda contra instalação dupla (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Bancada e Contrato de API (`API rev 52` / `63` Capacidades)**: `sidecars/threads/main.mjs` expõe `63` `SERVER_CAPABILITIES`, cobrindo tarefas e rótulos (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Dossiê e aprovação por Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), bancada agregada de Todos (`task_todos_workbench`), controles de thread e reativação automática (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), idioma, organização de memória, prompts externos, habilidades, atualizador e fallback (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`, `memory_tidy`, `update_dismiss_and_fallback`, `detached_bundle_update`, `controlled_sidecar_restart`, `prompt_mounts`, `prompt_mounts_model_filter`, `skills_panel`, `skills_manage`), além de motores externos e SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `remote_access_gateway`, `remote_access_tailscale_serve`, `remote_access_streaming_and_attachments`, `remote_access_client_diagnostics`).
- **Multi-Engine, OpenSSH Tri-Modo e Sessões Externas**: Orquestra **Antigravity** (`update_steps` e reativação), **Codex CLI** e **Claude Code**, unificando **Sessões Externas** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) para descoberta somente leitura e soft-archive local de `~/.codex/sessions` e `~/.claude/projects`. O OpenSSH do Claude (`claude-ssh.mjs`) oferece empacotamento sem disco `stdin_review` (`claude-ssh-packer.mjs` com reempacotamento automático de `reviewContext` em turnos seguintes e serialização por host), snapshots incrementais `remote_mirror` (`claude-ssh-mirror.mjs` com filtros Camada A `mirrorExcludePatterns` + `.aptmirrorignore`, isenções Camada B `secretScanExemptPaths`, alternância `mirrorContentSecretScanMode` e pullback controlado) e mapeamento `remote_workspace`.
- **Monitoramento de Desvio e Recarga a Quente**: `lib/version-drift.mjs` monitora `65` arquivos centrais, sustentando comparação de snapshots MCP entre processos, avisos persistentes de recarga e recarga MCP direta (`hot_reload_mcp`).

### Evolução 3.x e Legado

- **v3.2.0-rc.2** (pré-lançamento `dev`): gerenciamento de habilidades Fase 1 e 2 (`tsk-102` / `tsk-104`, `skills_panel`, `skills_manage`) com a terceira subaba "Skills" na Biblioteca, varredura segura de múltiplos diretórios e Windows Junction, visibilidade nativa nos 3 motores, sincronia `.agents/.claude/.codex/skills` em Worktrees, ponte leve no painel de disparo, importação de pastas externas (cópia segura no projeto / cópia global ou Junction com proteção contra autoloop), alternância atômica sem perdas via `.disabled`, exclusão segura apenas desvinculando links simbólicos/Junction, proteção somente leitura `403` para `builtin`/`plugin`, sincronia do cache do menu `/` e bloqueio remoto `403` (`REMOTE_BLOCKED_ROUTES`); dupla salvaguarda para servidores MCP locais agregados de terceiros (como `agy-fast`) bloqueando escrita/execução via `PreToolUse` no Coordinator e em threads somente leitura de atualização de dossiê e exigindo `cwd` absoluto do Worktree em prompts e `rules/AGENTS.md`; e `API rev 52` (`63` capacidades / `65` arquivos monitorados).
- **v3.2.0-rc.1** (pré-lançamento `dev`): montagem de prompts externos com filtragem por padrão de modelo e estimativa de pico de Tokens por turno entre modelos e funções (`tsk-100`, `prompt_mounts`, `prompt_mounts_model_filter`), organização por IA com um clique do índice enxuto e tópicos de memória (`tsk-099`, `memory_tidy`, `DIRECTIVE_VERSION = 28`), atualizador com adaptador proxy, fallback 403/429, política de dispensa, worker offline `.bundle.gz` e reinício controlado do Sidecar (`tsk-096`), ferramenta MCP `manage_task_todos` (10 ferramentas) com mesclagem estruturada Delta Rebase-on-Latest (`#97`), sincronia de trilha do companheiro (`tsk-094`), redimensionamento da coluna esquerda do Gantt e 14 `uiPrefs` (`tsk-095`), reforço `atomic-fs` no Windows, ajustes de layout estreito no iOS APTRemote e `API rev 50` (`61` capacidades / `64` arquivos monitorados).
- **v3.1.0**: Módulo opcional integrado de Acesso Remoto (`#95`: sobrecarga zero por padrão, `lib/remote/*` carregado sob demanda, hospedagem automática segura via Tailscale Serve, anexos de 12 MB, streaming 206 Fail-Closed, gzip assíncrono em camadas, redução de 99.86% de tráfego com `sinceStamp`, envio de diagnóstico anonimizado e cliente nativo iOS 26 Liquid Glass), bancada agregada de Todos (`#94`: Lista / Gantt e sincronia bidirecional sem perdas com `.md` externo), inicialização simultânea em múltiplos projetos sem falso estado não vinculado e persistência SSR de 13 `uiPrefs` (`#93`), Diff linha a linha em conflitos da View D, fallback de modelo por modo e global (`#92`), otimização de concorrência e memória (`#90`/`#91`), `API rev 45` (`55` capacidades / `55` arquivos monitorados) e atualização dos 10 READMEs e 20 SVGs de fluxo.
- **v3.0.0**: Estilo visual unificado no painel e cartões, área responsiva C+D (raias estreitas / painel duplo largo) e alinhamento de layout no Dossiê.
- **v2.x & v1.x**: Protocolo `v20`, `apt_coordinator` com 9 ferramentas, SQLite WAL `apt.db`, memória em camadas, suporte Codex / Claude e SSH, e migração sem perdas `v1.x -> v2.0.0` (diretório legado mantido somente leitura).

</details>

<details>
<summary><strong>Canal Dev, Estrutura do Projeto e Testes</strong></summary>

### Canal de Desenvolvimento (`dev`)

Em instalações Git limpas, alterne entre **`stable`** e **`dev`** em **Configurações → Versão e Atualizações** ou via CLI / Git:

```bash
npx @agy-tools/apt --channel dev
# Ou mude uma instalação existente para a branch dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Estrutura do Projeto

```text
apt/
├── plugin.json                             # Manifesto do plugin Antigravity 2.0
├── mcp_config.json                         # Registro do servidor MCP Coordinator
├── hooks.json                              # Hooks PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logotipo vetorial
│   └── workflow-*.svg                      # 20 SVGs de fluxo claro/escuro nos 10 idiomas
├── rules/AGENTS.md                         # Regras persistentes do Coordinator e Worktree
├── skills/coord/SKILL.md                   # Instruções da skill /coord
├── mcp/server.mjs                          # Servidor MCP Stdio (apt_coordinator, 10 ferramentas)
├── scripts/
│   ├── hook-handler.mjs                    # Extração de conclusão, deduplicação e sincronia v20
│   └── run-hook.{sh,cmd}                   # Wrappers multiplataforma para hooks
├── lib/
│   ├── db.mjs                              # Esquema WAL node:sqlite nativo e trava transacional
│   ├── engines/
│   │   ├── index.mjs                       # Registro de motores e sinalizadores de capacidade
│   │   ├── antigravity-engine.mjs          # Adaptador de execução Antigravity LS
│   │   ├── claude-{client,engine,events}.mjs
│   │   ├── claude-external-sessions.mjs    # Descoberta local somente leitura de ~/.claude/projects
│   │   ├── claude-ssh.mjs                  # Construtor OpenSSH, mapeamento de caminho e sonda manual
│   │   ├── claude-ssh-packer.mjs           # Empacotador sem disco stdin_review
│   │   ├── claude-ssh-mirror.mjs           # Sincronização incremental remote_mirror e GC
│   │   ├── claude-ssh-mirror-pullback.mjs  # Pullback controlado PT_PULL_V1 e aplicação atômica
│   │   ├── codex-{client,engine,events}.mjs
│   │   └── codex-external-{archives,sessions}.mjs
│   ├── fallback.mjs                        # Motor de fallback em duas fases por modo e global
│   ├── install-guard.mjs                   # Detector de instalação dupla e guia de remoção
│   ├── ls-client.mjs                       # Cliente local ConversationService
│   ├── memory.mjs                          # Índice enxuto em duas camadas, tópicos e travas
│   ├── migration.mjs                       # Migração atômica entre processos v1.x -> v2.0.0
│   ├── model-format.mjs                    # Catálogo em dois níveis, esforço e inherit
│   ├── remote/                             # Gateway remoto opcional, Tailscale, streaming 206 e diagnóstico
│   ├── slash-commands.mjs                  # Descoberta de comandos / e Skills inline
│   ├── sqlite-migration.mjs                # Migração sem perdas JSON -> apt.db WAL
│   ├── store.mjs                           # Registro isolado, thr-NNN, decisões e uiPrefs
│   ├── tasks.mjs                           # Tarefas (tsk-NNN), dossiês e sincronia de Todos
│   ├── transcript.mjs                      # Parser de histórico, cache LRU e duração
│   ├── prompts.mjs                         # Prompts externos, filtros de modelo e pico de Tokens
│   ├── release-bundle.mjs                  # Empacotador e verificador offline .bundle.gz
│   ├── skills.mjs                          # Varredura multi-diretório, importação, .disabled e exclusão segura
│   ├── task-todos.mjs                      # CRUD unificado por linha em Markdown com chave estável
│   ├── updater.mjs                         # Verificador dual-channel, hot reload e atualizador
│   ├── update-worker.mjs                   # Worker isolado de atualização offline
│   ├── version-drift.mjs                   # Monitoramento de 65 arquivos e desvio entre processos
│   └── watchdog.mjs                        # Patrulha em segundo plano por projeto
├── sidecars/threads/
│   ├── sidecar.json                        # Manifesto Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Servidor API local (rev 52, 63 capacidades)
│   ├── index.html                          # Painel APT, dossiês, bancada Todos e configurações
│   ├── theme.css                           # Tokens visuais --pt-* (temas claro e escuro)
│   ├── app.js                              # Polling ao vivo, 14 uiPrefs, 3 motores e estado UI
│   └── remote/                             # Pareamento, shell e shim de preload sem script inline
├── ios/APTRemote/                          # Cliente nativo SwiftUI iOS 26 Liquid Glass
└── tests/*.test.mjs                        # Suíte de testes Node.js com zero dependências
```

### Testes

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Comunidade: [LINUX DO](https://linux.do) | Licença: [MIT License](./LICENSE)
