<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="APT Logo" />

  <h1>APT (Antigravity Project Threads)</h1>

  <p>
    Proteja sua atenção e mantenha o desenvolvimento paralelo com IA calmo e organizado no <strong>Antigravity 2.0 Desktop</strong>.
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

Assista à demonstração narrada de 52 segundos sobre o despacho pelo Coordinator, isolamento com Worktree e Decisões Pendentes.

https://github.com/user-attachments/assets/0afb7c4b-b6fa-4685-8439-e3a7d2b9e5c9

## Destaques

| Recurso | O que você ganha |
| --- | --- |
| 🧭 **Coordinator Calmo** | Mantenha a janela principal focada em escopo e decisões, com arquivamento em lote em um clique e início frio sem degradação em 6 projetos (`#93`, estado `booting` e guarda contra corrida de foco). |
| 📋 **Tarefas do Coordinator (`#39`)** | Bancada responsiva C+D **`v3.0.0`** (trilha esquerda até `380px`, títulos em 2 linhas, cápsula de progresso e ícone `26px`), **`v3.1.0-rc.2`** Diff linha a linha em conflitos da View D, **`v3.1.0-rc.3`** cartão Próximo Foco na View D e ordenação `Desc/Asc` na View B/Arquivadas, carga preguiçosa e arquivamento duplo. |
| 🌿 **Paralelismo em 3 Trilhas** | Execute edições em Worktree, pesquisas somente leitura sem cópia e revisões entre modelos com duração em tempo real e padrões dedicados. |
| 🤖 **Antigravity + Codex + Claude Code** | Execute no Antigravity, **Codex CLI** ou **Claude Code** (`#71`) com padrões por modo, fallback por modo e global na **`v3.1.0-rc.2`** (`#92`), sessões externas e soft-archive (`#32`, `#36`). |
| 📥 **Decisões Pendentes** | Threads concluídas reportam automaticamente; aja com botões rápidos, respostas livres, links inline `thr-NNN` para pré-visualização (com pilha de retorno) e leitura rápida (`#38`). |
| 👀 **UI Style 1 & Pré-visualização (`#40`)** | Visual Style 1 (6 skins e 19 animações), View D `0.00px`, **`v3.1.0-rc.2`** 3 larguras (`960px`/`1440px`/`Fill`) e `uiPrefs` SSR, **`v3.1.0-rc.3`** **`#94`** bancada **Todos** (Lista A / Gantt D, checklists `.md` montados, `rev 41` / `13` `uiPrefs`), barra até a View D, `update_steps` e `/skills`. |
| 🧠 **Memória de Projeto em Camadas** | Isolamento `thr-NNN`, índice enxuto, tópicos sob demanda, divisão com IA, além de **`#90`/`#91`/`#93`** sem leitura em rajada em `/api/state`, single-flight em `ListConversations`, caches `O(1)`/`O(K)` e `O(T + M)` e guarda de corrida. |
| 🔄 **Migração, Guarda e Atualizador** | Migração sem perdas v1.x, guarda dupla, recuperação de timeout (`#38`), detecção de desvio MCP entre processos e recarga persistente (`#41`), e notas EN/ZH 1:1. |

## Fluxo de Trabalho Principal

<p align="center">
  <img src="./assets/workflow-pt-light.svg#gh-light-mode-only" width="100%" alt="Fluxo de Trabalho Principal do APT (Antigravity Project Threads)" />
  <img src="./assets/workflow-pt-dark.svg#gh-dark-mode-only" width="100%" alt="Fluxo de Trabalho Principal do APT (Antigravity Project Threads)" />
</p>
<p align="center"><sub>Você decide, o Coordinator distribui entre as trilhas Worktree, Somente Leitura e Revisão, e os resultados voltam para o painel para ação em um clique.</sub></p>

## Início Rápido

> Zero dependências externas: a execução do plugin APT requer Node.js >= 22.13.0 para `node:sqlite` WAL nativo (`apt.db`), com fallback automático `agy-node` nos hooks (`run-hook.{sh,cmd}`) e sem `npm install`.

**Opção 1: Instalação em um clique via `npx` (Recomendado)** — Clona o histórico `.git` completo em `~/.gemini/config/plugins/apt`, preservando integralmente o atualizador quente em dois canais sem instalar nenhum `node_modules` em tempo de execução.

```bash
npx @agy-tools/apt                 # Canal estável (branch main padrão)
npx @agy-tools/apt --channel dev   # Pré-lançamento (branch dev)
npx @agy-tools/apt doctor          # Diagnóstico (git, Node >= 22.13.0 / agy-node, guarda)
npx @agy-tools/apt status          # Status somente leitura (versão, branch, updateChannel)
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
| Ative **APT** em **Customizations → Plugins**. | Digite `/coord` no chat principal para fixá-lo como Coordinator permanente. | Clique em **`+`** na barra lateral superior direita para ver status ao vivo, pré-visualização e decisões. |

<details>
<summary><strong>Guia de Atualização e Migração da v1.x para v2.0.0</strong></summary>

1. **Migração de Estado Sem Configuração**: Na primeira inicialização do APT `v2.0.0`, `lib/migration.mjs` adquire um bloqueio atômico entre processos (`.apt-state-migration.lock`) e copia o estado persistente em modo somente leitura de `~/.gemini/antigravity/project-threads/` para `~/.gemini/antigravity/apt/` (reescrevendo caminhos `codex-runs/` e `memories/` dentro de `registry.json`, verificando contagens/tamanhos/integridade JSON e preservando o diretório legado intacto como backup somente leitura).
2. **Atualização In-Place vs. Diretório Limpo**:
   - Executar `git pull` dentro do diretório existente `~/.gemini/config/plugins/project-threads` funciona normalmente sem falsos alertas de conflito (`legacy_dir_inplace`).
   - Se você clonar do zero em `~/.gemini/config/plugins/apt` enquanto `~/.gemini/config/plugins/project-threads` ainda existir, a guarda de instalação dupla alerta no cabeçalho, no cartão de Configurações e nos avisos MCP com um comando copiável de remoção manual (o APT nunca exclui diretórios de plugin automaticamente).
3. **Transição de Coordinator Legado**: Coordinators existentes vinculados na v1.x recebem um aviso único `[APT v2.0 Migration Notice]` apresentando `apt_coordinator`, além de um banner dispensável no painel Threads para trocar de Coordinator (incluindo criação e troca de novo Coordinator em um clique dentro do modal de revinculação) ou dispensar permanentemente.

</details>

<details>
<summary><strong>Ferramentas MCP e Detalhes Técnicos</strong></summary>

### Ferramentas MCP (`apt_coordinator`, 9 Ferramentas)

| Ferramenta | Finalidade |
| --- | --- |
| `init_project_coordinator` | Vincula a sessão atual como `[Coordinator]`, anexa hooks de ciclo de vida e inicializa o índice enxuto `.agents/rules/project-memory.md` com regras padrão de merge e arquivamento. |
| `dispatch_thread` | Inicia uma thread isolada em segundo plano (`worktree` / `readonly` / `review`) via `ConversationService` do Antigravity, `codex` CLI ou `claude` CLI externa (`engine`, `reasoningEffort`, `sandboxMode`, `permissionMode`), criando uma Git Worktree quando necessário e injetando recomendações de tópicos correspondentes. |
| `list_threads` | Sincroniza e lista threads ativas ou arquivadas no escopo do projeto atual com IDs `thr-NNN` por projeto, `runState`, progresso de etapas, status Git e resumo mais recente. |
| `get_thread_detail` | Atualiza e inspeciona metadados completos, status Git e resumo de uma única thread por `thr-NNN` local do projeto (`#N` legado compatível) ou UUID da conversa. |
| `send_thread_message` | Envia uma instrução de acompanhamento para uma Worker Thread existente em segundo plano sem sair de `[Coordinator]`. |
| `archive_thread` | Arquiva uma thread e remove com segurança sua Git Worktree limpa e já mesclada (incluindo commits equivalentes via `cherry-pick`) e sua branch. |
| `update_project_memory` | Lê, lista, acrescenta, substitui ou exclui memória compartilhada em duas camadas: índice enxuto (`.agents/rules/project-memory.md`, `<= 60` linhas) e arquivos de tópico sob demanda (`.agents/memory/<topic>.md`), sincronizando Worktrees ativas automaticamente. |
| `manage_decisions` | Registra (`add`), lista (`list`), resolve (`resolve`) ou oculta (`dismiss`) cartões fixados de **Pending Decisions** com suporte a 1–3 botões rápidos e respostas personalizadas em texto livre (`custom_reply`). |
| `manage_tasks` | Cria (`create`), atualiza (`update`), lista (`list`), vincula/desvincula threads (`link_thread` / `unlink_thread`), conclui (`complete`), arquiva (`archive`) e gerencia dossiês e documentos vinculados (`get_dossier` / `update_dossier` / `attach_doc` / `detach_doc`) para tarefas do Coordinator isoladas por projeto (`tsk-NNN`). |

### Arquitetura e Mecânica do Fluxo

- **Protocolo `v20`, Migração Atômica e Guarda de Instalação Dupla (`#33`)**: Protegido por hooks `PreInvocation` / `PreToolUse` / `Stop`. `lib/migration.mjs` executa migração atômica sem perdas entre processos do estado `project-threads` para `apt` com verificação em staging, rollback em estado corrompido e autorreparação em tempo de execução em `loadRegistry()` / `codex-events.mjs`. `lib/install-guard.mjs` analisa `~/.gemini/config/plugins/` para distinguir instalações únicas limpas, `legacy_dir_inplace` benigno e cópias conflitantes `dual_install` sem excluir arquivos automaticamente, enquanto Coordinators legados recebem um aviso único `apt_coordinator` e um cartão de transição dispensável no painel (`POST /api/migration_notice_dismiss`).
- **Tarefas do Coordinator e Painel Agrupado (`#39`)**: Gerenciamento de tarefas `tsk-NNN` isoladas por projeto (`lib/tasks.mjs` e a 9ª ferramenta MCP `manage_tasks`) suportando `create`, `update`, `list`, `link_thread` / `unlink_thread`, `complete` e `archive` com consistência transacional em `node:sqlite` WAL (`lib/db.mjs`). A `API rev 41` do Sidecar (`51` capacidades incluindo `coordinator_tasks`, `coordinator_task_labels`, `coordinator_task_archive_threads`, `coordinator_task_dossier`, `task_dossier_background_refresh`, `task_dossier_todo_edit`, `task_dossier_todo_advance`, `task_dossier_todo_reorder`, `task_dossier_review_approval`, `thread_context_detail`, `thread_message_quotes`, `thread_attachments`, `thread_worktree_merge_request`, `claude_engine`, `claude_ssh_transport`, `claude_ssh_remote_mirror`, `claude_ssh_mirror_filters`, `claude_ssh_mirror_content_scan_toggle`, `claude_ssh_remote_mirror_write`, `external_sessions_hub`, `ui_language_setting`, `hot_reload_mcp`, `thread_unarchive`, `model_fallback_settings`, `ui_prefs_persistence` e `task_todos_workbench`) adiciona visões agrupada/plana, vínculo `taskId` na gaveta de despacho, modais de tarefa (com editor de tags em chips, `#76`), busca unificada em Arquivadas com pool de rótulos entre estados e menu suspenso pesquisável estilo GitHub Issues (qualificadores `label:`/`-label:`/`is:`/`task:` e truncamento `+N`) além de carregamento preguiçoso em lotes de 15/20 itens, carregamento sob demanda de threads arquivadas vinculadas e modal de arquivamento com dois botões (**`Archive Task Only`** vs **`Archive Task & Threads (N)`**) apoiado por verificação prévia fail-closed ao vivo via `GetConversation` `runState` (concorrência limitada e `archive_thread` `forceWorktree: false`) para limpar com segurança Worktrees limpas e mescladas preservando Worktrees sujas, não mescladas ou em execução. A gaveta **Task Dossier** (`#49`, SQLite `v2` + `.agents/tasks/<localId>.md`) oferece uma visão em 3 abas (Visão Geral / Linha do Tempo / Documentos) com caixas de seleção interativas no roteiro e pré-visualização Markdown segura restrita ao workspace. A atualização assíncrona em segundo plano por sessão side somente leitura (`#52`) grava alterações com proteção otimista contra conflitos e arquivamento silencioso sem bloquear o Coordinator principal. A edição interativa de tarefas na View D e o avanço único/múltiplo `[BOARD_TODO_ADVANCE]` (`#57`) permitem alternar, adicionar, editar e excluir itens do roteiro com recuperação otimista de conflitos SHA/hash de linha e envio direto ao Coordinator, enquanto a atualização automática do dossiê em duas camadas (`#58`) registra marcos em linha do tempo sem tokens e agenda atualizações em segundo plano com bloqueio atômico por projeto, proteção antirrecursão e configurações globais/de projeto. A opção `requireReview` (`#70`, desativada globalmente por padrão com substituição em 3 estados por projeto) retém rascunhos de IA de atualizações em segundo plano/manuais e atualizações completas do Coordinator (`update_dossier`) para revisão de Diff linha a linha e confirmação explícita de sobrescrita ou descarte (com confirmação inline de base desatualizada) na View D sem bloquear o histórico determinístico, indicando a origem `conflictSource` nos avisos e diffs (`#79`). A paridade da View B (`#54`) adiciona anel de contexto com detalhamento em 9 grupos e `tok/s`, citação flutuante de seleção (`Ctrl+L` / `item.textBlock` nativo), anexos para ambos os motores (menu `+` com colagem explícita de imagem da área de transferência e temporização reforçada do seletor, colar/arrastar em tela cheia com filtragem Web/Office/BMP, arquivos da Worktree e autorreparo de capacidades da View B), botão de mesclagem de Worktree, links clicáveis de caminho/linha e subaba unificada de Sessões Externas (Codex e Claude Code) em Arquivadas (`#73`) com layout recolhível. Além disso, a versão `v2.4.0` traz o companheiro `#goal-companion` com 6 skins SVG e atmosfera completa no cartão do Coordinator, tokens atômicos de citação inline, localização automática multinível a partir dos selos de decisão, 21 controles recolhíveis unificados com preferência de movimento ortogonal (`normal` / `soft` / `off`), isolamento de `item.error` não fatal no Codex (`#55`) e reinjeção pós-compactação e proteção contra edição direta do Coordinator (`#56`), e na `v2.6.0` adiciona foco paralelo multitarefa com mini lista recolhível de trilhas no `#goal-companion` para fixar qualquer tarefa ativa ou trilha de thread não vinculada mantendo alertas globais e decisões pendentes desvinculadas.
- **`v3.0.0` Unificação Visual Style 1, Bancada Responsiva C+D e Alinhamento da View D (`tsk-066` / `tsk-068` / `tsk-069` / `tsk-070` / `dec-239`)**: Padroniza cartões, blocos aninhados, linhas planas ao passar o cursor, IDs monoespaçados sem borda, micropílulas, trilhos segmentados e controles de formulário na linguagem Style 1 de linhas finas suaves (simétrica entre claro/escuro e `statusTint` ligado/desligado), preservando 100% das 6 skins SVG do `#goal-companion`, da minilista multitrilha e das exatas `19` animações `infinite` (`0` `transition: all`). Atualiza Threads de Trabalho com layout responsivo C+D de fonte única via `ResizeObserver` (`>= 640px`) + CSS `@container pt-threads`: faixas de status não vazias abaixo de `640px` e bancada mestre-detalhe integrada em largura total acima, trazendo barra de progresso em cápsula de texto suave Scheme 1 de `18px` (`.pt-ctask-master-prog`), trilha esquerda com altura fixa para 9–10 itens (`min(640px, calc(100vh - 96px))`), abas duplas à direita (`Ativas | Arquivadas`) e ícone fantasma de recolhimento de `26px` sob demanda à direita (`dec-239`, ocultando o botão redundante no modo largo). Alinha a View D do Dossiê em `0.00px` entre estados de rolagem com `scrollbar-gutter: stable` compartilhado, converte `.pt-dossier-tabs` em controle deslizante neutro Style 1 com ações de tarefa discretas (caixa quadrada de conclusão vs. círculo tracejado de avanço em lote, alças sutis e botões visíveis ao passar o cursor ou em toque) e aplica divisórias finas desvanecentes de `1px` no topo em Visão Geral Ao Vivo, Memória/Worktree, Arquivadas/Sessões Externas e popovers de filtro por etiqueta.
- **`v3.1.0-rc.2` Início Frio sem Degradação em 6 Projetos (`#93`), Persistência SSR de 9 Preferências `uiPrefs` (`API rev 40` / `50` Capacidades), Diff Linha a Linha no Banner de Conflito View D e Linha Principal `v3.1.0` (`#92` / `#90` / `#91`)**: Elimina bloqueios do loop de eventos em `/_sidecar/get-conversation-metadata` com cache assíncrono, unifica `ListConversations` em single-flight global entre projetos com desconexão `AbortSignal` e backoff exponencial, adiciona via rápida para 0 threads ativas evitando falsas degradações e combina estado inicial `booting` com guarda de foco no frontend para erradicar falsos flashes de Coordinator desvinculado em 6 projetos simultâneos (`#93`). Persiste todas as 9 preferências globais de aparência e visão (skin do companheiro, movimento, largura de layout, cor de status, agrupamento, 3 seções recolhíveis e aba ativa de Configurações) atomicamente em `settings.json.uiPrefs` com salvamento rápido, hidratação SSR sem FOUC no primeiro quadro (`pt-client-boot` + `<html data-*>`) e migração única automática do `localStorage` legado sem resetar em recargas ou trocas de porta. Reutiliza o staging `#70` e o motor de Diff linha a linha (com fallback somente leitura para conflitos históricos) para oferecer inspeção Diff expansível em um clique dentro do banner de conflito na View D, integrando a linha principal `v3.1.0` (`lib/fallback.mjs` com 41 arquivos vigiados, fallback por modo e global final `#92` com 7 barreiras rápidas, reuso/rollback único de Worktree, exclusão mútua bidirecional, rigor monotônico, bloqueio fail-closed `claude_ssh_secret_detected`, `.o2-fb-pill` e banner na View B; 3 larguras `960px`/`1440px`/`Fill`, trilha até `380px` e títulos em 2 linhas; barra `#goal-companion` para View D e links inline `thr-NNN` com pilha de retorno; endurecimento de desempenho/concorrência `#90`/`#91`).
- **`v3.1.0-rc.3` Bancada Agregada Todos (`#94` / `API rev 41` / `51` Capacidades `task_todos_workbench`), Evolução da View D, Ordenação Simétrica e `uiPrefs` em 13 Chaves**: Adiciona a 4ª aba principal **Todos** na barra superior com visão dupla (**`Lista de Execução Refinada A | Gantt Duplo por Fase/Tempo Real Refinado D`**), apoiada por `GET /api/task_todos`, `POST /api/task_todos_action` somente POST, despacho em lote `[BOARD_TODO_ADVANCE]` entre tarefas e paridade zero-I/O em snapshots degradados via `liveTaskRoadmapCache` + `scopeTodoSummaryCache` para `tasksDigest` e `#cnt-todos`. Suporta arquivos `.md` de workspace na lista de permissões e checklists externos multisseção `<appDataDir>/brain/<uuid>/*.md` (ignorando blocos de código cercados, mantendo links inline/`thr-NNN`/pílulas de prioridade, subnotas `Day 1..4` e gravação bidirecional byte-a-byte sem perdas). Atualiza os dossiês de tarefa única da View D com um cartão puro Style 1 sem borda **Próximo Foco** (`.pt-dossier-next-card` com pílulas de `thr-NNN` ativos / `dec-NNN` pendentes e prioridade unificada), e inclui seletores simétricos **`Desc | Asc`** (padrão decrescente) nos detalhes da View B e no painel principal **Arquivadas** (incluindo `.pt-arch-sort-mini` em telas estreitas e agrupamento por timestamp no rodapé), tudo integrado à persistência SSR de **13 chaves em `settings.json.uiPrefs`** entre reinicializações (`todoViewMode`, `todoGanttMode`, `detailArchivedSortOrder`, `archivedSortOrder`), mantendo `theme.css` com exatas `19` regras `infinite` / `0` `transition: all` e zero `U+00B7` ou triângulos/losangos Unicode nos 10 READMEs.
- **Arquivamento por Modo, Limpeza em Lote e Decisões**: Threads somente leitura e Review podem arquivar de forma autônoma após o relatório; threads Worktree permanecem abertas até a aceitação do usuário e reconhecem tanto merges comuns quanto commits `cherry-pick` antes de remover Worktrees limpas em `../.worktrees/<repo>/<thread-slug>`. Um botão de cabeçalho **`Archive Ready`** no nível do Coordinator revalida Worktrees limpas e mescladas no servidor e envia uma solicitação estruturada `[BOARD_ACTION]` de arquivamento em lote via `#pt-modal`, enquanto a aba Arquivadas adiciona um filtro **`All / Pending Worktree`** com contagens ao vivo (zero sobrecarga de subprocesso LS/Git para threads arquivadas). Cartões de decisão explícitos suportam `send_coordinator`, `archive_thread`, `dismiss` e `custom_reply` inline (com reivindicação idempotente, auditoria `dismissReason` / `dismissSource` e supressão de `merge_ready` após resolução), deduplicados contra dicas automáticas de Worktree. Quando uma thread Worker Antigravity arquivada é restaurada e reexecutada (`#86`), hooks `PreInvocation` / `Stop` e reconciliação em duas etapas com `ListConversations` (throttle de 12s) + `transcript.jsonl` incremental (bloqueio contra falsas ressurreições, migração de Coordinator aposentado e fallback para Worktree removido) reativam a thread automaticamente, reenviam `[THREAD_COMPLETION_SYNC]` e atualizam o Dossiê da Tarefa, além do botão manual **`Restaurar`** via `POST /api/thread_unarchive` (somente POST).
- **Memória Compartilhada em Duas Camadas e Divisão com IA**: Mantém `.agents/rules/project-memory.md` como índice enxuto conciso (`<= 60` linhas / `~4KB`) com detalhes de módulo em arquivos `.agents/memory/<topic>.md` sob demanda, combinados por palavras-chave no despacho. Suporta migração sem perdas em um clique da memória plana legada (preservando um arquivo `legacy` verificado com rollback atômico e modal esclarecendo o escopo apenas local), ação **`Split with AI`** em cartões do tópico `legacy` (`[LEGACY_TOPIC_SPLIT_REQUEST]`) para decompor em tópicos semânticos e limpar `legacy`, convenções gerenciadas de merge/arquivamento e bloqueios de arquivo por repositório.
- **Isolamento Fail-Closed, Watchdog e Desbloqueio de `update_steps` (`#40`)**: Isola threads, vínculos, decisões e memória por projeto usando metadados ao vivo de `GetConversation` e a raiz do repositório Git (`get_thread_detail`, `send_thread_message` e `archive_thread` exigem escopo de projeto salvo ao passar `scope: "*"`; buscas por `thr-NNN` local do projeto e `#N` legado são estritamente limitadas ao projeto). Um watchdog não bloqueante em segundo plano por projeto (`lib/watchdog.mjs`) vigia execuções travadas, tarefas longas de `run_command` em segundo plano e divergências de estado com soneca, cooldown e deduplicação por reivindicação atômica. Em `dispatch_thread` e turnos seguintes, `SendUserCascadeMessage` anexa `customAgentSpec` (`AGENT_SURFACE_CLI`) junto a um `plannerConfig` concreto (com retentativa fail-open se rejeitado pelo LS) para desbloquear listas ao vivo `update_steps` exclusivamente em threads Worker sem poluir Coordinators.
- **Modelos em 3 Modos, Slash Skills, Telemetria de Duração e Desempenho da UI (`#36`)**: Seletor em dois níveis de família de modelo + esforço de raciocínio com troca no meio da thread exibindo pílula de rascunho **"Next message uses ..."** e restauração em um clique, normalização unificada **`Extra High`**, três padrões de modo independentes (Worktree / Read-Only / Review), resolução nativa **`inherit` (Seguir Coordinator)**, autocompletar inline de comandos `/` e Skills (`lib/slash-commands.mjs`) com seleção in-place com chave sem cintilação (`#pt-slash-menu`), supressão de captura de foco por ponteiro (`.is-kb-nav`), injeção `[pt-skill-trigger]` e banners de transferência para a janela principal, além de telemetria sem RPC extra de tokens/compactação e duração acumulada multi-turno, em tempo real e congelada no arquivamento. O painel estilo Swarm usa tokens isolados `--pt-*`, chips estruturados de status e metadados de cartão, nomes reais de projeto via `ReadProject`, layouts estabilizados `.chat-stream` / `.trace-box`, preservação de rolagem no polling via `beginBoardScrollPreserve` e reconciliação DOM in-place com chaves (`#o2-overview-top` / `#o2-threads-list`), seção de threads recolhível persistida em `localStorage` mantendo `#o2-overview-top` ao vivo, carregamento preguiçoso de 15/20 itens em arquivadas, atualização in-place `data-rel-ts`, gavetas inline 1:1 **`Preview`** com controle de parada/cancelamento, abertura externa **`Open ↗`**, seletor de idioma da interface em Configurações `Auto / 简体中文 / 繁體中文 / English` com hidratação zero-FOUC e troca ao vivo sem recarregamento nem condição de corrida (mantendo o idioma de chat dos workers, `#78`) e cobertura completa dos 20 SVGs de fluxo claro/escuro nos 10 idiomas.
- **Engines CLI Independentes (Codex CLI & Claude Code `#71`), Transporte SSH em Três Modos (`#72`, `#75`), Configurações Unificadas e Espaço de Sessões Externas (`#27`, `#30`-`#32`, `#34`, `#36`, `#73`)**: Executa fora do Antigravity LS diretamente em Git Worktrees isoladas (ou escopos somente leitura/revisão) via `codex exec` / `codex exec resume` e **Claude Code CLI** (`claude -p --output-format stream-json --verbose` / `--resume`, `lib/engines/`). O caminho Codex desempacota estaticamente shims npm `codex.js` no Windows direto para `codex.exe` nativo (`native-from-shim`) e prioriza `node.exe` CUI genuíno sobre hosts GUI (com cache de sonda alinhado de 60s). `lib/engines/codex-external-sessions.mjs` (`#32`) e `lib/engines/claude-external-sessions.mjs` (`#73`) sustentam o espaço unificado **Sessões Externas** (filtro `All | Codex | Claude`, varredura estritamente local sem discagem SSH implícita com transporte SSH ativo), descobrindo sessões não gerenciadas em `~/.codex/sessions` e `~/.claude/projects` restritas ao repositório e worktrees com pré-visualização somente leitura e dicas copiáveis de `codex resume` / `claude --resume`, enquanto `lib/engines/codex-external-archives.mjs` (`#36`, `#73`) persiste marcadores reversíveis de soft-archive indexados por engine e projeto em SQLite `apt.db` (tabela `external_codex_archives`, sem tocar em `~/.codex/` ou `~/.claude/`), curto-circuito `stamp` pós-autorização e ações em lote na visão filtrada. Configurações combina barra de abas fixas rente ao topo sem frestas com fundo opaco de largura total, cápsulas segmentadas unificadas e seletores deslizantes puros com salvamentos atômicos por modo (`worktree` / `readonly` / `review`) de `[Engine] + [Model] + [Effort]` (`codex.modeModels.*` / `claude.modeModels.*`), inclui no caminho Claude Code sonda assíncrona (`/api/claude_probe`, status de login, verificação do Git Bash no Windows e modelos de `~/.claude/settings.json`), modo de permissão em Worktree (`bypassPermissions` / `acceptEdits` / `auto`, ocultado automaticamente em Configurações e na gaveta de despacho quando bloqueado por `stdin_review`, `remote_mirror` ou modos não-Worktree e restaurado sem perdas ao alternar de volta), níveis de esforço incluindo `xhigh` / `max`, telemetria de subagentes, escrita em cache/custo USD, anexos de imagem e cópia de `claude --resume`, além de transporte OpenSSH em três modos (`stdin_review` sem disco com empacotador diff/arquivos, verificação prévia de segredos/limite, `POST /api/claude_ssh_preview`, zero discagem SSH implícita ao carregar/salvar configurações e bloqueio de Worktree/imagem; `remote_mirror` em `lib/engines/claude-ssh-mirror.mjs` com sincronização incremental unidirecional por Git bundle/delta para snapshots remotos isolados desbloqueando `Read,Grep,Glob` em modo somente leitura/revisão sem montagens compartilhadas, sem escrita em `.git/` local, pré-visualização seca sem SSH e bloqueio de Worktree/imagem, além de exclusões em união da Camada A (`mirrorExcludePatterns` e `.aptmirrorignore` na raiz, ignorando empacotamento e varredura de segredos) e isenções de caminho exato somente por projeto da Camada B (`secretScanExemptPaths`, `#80`, bloqueando arquivos sensíveis com alerta na pré-visualização), além da chave local explícita de varredura de segredos em código-fonte no `remote_mirror` (`mirrorContentSecretScanMode`: `strict` / `off`, `#84`, lida exclusivamente do `settings.json` local, mantendo exclusões `.env`/chaves/binários/Camada A, pulando cache de OID limpo em `off` e sem afetar `stdin_review`), além de edição bidirecional controlada em `remote_mirror` via `mirrorWriteMode` local (`off` / `review_patch` / `auto_apply`, `#82`, em cápsula segmentada unificada com dicas reativas de escrita): desbloqueia `createWorktree: true` com `Edit`/`Write` e `acceptEdits` (sem `Bash`), zero `.git` remoto, retorno `PT_PULL_V1` ao Worktree e revisão/conflito Diff na View B via `GET /api/mirror_pullback_detail` e `POST /api/mirror_pullback_action` (somente POST); e `remote_workspace` com mapeamento host-para-POSIX por prefixo mais longo, bloqueio de concorrência por host (per-host) `serialOnly` 409, reempacotamento automático do `reviewContext` inicial em turnos seguintes de `stdin_review` e `POST /api/claude_probe` explícito), catálogo offline, isolamento `worktree_removed`, confirmação `danger-full-access` e instalação autorizada de `@openai/codex` (`POST /api/codex_install`).
- **Polling Resiliente, Caminho Rápido de Leitura, Observabilidade e Atualizador Bilíngue (`#38`)**: Enxuga `/api/state` com orçamento de tempo de 7s para snapshot degradado e cartão de recuperação por timeout inicial (**`Retry Now`**), acelera MCP `manage_decisions(list)` com leitura local síncrona (zero LS RPC / processos Git), registra requisições lentas e diagnósticos de processo em `sidecar.log`, e aplica caches LRU de Transcript (48 MB / 256) e eventos CLI (Codex e Claude, 16 MB / 128 cada) e armazenamento `node:sqlite` WAL `apt.db` (`lib/db.mjs`, `lib/sqlite-migration.mjs`) substituindo locks legados e `sync-claims/`. Combina atualizações seguras em dois canais **`stable`** / **`dev`** via `--ff-only` e notas bilíngues 1:1 inglês/chinês do GitHub Release em `lib/updater.mjs` (com guarda de piso SemVer e `git_commit_fallback`) ao monitoramento de `41` arquivos em `lib/version-drift.mjs`, detecção bidirecional `<meta name="pt-client-boot">` e, na `v2.1.1` (`#41`), snapshots de execução MCP entre processos (`runtime/mcp-<pid>.json`) com avisos persistentes `pending-reload.json` entre reinicializações a quente do Sidecar — reforçado no `#81` com recarga a quente do MCP no aplicativo via `RefreshMcpServers` / `GetMcpServerStates` (disparo automático fail-open ao atualizar e botão de um clique `POST /api/hot_reload` no banner e em Configurações, protegido por correspondência exata de `pluginRoot`, guarda de ferramentas em voo `mcp-<pid>.inflight.json` e polling limitado de snapshot sem recarregar a janela inteira).

</details>

<details>
<summary><strong>Canal Dev, Estrutura do Projeto e Testes</strong></summary>

### Canal de Desenvolvimento e Pré-lançamento (`dev`)

Você pode alternar entre **`stable`** e **`dev`** em Sidecar **Settings → Version & Updates** (para instalações Git limpas) ou usar a CLI / Git diretamente:

```bash
# Instalar o canal dev em um clique
npx @agy-tools/apt --channel dev

# Ou clonar a branch dev diretamente
git clone -b dev https://github.com/agy-plugins/APT.git ~/.gemini/config/plugins/apt

# Ou alternar uma instalação existente para dev
cd ~/.gemini/config/plugins/apt && git fetch origin && git checkout dev && git pull
```

### Estrutura do Projeto

```text
apt/
├── plugin.json                             # Manifesto do plugin Antigravity 2.0
├── mcp_config.json                         # Registro do servidor MCP Coordinator
├── hooks.json                              # Hooks de ciclo de vida PreInvocation / PreToolUse / Stop
├── assets/
│   ├── logo.svg                            # Logotipo vetorial do plugin e do repositório
│   └── workflow-*.svg                      # 20 diagramas de fluxo em 3 trilhas e 10 idiomas adaptáveis ao tema (claro/escuro)
├── rules/AGENTS.md                         # Regras persistentes de Coordinator e isolamento em Worktree
├── skills/coord/SKILL.md                   # Instruções do fluxo de trabalho da skill /coord
├── mcp/server.mjs                          # Servidor MCP stdio (apt-coordinator, 9 ferramentas, avisos de desvio e conflito)
├── scripts/
│   ├── hook-handler.mjs                    # Extração de conclusão, deduplicação, aviso de migração e renovação v20
│   └── run-hook.{sh,cmd}                   # Wrappers multiplataforma para disparo dos hooks
├── lib/
│   ├── db.mjs                              # Esquema node:sqlite WAL nativo, consultas preparadas, transações, CAS e métricas
│   ├── engines/
│   │   ├── index.mjs                       # Registro de engines de execução, flags de capacidade e normalização
│   │   ├── antigravity-engine.mjs          # Adaptador de execução de threads no Antigravity LS
│   │   ├── claude-client.mjs               # Sonda assíncrona Claude CLI, verificação Git Bash, auth e resolução de configuração
│   │   ├── claude-engine.mjs               # Executor Claude Code stream-json run/resume, permissão e telemetria de custo
│   │   ├── claude-events.mjs               # Parser stream-json Claude, cache LRU de 16MB e autorreparação de caminhos
│   │   ├── claude-external-sessions.mjs    # Descoberta e pré-visualização local somente leitura por escopo de ~/.claude/projects
│   │   ├── claude-ssh-mirror.mjs           # Sincronização incremental unidirecional remote_mirror, dry-run sem SSH e GC de snapshots
│   │   ├── claude-ssh-mirror-pullback.mjs  # Retorno controlado PT_PULL_V1 sem .git, guardas CAS/seguranca e aplicacao atomica
│   │   ├── claude-ssh-packer.mjs           # Empacotador stdin_review sem disco, verificação de segredos e limite
│   │   ├── claude-ssh.mjs                  # Construtor OpenSSH, mapeamento POSIX, kill remoto e sonda manual
│   │   ├── codex-engine.mjs                # Executor Codex CLI exec/resume, rastreamento de PID e formatação de rótulos
│   │   ├── codex-client.mjs                # Sonda de ambiente sem custo, catálogo offline, autenticação e instalador npm seguro
│   │   ├── codex-events.mjs                # Parser de fluxo JSONL, cache LRU de 16MB e autorreparação de caminhos
│   │   ├── codex-external-archives.mjs     # Armazenamento local reversível de soft-archive por projeto (Codex e Claude)
│   │   └── codex-external-sessions.mjs     # Descoberta e pré-visualização somente leitura por escopo de ~/.codex/sessions
│   ├── fallback.mjs                        # Motor de fallback em duas fases por modo e fallback global final (#92)
│   ├── install-guard.mjs                   # Detector de instalação dupla e guia copiável de remoção manual
│   ├── ls-client.mjs                       # Cliente local ConversationService e resolução do diretório de estado apt
│   ├── memory.mjs                          # Índice enxuto em duas camadas, tópicos sob demanda, bloqueios e migração sem perdas
│   ├── migration.mjs                       # Migração atômica sem perdas entre processos (project-threads -> apt)
│   ├── model-format.mjs                    # Catálogo de modelos em dois níveis, formatação de esforço e resolução inherit
│   ├── slash-commands.mjs                  # Descoberta inline de comandos / e Skills, cache de catálogo e construtor de gatilhos
│   ├── sqlite-migration.mjs                # Migração atômica sem perdas de JSON legado para apt.db WAL com backup
│   ├── store.mjs                           # Registro por escopo, sequências thr-NNN, decisões, duração e ações em lote
│   ├── tasks.mjs                           # Lista de tarefas do Coordinator por escopo (tsk-NNN), vínculos e consistência 1:N SQLite
│   ├── transcript.mjs                      # Parser de Transcript, cache LRU de 48MB, tarefas/etapas assíncronas e duração
│   ├── updater.mjs                         # Verificador de atualizações em dois canais e atualizador local fast-forward seguro
│   ├── version-drift.mjs                   # Impressão digital em 41 arquivos, desvio MCP entre processos e recarga persistente
│   └── watchdog.mjs                        # Patrulha em segundo plano não bloqueante por projeto e recuperação de travamentos
├── sidecars/threads/
│   ├── sidecar.json                        # Manifesto Auxiliary Pane Sidecar (APT)
│   ├── package.json
│   ├── main.mjs                            # Servidor API local (rev 41), estado compacto, sonda Claude e rotas de revinculação
│   ├── index.html                          # Painel APT estilo Swarm, banners de conflito/migração, configurações e pré-visualização
│   ├── theme.css                           # Tokens de design com escopo --pt-* (temas claro e escuro)
│   └── app.js                              # Polling ao vivo, menu slash, modelo em rascunho, Codex/Claude e UI de migração
└── tests/*.test.mjs                        # Suíte de testes Node.js com zero dependências
```

### Testes

```bash
node --test tests/*.test.mjs
```

</details>

---

Comunidade: [LINUX DO](https://linux.do) | Licença: [MIT License](./LICENSE)
