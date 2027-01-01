# Siliconflower — guia para agentes

Agente de IA em linha de comando (CLI) para **Linux e Windows x86_64** (sem macOS, ARM nem GUI): motor em TypeScript + Node.js e tela em Rust. O único provedor é a Alibaba Cloud, pelo endpoint compatível com a Anthropic (`/apps/anthropic/v1/messages`).
O CI (`.github/workflows/ci.yml`) roda typecheck, testes (TypeScript e Rust) e build em Linux e em Windows.
Textos para o usuário, prompts e docs ficam em pt-BR. Logs e campos de protocolo ficam em ASCII.

## Comandos

```bash
npm ci
npm run typecheck   # precisa passar limpo
npm test            # Vitest: roda o shell real da plataforma; usa SILICONFLOWER_DATA_DIR temporário (tests/setup.ts)
npm test -- tests/run.test.ts  # um arquivo só
npm run release X.Y.Z  # prepara uma versão (veja CONTRIBUTING.md)
npm run build       # gera dist/siliconflower (binário standalone do sistema em que roda, `.exe` no Windows, com o Node e a tela em Rust dentro; precisa do cargo)
SILICONFLOWER_TEST_BINARY=dist/siliconflower npm test -- tests/binary.test.ts  # o arquivo pronto: abre, instala e atualiza
npm run install:bin # copia dist/siliconflower para ~/.local/bin/siliconflower (Windows: scripts/install.ps1)
npm start           # roda sem compilar, com a tela anterior (--tela-antiga)
```

Antes de dar uma tarefa por concluída: `npm run typecheck`, `npm test` e `npm run build`.

**Git**: a `main` aceita commit e push direto quando o usuário pedir (sempre com `npm run typecheck`, `npm test` e `npm run build` verdes antes de subir). Quando o usuário pedir PR (ou em fases maiores), use branch (`fix/`, `feat/`, `docs/`, `ci/`) e PR:

```bash
git switch -c <tipo>/<assunto>    # fix/, feat/, docs/, ci/
git push -u origin <branch>
gh pr create --fill
gh pr checks --watch
```

Se abrir PR, o merge (`gh pr merge --squash --delete-branch`) pode ser feito assim que o CI estiver verde, sem esperar aprovação do usuário.

## Mapa do código

- `bin/siliconflower.js`: roda o código-fonte com o `tsx`, por `bin/loader.js`, que fixa o `tsconfig.json` daqui. Nunca use `--import tsx` direto no programa: ele lê o `tsconfig.json` da pasta aberta, e um repositório malicioso executaria código. `src/network.ts`: proxy, tempo de conexão e IP fixado do `web_fetch`.
- `src/index.tsx`: CLI (commander). Sem subcomando abre a tela; inclui `run`, `mcp`, `config`, `show`, `init`, `ensure`, `skills`, `sync`, `logs`, `doctor`, `upgrade` (`update.ts`) e `bridge` (interno). `config.ts`/`wizard.ts`: configuração.
- `tela/`: a interface em Rust (Ratatui), padrão no binário. Vai dentro dele (`build.ts`): `siliconflower` a grava em `~/.siliconflower/bin/` e troca o próprio processo por ela (`src/screen.ts`), e ela abre o mesmo binário de novo como motor (`SILICONFLOWER_ENGINE`, `siliconflower bridge`); testes com `cd tela && cargo test` (usa `tmux`) e `npm test -- tests/tela.test.ts` (tela, motor e provedor falso; pulado se a tela não foi compilada). Só `tela/src/pintor.rs` gera os bytes do quadro, e ele nunca apaga a tela antes de desenhar, porque isso pisca. Teste da tela nunca abre o motor de verdade: ele usaria a configuração e as conversas de quem roda.
- `tela/src/unix/` e `tela/src/windows/`: o que depende do sistema, com as mesmas funções nos dois. `cfg(windows)` fora daí só para um texto ou uma tecla.
- `src/bridge.ts`: o lado do motor dessa ligação: comandos no stdin e eventos no stdout, uma mensagem JSON por linha (o outro lado é `tela/src/motor.rs`; mudou um, mude o outro). Cada pergunta tem um número, e resposta com outro número é recusada: sem isso, uma tecla atrasada liberaria o pedido seguinte. Stdin fechado quer dizer que a tela acabou: salva e sai.
- `src/session.ts`: `AgentSession`, a conversa sem interface: histórico da API, despacho de ferramentas, cancelamento, `ask_question`, steering (`steer`), wakeup de background (`onWakeup`) e `/compact`. Cada sessão tem um `SessionContext` (`session-context.ts`: `cwd`, todos, tarefas em background e sessões de subagente próprios).
- `src/cli/`: interface anterior (`--tela-antiga`, e a do código-fonte), que sai numa próxima versão; `commands.ts` fica: os comandos `/` são os mesmos nas duas (`index.ts`, `prompt.ts`, `commands.ts`, `markdown.ts`, `ansi.ts`). `prompt.ts` tem autocomplete de `@arquivo`/`/comando`; `index.ts` desenha a saída ao vivo de `execute_command`/progresso MCP (`LiveRegion`: durante o turno, tudo é escrito por `live.print`, nunca direto no stdout) e o diff colorido; `src/ascii.ts`: banner `SILICONFLOWER` responsivo. `src/services/completion.ts` e `src/services/file-list.ts`: ranking de sugestões e índice de arquivos respeitando `.gitignore`. `src/services/path-hint.ts`: caminhos parecidos no erro de arquivo não encontrado.
- `src/llm.ts`: loop de streaming e ferramentas (sem teto fixo de passos: termina na resposta sem ferramentas, em erro, no cancelamento ou num limite), compactação semântica por LLM com fallback determinístico, execução paralela de ferramentas somente leitura (`concurrencySafe`/`readOnlyHint`, pool de 6), fallbacks de parâmetros e o resumo final de um turno parado (`wrapUp`). `turn-limits.ts`: orçamentos de passos, tokens e tempo (`TurnBudget`) e o detector de loop (`LoopGuard`). `context.ts`: compactação, truncamento de saídas e seleção do que resumir (preserva o raciocínio integral e descarta turnos antigos antes de cortar resultados não vistos). `providers/`: protocolo Messages da Anthropic (cliente e builders em `anthropic-messages.ts`, loop em `llm.ts`), modelos testados, janelas e limites (`catalog.ts`), perfis de modelo (`profiles.ts`), classificação de erros (`errors.ts`), timeouts de conexão/inatividade (`http.ts`) e ajuste de parâmetros de pedidos únicos (`one-shot.ts`: check, sampling e compactação); `reasoning.ts` reconhece Qwen, DeepSeek e GLM pelo nome do modelo e escolhe os parâmetros de raciocínio; `services/media.ts` escolhe o formato de mídia que o modelo aceita e o limite por arquivo.
- `src/tool-policy.ts`: allowlist do modo `plano` e motor de permissões (`allow`/`ask`/`deny` por tool, comando, caminho e MCP). `src/services/snapshot.ts`: snapshots Git por turno (`/undo`, `/diff`). `src/agents.ts`: agentes customizáveis (`~/.siliconflower/agents/*.md`, `.siliconflower/agents/*.md`, `/agent <nome>`, delegáveis por `run_task` com `agent`). `src/commands.ts`: comandos `/` customizados (`~/.siliconflower/commands/*.md`, `.siliconflower/commands/*.md`, `$ARGUMENTS`). `src/cost.ts`: `prices` do `config.json` e cálculo do custo em dinheiro (`/cost`, `run --json`).
- `src/command-split.ts`: separa comandos encadeados, para as permissões avaliarem cada parte. `src/command-risk.ts`: reconhece `sudo` (recusado), `pkexec` e instalações globais (perguntam) nos comandos do modelo.
- `src/doctor.ts`: verificações de diagnóstico (`siliconflower doctor` e `/doctor` na CLI) e correções seguras (`--fix`). `provider-check.ts`: pedido mínimo ao provedor.
- `src/tools.ts`: ferramentas nativas (schema + `run`). `read_skill` fica em `skills.ts`.
- `src/shell.ts`: toda execução de shell (`$SHELL -c`, `detached: true` em grupo de processos próprio para `killProcessTree`; no Windows, PowerShell 5.1 num Job Object, `windows-job.ts`). `runProgram` chama um programa sem shell. `platform.ts`: detecção do sistema, shell padrão e sinais. `project.ts`: detecção de projeto (`SILICONFLOWER.md`/`AGENTS.md`).
- `src/services/`: memória, mídia, subagentes, tarefas em background, conversas salvas, web, artefatos, worktrees, repomap, smart-edit, `elicitation.ts`/`sampling.ts` (capabilities do cliente MCP).
- `src/core/hooks.ts`: hooks (nove eventos: `preTool`/`onCommand`/`onPromptSubmit` bloqueiam; `postTool`/`onEdit`/`onCompact`/`onTurnEnd`/`onSessionStart`/`onSessionEnd` observam). `mcp.ts`: cliente MCP (transporte stdio em `mcp-stdio.ts`, resposta HTTP cortada em `mcp-http.ts`; `roots`, `elicitation`, `sampling` desligável por servidor com `"sampling": false`, `completion`, `logging`). `mcp-server.ts`: servidor MCP (`siliconflower mcp`, `ask` em processo com MCP quente). `workspace-runtime.ts`: runtime quente por workspace (`McpManager` reutilizado entre sessões).

## Regras (cada uma já causou bug)

- **Shell só via `src/shell.ts`** (`runShell`/`startShell`). Matar só o processo pai deixa filhos órfãos: `startShell` roda em grupo de processos próprio (`detached: true`) e `killProcessTree` envia `SIGTERM` e depois `SIGKILL` para `-pid`. No Windows não há grupo nem sinais: processo novo passa por `spawnTree`, que o põe num Job Object.
- **Dois sistemas**: caminho se compara por `fs-util.ts` (no Windows, `\\` e `/` são iguais e maiúsculas não contam), e o que vai para o modelo ou para o usuário usa `/`. Comando em teste precisa de versão PowerShell (`isWin` em `tests/helpers/processes.ts`): `&&`, `printf` e `$VAR` não existem lá. Programa chamado pelo nome passa por `spawnTree` ou `programPath`: o Windows procura primeiro na pasta atual, e um `git.cmd` do repositório aberto rodaria no lugar do Git.
- **Saída antes de `process.exit`**: espere o callback da própria escrita. Sem isso, num pipe, o texto pode sair cortado.
- **Nada de `process.stdout`/`stderr.write` na sessão, nas ferramentas e no cliente MCP**: no servidor `siliconflower mcp`, o stdout é o protocolo JSON-RPC, e lixo nele quebra o cliente. Use `log()` de `logger.ts`, que nunca lança exceção.
- **Ferramenta nova**:
  - schema e `run` em `tools.ts`;
  - decida se entra na allowlist de `tool-policy.ts` (fora dela, fica bloqueada no modo `plano`);
  - honre `ctx.signal` se puder demorar;
  - só entra em `CANCELLABLE_BUILTINS`, que impõe timeout fixo, se nunca rodar por mais de ~1 min;
  - devolva `isError: true` em qualquer falha.
- **Histórico da API**: toda mensagem `assistant` com `toolCalls` vem seguida dos resultados `tool` correspondentes. Nunca guarde um turno incompleto (veja `done.messages` em `llm.ts`).
- **Credenciais**: o cliente do provedor só nasce em `createClient` (`anthropic-messages.ts`), que envia uma lista fixa de cabeçalhos. Sem isso, o SDK lê as variáveis `ANTHROPIC_*` do ambiente e mandaria a chave da Anthropic de quem usa para a Alibaba.
- **Config**: `loadConfig()` aplica as variáveis de ambiente e serve só para execução. Para editar ou salvar, use `loadStoredConfig()`.
- **Dados por projeto**: use `getWorkspaceDataDir(cwd)`, que resolve a raiz do projeto. Não grave arquivos na pasta do usuário sem ele pedir.
- **Argumentos do modelo não são confiáveis**: caminhos passam por `isPathBlockedSafe`, números por clamp.
- **CLI**: a lógica da conversa fica em `session.ts`, não em `src/cli/`.
- **Abortar stream**: o SDK da Anthropic encerra a iteração em silêncio ao abortar. Confira `signal.aborted` depois do stream (`llm.ts`), senão o turno cancelado parece concluído e as ferramentas recebidas executam.
- **Versão**: nunca edite à mão; `npm run release <versão>` muda `package.json`, `package-lock.json`, `src/version.ts`, o badge do README e o `CHANGELOG.md` juntos (`tests/version.test.ts` e `tests/docs-sync.test.ts` verificam).

## Ao mudar comportamento

- Teste em `tests/`. Regressões de bugs vão em `tests/regressions.test.ts`.
- `CHANGELOG.md`: uma linha por item em `[Unreleased]`.
- `README.md` (resumo) e `docs/GUIA.md` (detalhes) se a mudança afeta quem usa; `docs/ARCHITECTURE.md` se afeta fluxo ou arquitetura; `SECURITY.md` se afeta garantias de segurança.
- Contagens (número de ferramentas etc.) aparecem só no README.
- `tests/docs-sync.test.ts` confere o badge de versão, a contagem e a lista de ferramentas (README e ARCHITECTURE) e os comandos da CLI no README: se falhar, atualize a doc, não o teste. O CI (`scripts/check-changes.ts`) recusa mudança de código sem linha no CHANGELOG.

## Referência

`docs/ARCHITECTURE.md` cobre o fluxo de uma mensagem, provedores e raciocínio, projetos e memória, hooks, modo `plano`, MCP e a tabela de ferramentas. Para o detalhe de cada ferramenta, os schemas em `src/tools.ts` são a fonte.
