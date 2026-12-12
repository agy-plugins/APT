<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Use um único chat Coordinator no <strong>Antigravity 2.0 Desktop</strong> para dividir tarefas, executar agentes em paralelo e reunir as decisões que dependem de você.
  </p>

  <p>
    <img src="https://img.shields.io/badge/version-v3.1.0--rc.3-38BDF8?style=flat-square" alt="Version v3.1.0-rc.3" />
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

Demonstração narrada de 52 segundos: o Coordinator distribui tarefas, os threads rodam em Worktrees isolados e você resolve as decisões pendentes no painel.

https://github.com/user-attachments/assets/0afb7c4b-b6fa-4685-8439-e3a7d2b9e5c9

## 7 Capacidades Principais do 3.x

| Recurso | O que faz |
| --- | --- |
| 🧭 **Coordinator e divisão de tarefas (principal)** | Fixe o chat principal como Coordinator com `/coord`. Ele divide o trabalho e inicia subagentes em segundo plano: alterações de código rodam em Git Worktrees isolados, enquanto pesquisa e revisão rodam em somente leitura. Ao terminar, você aprova o merge. |
| 🧠 **Regras compartilhadas do projeto** | O Coordinator registra convenções e erros passados na memória compartilhada: um índice curto sempre carregado e arquivos temáticos sob demanda. Novos threads herdam essas regras e reduzem suposições. |
| 📥 **Decisões pendentes** | Itens que precisam da sua decisão (bloqueios, merges, arquivamento) ficam no topo do painel, cada um com 1 a 3 opções rápidas ou resposta em texto livre. |
| 📁 **Dossiê da tarefa** | Cada tarefa (`tsk-NNN`) tem um dossiê que registra threads vinculados, linha do tempo e documentos relacionados. A IA pode atualizá-lo em segundo plano, com revisão opcional de Diff linha a linha antes de aplicar. |
| ✅ **Painel de tarefas (Todos)** | A aba Todos reúne pendências de todas as tarefas em Lista ou Gantt, acompanha etapas e tempo real gasto, e sincroniza nos dois sentidos com dossiês e listas `.md` externas. |
| ✨ **Interface prática** | O layout se adapta a painéis largos e estreitos. Cite trechos selecionados, anexe imagens, pesquise e ordene threads arquivados, troque o idioma e mantenha preferências de visualização ao reiniciar. |
| 🤖 **Suporte a terceiros** | Execute threads no Antigravity, Codex CLI ou Claude Code; o Claude Code também roda em máquinas remotas via SSH. Defina modelos padrão por tipo de thread, com troca automática para um modelo reserva quando indisponível. |

## Fluxo de Trabalho Principal

<p align="center">
  <img src="./assets/workflow-pt-light.svg#gh-light-mode-only" width="100%" alt="Fluxo de Trabalho Principal do APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-pt-dark.svg#gh-dark-mode-only" width="100%" alt="Fluxo de Trabalho Principal do APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Você decide. O Coordinator dispara threads de código, leitura e revisão, e os resultados voltam ao painel para ação em um clique.</sub></p>

## Início Rápido

> Sem `npm install`. Requer Node.js >= 22.13.0 (`node:sqlite` integrado); se o Node do sistema for antigo, os hooks usam `agy-node` automaticamente.

**Opção 1: instalação via `npx` (recomendada)** — Clona o repositório em `~/.gemini/config/plugins/apt`, com atualizador integrado para verificar e instalar atualizações direto pelas Configurações do painel.

```bash
npx @agy-tools/apt                 # Canal estável (branch main)
npx @agy-tools/apt --channel dev   # Pré-lançamento (branch dev)
npx @agy-tools/apt doctor          # Diagnóstico (git / Node / detecção de instalação duplicada)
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

### Ferramentas MCP do Coordinator (`apt_coordinator`, 9 Ferramentas)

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

### Protocolo Central, Matriz de Capacidades e Segurança

- **Protocolo e Persistência**: Baseado em hooks `v20` (`PreInvocation` / `PreToolUse` / `Stop`) e `node:sqlite` WAL nativo (`apt.db`), garante isolamento Fail-Closed `thr-NNN` / `tsk-NNN`, persistência SSR das 13 preferências `uiPrefs` entre reinicializações (`ui_prefs_persistence`), divisão assistida por IA da memória, migração atômica `v1.x -> v2.0.0` e guarda contra instalação dupla (`lib/migration.mjs`, `lib/install-guard.mjs`).
- **Bancada e Contrato de API (`API rev 41` / `51` Capacidades)**: `sidecars/threads/main.mjs` expõe `51` `SERVER_CAPABILITIES`, cobrindo tarefas e rótulos (`#39`, `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`), Dossiê e aprovação por Diff (`coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`), bancada agregada de Todos (`task_todos_workbench`), controles de thread e reativação automática (`#40`, `#86`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `thread_unarchive`), idioma e fallback (`ui_language_setting`, `model_fallback_settings`, `hot_reload_mcp`), além de motores externos e SSH (`claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`).
- **Multi-Engine, OpenSSH Tri-Modo e Sessões Externas**: Orquestra **Antigravity** (`update_steps` e reativação), **Codex CLI** e **Claude Code**, unificando **Sessões Externas** (`#73`, `external_sessions_hub` / `claude-external-sessions.mjs`) para descoberta somente leitura e soft-archive local de `~/.codex/sessions` e `~/.claude/projects`. O OpenSSH do Claude (`claude-ssh.mjs`) oferece empacotamento sem disco `stdin_review` (`claude-ssh-packer.mjs` com reempacotamento automático de `reviewContext` em turnos seguintes e serialização por host), snapshots incrementais `remote_mirror` (`claude-ssh-mirror.mjs` com filtros Camada A `mirrorExcludePatterns` + `.aptmirrorignore`, isenções Camada B `secretScanExemptPaths`, alternância `mirrorContentSecretScanMode` e pullback controlado) e mapeamento `remote_workspace`.
- **Monitoramento de Desvio e Recarga a Quente**: `lib/version-drift.mjs` monitora `41` arquivos centrais, sustentando comparação de snapshots MCP entre processos, avisos persistentes de recarga e recarga MCP direta (`hot_reload_mcp`).

### Evolução 3.x e Legado

- **v3.1.x**: Bancada agregada de Todos (Lista / Gantt e sincronia `.md` externa), persistência SSR de 13 `uiPrefs`, fallback de modelo por modo e global, início frio em 6 projetos sem degradação e Diff linha a linha em conflitos da View D.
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
├── mcp/server.mjs                          # Servidor MCP Stdio (apt_coordinator, 9 ferramentas)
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
│   ├── slash-commands.mjs                  # Descoberta de comandos / e Skills inline
│   ├── sqlite-migration.mjs                # Migração sem perdas JSON -> apt.db WAL
│   ├── store.mjs                           # Registro isolado, thr-NNN, decisões e uiPrefs
│   ├── tasks.mjs                           # Tarefas (tsk-NNN), dossiês e sincronia de Todos
│   ├── transcript.mjs                      # Parser de histórico, cache LRU e duração
│   ├── updater.mjs                         # Verificador dual-channel, hot reload e atualizador
│   ├── version-drift.mjs                   # Monitoramento de 41 arquivos e desvio entre processos
│   └── watchdog.mjs                        # Patrulha em segundo plano por projeto
├── sidecars/threads/
│   ├── sidecar.json                        # Manifesto Auxiliary Pane Sidecar
│   ├── package.json
│   ├── main.mjs                            # Servidor API local (rev 41, 51 capacidades)
│   ├── index.html                          # Painel APT, dossiês, bancada Todos e configurações
│   ├── theme.css                           # Tokens visuais --pt-* (temas claro e escuro)
│   └── app.js                              # Polling ao vivo, 13 uiPrefs, 3 motores e estado UI
└── tests/*.test.mjs                        # Suíte de testes Node.js com zero dependências
```

### Testes

```bash
APT_FORBID_DEFAULT_HOST_STATE_DIR=1 node --test tests/*.test.mjs
```

</details>

---

Comunidade: [LINUX DO](https://linux.do) | Licença: [MIT License](./LICENSE)
