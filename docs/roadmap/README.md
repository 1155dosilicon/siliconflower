# Siliconflower — Plano Final de Evolução (CLI-First)

> **Decisão estratégica:** descontinuar `desktop/` (Electron), `src/gui/` (WebSocket + web app) e o suporte a Windows (PowerShell, `install.ps1`, CI/release Windows) — e fazer o **rollback para 100% CLI interativa Linux x86_64 no estilo visual do `preview.png`**, construída em **ANSI puro (sem Ink/React)** sobre o `AgentSession` atual.
>
> A partir de um único binário Linux enxuto (`siliconflower`), todo o esforço passa a ir para o que realmente faz um coding agent competir com **OpenCode, Claude Code, Codex e AGY**: MCP completo (`anvil-unix`), LSP + diagnósticos pós-edição, execução paralela, contexto semântico, `ripgrep`, multi-provider real, permissões granulares e `/undo`.
>
> **Regra de execução (`AGENTS.md`):** manter `bun run typecheck` + `bun test` + `bun run build` verdes e atualizar `CHANGELOG.md` + docs em cada entrega (push direto na `main` permitido quando pedido, ou branch `feat/...` + PR).

---

## Estado atual (fonte da verdade para agentes)

| Fase | Estado | Branch | PR |
| :--- | :--- | :--- | :--- |
| 0 + 1 | ✅ mergeada na `main` | `feat/cli-rollback` (apagada) | #1 |
| 2 | ✅ mergeada na `main` | `feat/mcp-fase-2` (apagada) | #3 (#2 foi fechado: base errada) |
| 3 | ✅ mergeada na `main` | `feat/motor-fase-3` (apagada) | #4 |
| 4 | ✅ mergeada na `main` | `feat/codigo-fase-4` (apagada) | #5 |
| 5 | ✅ mergeada na `main` | `feat/codigo-fase-5` (apagada) | #7 |
| 6 | ✅ mergeada na `main` | `feat/cli-fase-6` (apagada) | #8 |
| 7 | ✅ mergeada na `main` | `feat/fase-7-*` (apagadas) | #12, #13, #14, #15 |
| 8 | ✅ mergeada na `main` | `feat/fase-8` (apagada) | #39 |
| 9 | ✅ mergeada na `main` | `fix/fase-9-auditoria` (apagada) | #41 |
| 10 | ✅ mergeada na `main` | `fix/fase-10-seguranca` (apagada) | #42 |
| 11 | ✅ mergeada na `main` | `fix/fase-11-provedores-ferramentas` (apagada) | #43 |
| 12 | 🔶 implementada na branch `fix/fase-12-servicos-cli` (PR aberto) | `fix/fase-12-servicos-cli` | #44 |

Atualize esta tabela no mesmo PR que muda o estado de uma fase. Os arquivos `fase-0-*.md`, `fase-1-*.md` e `diagnostico-v0.18.1.md` são históricos (descrevem o código da época, com desktop e Windows).

## Visão geral das fases

| Fase | Foco | Entregável principal | Spec detalhada |
| :--- | :--- | :--- | :--- |
| **Fase 0** | **Rollback para CLI** (estilo `preview.png`) + remoção de `desktop/` e `src/gui/` | 1 binário leve com CLI interativa em ANSI puro, banner `SILICONFLOWER`, `voce>`/`ia>`, status bar, `/comandos`, sem Ink/React/Electron | [fase-0-cli-rollback.md](./fase-0-cli-rollback.md) |
| **Fase 1** | **MCP e `anvil-unix` de 1ª classe** | `instructions`, `annotations` (`readOnlyHint` no modo `plano`), MCP em subagentes, `reasoning` nos subagentes, `timeoutMs` + `progressToken`, `stderr` pipe, nome curto, `structuredContent`, mídia MCP, `LoopGuard` para `indexing` | [fase-1-mcp-anvil.md](./fase-1-mcp-anvil.md) |
| **Fase 2** | **Spec MCP completa + Lazy Loading + `.mcp.json`** | `roots`, `resources` (`anvil://skills/*`), `prompts`, `tools/list_changed`, carregamento sob demanda (fim do tool bloat nos 90K), `.mcp.json` por projeto com aprovação explícita, `/mcp` com restart em runtime | — |
| **Fase 3** | **Motor moderno (Paralelismo, `SessionContext`, Compactação Semântica)** | Tool calls somente-leitura em paralelo, fim dos singletons globais (`todo`, `background-tasks`, `subagent`, `cwd`), worktrees isolados de verdade, `siliconflower mcp` sem cold-start, compactação semântica por LLM, steering e wakeup de background | — |
| **Fase 4** | **Inteligência de Código (LSP, Diagnósticos Pós-Edição, `ripgrep`, Skills `SKILL.md`)** | Diagnósticos automáticos anexados no retorno de `edit_file`/`write_file`/`apply_patch`, cliente LSP nativo multi-linguagem (cedendo espaço ao `anvil-unix` quando presente), `grep_content` via `rg` respeitando `.gitignore`, stale-file check + diff unificado, skills `<nome>/SKILL.md` com frontmatter YAML | — |
| **Fase 5** | **Multi-Provider Real, Permissões Granulares e Snapshots `/undo`** | Adapters nativos (`openai-chat`, `openai-responses`, `anthropic-messages` com `cache_control`, `google-gemini`), catálogo de modelos/janelas/perfis, motor `allow`/`ask`/`deny` + hooks bloqueantes, snapshots Git isolados por turno (`/undo`, `/diff`) | — |
| **Fase 6** | **Acabamento CLI nível OpenCode / Claude Code** | Autocomplete `@arquivo` e `/comandos`, diff colorido side/unified, streaming de `execute_command` e `notifications/progress`, troca de modelo/MCP em runtime, agentes customizáveis (`~/.siliconflower/agents/*.md`) | — |
| **Fase 7** | **Distribuição, Confiança e Controle do Usuário** | `siliconflower upgrade` com checksum, aviso de nova versão, testes e2e da CLI em PTY com provedor falso, `/permissions`/`/hooks` e `/tasks` na CLI | [fase-7-distribuicao-controle.md](./fase-7-distribuicao-controle.md) |
| **Fase 8** | **Paridade MCP, Mídia Nativa e Extensibilidade** | Cliente MCP completo (`elicitation`, `sampling`, `completion`, `logging`), PDF e áudio/vídeo nos adaptadores nativos, agentes customizados como subagentes, comandos `/` customizados, hooks de ciclo de vida e `/cost` em dinheiro | [fase-8-paridade-extensibilidade.md](./fase-8-paridade-extensibilidade.md) |
| **Fase 9** | **Núcleo, turno, custo e integridade de dados (auditoria 0.21.0)** | Corrige 12 achados da auditoria: config preservado, abort/timeout nos adapters, `cachedTokens`/usage estimado/custo da compactação, fila de perguntas, `tool_result` por id, `mcpServers` malformado, `TurnBudget.extend`, `compressHistory` e steering | [auditoria-bugs-0.21.0.md](./auditoria-bugs-0.21.0.md) |

---

## Fase 0 — Rollback para CLI Interativa e Remoção de `desktop/` + `src/gui/` + Windows (mergeada no PR #1)

> Especificação completa em [fase-0-cli-rollback.md](./fase-0-cli-rollback.md).

- [x] **Criar a nova CLI interativa em `src/cli/` (ANSI puro, zero React/Ink)** plugada direto no `AgentSession` + `ConversationStore`:
  - restaurar `src/ascii.ts` do `v0.7.0` (logo `SILICONFLOWER` responsivo: wide / stacked / compact em magenta);
  - fluxo contínuo de terminal (scroll nativo intacto): `voce>` (ciano), `ia>` (verde), renderização Markdown ANSI (`src/cli/markdown.ts`), `thinking:` em itálico cinza discreto, cartões enxutos de ferramentas (`🔨 nome args` / `✓` / `✗`), prompt inferior com divisórias `───` e barra de status (`Model`, `Reasoning`, `Mode`, `MCP`, `Tools`, `Skills`, `Tokens`);
  - entrada de linha com histórico (↑/↓), edição, colagem multi-linha, `Esc`/`Ctrl+C` para cancelar turno em andamento sem sair, `Shift+Tab` para ciclar `Mode`, `Ctrl+T` para ciclar `Reasoning`;
  - slash commands iniciais: `/help`, `/mode`, `/reasoning`, `/new`, `/resume`, `/conversations`, `/doctor`, `/mcp`, `/skills`, `/logs`, `/clear`, `/exit`;
  - suporte interativo nativo para `ask_question` e confirmação de limites de turno (`confirmContinue`).
- [x] **Tornar `siliconflower` (sem subcomando) abrir a CLI interativa** (`src/index.tsx`), preservando os subcomandos úteis (`run`, `mcp`, `config`, `show`, `init`, `ensure`, `skills`, `sync`, `logs`, `doctor`) e removendo `gui`.
- [x] **Remover `desktop/`, `src/gui/`, suporte a Windows e infraestrutura exclusiva deles**:
  - remover `desktop/`, `src/gui/`, `scripts/install-appimage.sh`, `scripts/install.ps1`, `tests/gui.test.ts`, `tests/desktop.test.ts`, `tests/install-appimage.test.ts`;
  - limpar `package.json`, `build.ts`, `scripts/release.ts`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `tests/version.test.ts`, `src/shell.ts`, `src/platform.ts`, `src/fs-util.ts`, `src/modes.ts`, `src/skills.ts`, `src/doctor.ts`, `src/tools.ts`, `src/config.ts`, `src/services/memory.ts`;
  - atualizar `README.md`, `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/GUIA.md`, `docs/PLATAFORMAS.md`, `SECURITY.md` e `CHANGELOG.md`.
- [x] **Criar suíte de testes da CLI (`tests/cli.test.ts`)** com streams mockados (sem `@xterm/headless`), cobrindo renderização Markdown ANSI, logo responsivo, slash commands, cancelamento e fluxo com `AgentSession`.

**Critério de pronto da Fase 0:**
- Rodar `siliconflower` abre imediatamente o visual do `preview.png` no Linux.
- `bun run typecheck`, `bun test` e `bun run build` passam 100% verdes com 1 único binário sem `desktop/` nem `src/gui/`.

---

## Fase 1 — MCP e `anvil-unix` de 1ª Classe (mergeada no PR #1, junto com a Fase 0)

> Especificação completa em [fase-1-mcp-anvil.md](./fase-1-mcp-anvil.md).

- [x] **Injetar `client.getInstructions()` no system prompt** (`src/mcp.ts`, `src/modes.ts`, `src/session.ts`).
- [x] **Preservar `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`)** (`src/types.ts`, `src/mcp.ts`).
- [x] **Liberar MCPs `readOnlyHint: true` no modo `plano` e em subagentes `research`/`plan`** (`src/tool-policy.ts`, `src/session.ts`).
- [x] **Repassar `McpManager` aos subagentes + destravar `reasoning`** (`src/services/subagent.ts`, `src/tools.ts`, `src/session.ts`) — removendo `reasoning: "none"` hardcoded.
- [x] **`timeoutMs` configurável por servidor (padrão 300 s) + `enabled` + `cwd` + `progressToken` + `resetTimeoutOnProgress`** (`src/types.ts`, `src/mcp.ts`).
- [x] **Capturar `stderr: "pipe"` nos servidores stdio** para `logger.ts` e diagnóstico de falha (`src/mcp.ts`, `/mcp <servidor>`).
- [x] **Resolver nomes curtos não-ambíguos (`originalName`), suportar `structuredContent` e encaminhar imagens MCP para `ToolResult.media`** (`src/mcp.ts`).
- [x] **Tolerar respostas `indexing: true` / `complete: false` no `LoopGuard`** (`src/turn-limits.ts`).

---

## Fase 2 — Spec MCP Completa, Lazy Loading e `.mcp.json` por Projeto (mergeada no PR #3)

- [x] **Implementar `roots` (`capabilities: { roots: { listChanged: true } }` + `roots/list`)** enviando a raiz do workspace.
- [x] **Implementar `resources` e `prompts` MCP**:
  - ferramentas nativas read-only `mcp_list_resources` e `mcp_read_resource` (expõe `anvil://skills/*` diretamente ao modelo);
  - suporte a `prompts/list` e `prompts/get` expostos como `/mcp:<server>:<prompt>` na CLI.
- [x] **Reagir a `notifications/tools/list_changed`** atualizando `tools` e `toolCount` em runtime.
- [x] **Carregamento sob demanda (Lazy / Deferred MCP Tools)** (`src/mcp.ts`, `src/llm.ts`, `src/session.ts`):
  - acima de um limiar (ex.: > 15 tools MCP ou > 8K tokens de schema), enviar apenas índice compacto + `mcp_describe_tool` / ativação por servidor/ferramenta, mantendo flag `"eager": true` opcional por servidor.
- [x] **`.mcp.json` por projeto com aprovação explícita** (hash salvo em `~/.siliconflower/workspaces/<id>/trusted-mcp.json`), mais `disabledTools`, `allowedTools`, expansão `${ENV_VAR}` e transporte SSE/OAuth básico.
- [x] **Comando `/mcp` interativo na CLI**: listar servidores/status/tools, ver últimas linhas de `stderr`, reiniciar servidor (`reconnect`) ou ligar/desligar sem fechar a sessão.

---

## Fase 3 — Motor Moderno: Paralelismo, `SessionContext` e Compactação Semântica (mergeada no PR #4)

- [x] **Execução paralela de tool calls somente-leitura** (`src/llm.ts`, `src/tools.ts`, `src/mcp.ts`):
  - marcar cada tool (nativa + MCP via `readOnlyHint`) com `concurrencySafe`;
  - executar lotes somente-leitura concorrentemente (pool de até 6) mantendo a ordem exata dos `role: "tool"` no histórico.
- [x] **Desacoplar singletons globais em `SessionContext` / `WorkspaceRuntime`** (`src/session.ts`, `src/todo.ts`, `src/services/background-tasks.ts`, `src/services/subagent.ts`, `src/tools.ts`):
  - propagar `ctx.cwd` em todas as tools (subagentes em worktrees isolados de verdade);
  - mover `todos`, `backgroundTasks` e `subagentSessions` para dentro da sessão;
  - reutilizar `WorkspaceRuntime` / MCPs quentes em `siliconflower mcp` em vez de dar cold-start a cada `ask`.
- [x] **Compactação semântica via LLM** (`src/context.ts`, `src/llm.ts`, `src/session.ts`):
  - ao atingir ~80% do orçamento efetivo, gerar resumo estruturado (objetivo, decisões, arquivos modificados, testes, pendências) preservando turnos recentes; manter `compressHistory` determinístico como fallback;
  - expor `/compact` manual na CLI.
- [x] **Steering + wakeup reativo de background tasks**:
  - permitir digitar ajuste/nova mensagem enquanto o turno está rodando (injetado no próximo passo);
  - notificar o agente automaticamente quando comando/subagente em background terminar.

---

## Fase 4 — Inteligência de Código: LSP, Diagnósticos Pós-Edição, `ripgrep` e Skills `SKILL.md` (mergeada no PR #5)

- [x] **Feedback automático de diagnósticos pós-edição** (`src/services/diagnostics.ts`, `src/tools.ts`):
  - após `edit_file`/`write_file`/`apply_patch`, consultar rapidamente (timeout 3–5 s) `lsp_diagnostics` do MCP conectado (ex.: `anvil-unix` para Rust/C/C++) **ou** o cliente LSP nativo, anexando erros novos diretamente na resposta da edição.
- [x] **Cliente LSP nativo multi-linguagem** (`src/services/lsp.ts`):
  - lazy spawn sob demanda (`typescript-language-server`, `rust-analyzer`, `clangd`, `pyright`/`basedpyright`, `gopls`) com `didOpen`/`didChange`/`didSave`;
  - desativa automaticamente para linguagens já cobertas por um servidor MCP conectado (sem duplicar `clangd`/`rust-analyzer`).
- [x] **`grep_content` com `ripgrep` (`rg`) + `.gitignore`** (`src/grep.ts`):
  - usar `rg --json` quando instalado, respeitando `.gitignore`, com fallback em JS (também respeitando `.gitignore`), adicionando `contextLines`, `caseSensitive` e `filesOnly`.
- [x] **Edição segura + mini-diff unificado + C/C++ no `repomap`** (`src/services/smart-edit.ts`, `src/tools.ts`, `src/services/repomap.ts`):
  - verificar se o arquivo foi modificado externamente desde a última leitura (`mtime`/hash);
  - retornar diff unificado compacto na resposta de `edit_file`/`apply_patch` (renderizado com cores verde/vermelho na CLI);
  - adicionar `.c/.h/.cc/.cpp/.hpp` no `repomap.ts`.
- [x] **Skills no padrão moderno (`<nome>/SKILL.md` + YAML frontmatter + escopo projeto)** (`src/skills.ts`):
  - ler `~/.siliconflower/skills/*.md` (retrocompatível), `~/.siliconflower/skills/<nome>/SKILL.md` e `.agents/skills/<nome>/SKILL.md`, expondo `name` + `description` no índice do prompt.

---

## Fase 5 — Multi-Provider Real, Permissões Granulares e Snapshots `/undo` (mergeada no PR #7)

- [x] **Adapters de Provedor + Catálogo de Modelos** (`src/providers/`, `src/llm.ts`, `src/config.ts`):
  - `openai-chat`, `openai-responses`, `anthropic-messages` (com `cache_control` explícito), `google-gemini`;
  - catálogo de janelas de contexto/limites de saída por modelo (acabando com o teto fixo de 90K);
  - perfis de modelo (`main`, `subagent`, `compaction`) e troca via `/model` em tempo real.
- [x] **Motor de Permissões Granulares + Hooks Bloqueantes** (`src/tool-policy.ts`, `src/core/hooks.ts`, `src/session.ts`):
  - regras `allow` / `ask` / `deny` por tool, comando shell, caminho e MCP (default inteligente via `readOnlyHint`/`destructiveHint`);
  - prompt inline na CLI: `[S]im / [N]ão / [E]sta sessão / [P]rojeto`;
  - `preTool` e `onCommand` capazes de bloquear a execução com motivo retornado ao modelo.
- [x] **Snapshots Git isolados por turno (`/undo` e `/diff`)** (`src/services/snapshot.ts`, `src/session.ts`):
  - capturar estado em árvore/índice temporário sem poluir `git status` nem `git stash`;
  - `/undo` desfaz as alterações de arquivo do último turno junto com o histórico; `/diff` mostra o diff acumulado colorido no terminal.

---

## Fase 6 — Acabamento CLI Nível OpenCode / Claude Code (mergeada no PR #8)

- [x] **Autocomplete `@arquivo` e `/comando`** no prompt da CLI (busca rápida de arquivos do repositório respeitando `.gitignore`).
- [x] **Streaming em tempo real** da saída de `execute_command` (tail de poucas linhas abaixo do spinner, colapsando ao concluir) e de `notifications/progress` de servidores MCP.
- [x] **Visualizador de diff colorido** aprimorado para `edit_file`, `apply_patch` e `write_file` na CLI.
- [x] **Agentes customizáveis** em `~/.siliconflower/agents/*.md` e `.siliconflower/agents/*.md` (prompt, modelo, reasoning, permissões e MCPs por agente), trocáveis via `/agent <nome>`.

---

## Fase 7 — Distribuição, Confiança e Controle do Usuário (mergeada nos PRs #12–#15)

> Especificação completa em [fase-7-distribuicao-controle.md](./fase-7-distribuicao-controle.md).

- [x] **`siliconflower upgrade`, checksum e aviso de nova versão**: atualização atômica do binário com verificação SHA-256 (`SHA256SUMS` no release), `--check`, cache de checagem passiva (24 h), verificação `update` no `doctor` e recusa quando roda pelo código-fonte.
- [x] **Testes end-to-end da CLI real (PTY + provedor falso)**: fluxo interativo de verdade no CI (banner, turno com streaming, saída ao vivo, autocomplete, permissão `[S]im/[N]ão/[E]sta sessão/[P]rojeto`, cancelamento com `Esc`, `/undo`, `/diff`) e fluxos sem TTY (`run --json`, handshake MCP).
- [x] **`/permissions` e `/hooks` na CLI**: listar regras/hooks efetivos com origem e adicionar/remover regras no `config.json` sem editá-lo à mão.
- [x] **`/tasks` na CLI**: listar comandos e subagentes em background, ver detalhe e encerrar (`/tasks stop <id|all>`).

---

## Fase 8 — Paridade MCP, Mídia Nativa e Extensibilidade (implementada na branch `feat/fase-8`)

> Especificação completa em [fase-8-paridade-extensibilidade.md](./fase-8-paridade-extensibilidade.md). Spec e implementação na branch `feat/fase-8` (um único PR).

- [x] **Cliente MCP completo**: `elicitation`, `sampling`, `completion` e `logging` do lado cliente (hoje só `roots` é anunciado).
- [x] **Mídia nativa**: PDF em `read_media`/anexos e áudio/vídeo/PDF nos adaptadores Anthropic, Gemini e Responses, com recusa clara onde a API não aceita.
- [x] **Agentes customizados como subagentes**: `run_task` com `agent` aplicando prompt, modelo, permissões e MCP do agente.
- [x] **Comandos `/` customizados**: `~/.siliconflower/commands/*.md` e `<projeto>/.siliconflower/commands/*.md` com `$ARGUMENTS`, autocomplete e `/commands`.
- [x] **Hooks de ciclo de vida**: `onPromptSubmit`, `onCompact` e `onTurnEnd`.
- [x] **`/cost` em dinheiro**: `prices` opcional no `config.json` e custo do turno/sessão na CLI e no `run --json`.
