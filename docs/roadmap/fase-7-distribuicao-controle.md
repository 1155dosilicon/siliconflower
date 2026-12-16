# Fase 7 — Distribuição, Confiança e Controle do Usuário

> **Status:** planejada (spec escrita após a release 0.19.0, que fechou as fases 0–6).
>
> **Tema:** o núcleo do agente (MCP, LSP, multi-provider, permissões, snapshots, CLI) está pronto e lançado. Esta fase ataca o que separa "funciona no meu terminal" de "ferramenta confiável para uso diário": atualização segura do binário, prova de que a CLI real funciona de ponta a ponta, e comandos para o usuário ver e controlar o que está valendo na sessão.

---

## 1. `siliconflower upgrade`, checksum e aviso de nova versão

Hoje o binário só é atualizado à mão (baixar da release, `chmod +x`, `mv`), o `release.yml` publica só o executável e nada avisa que existe versão mais nova.

- [ ] **Subcomando `siliconflower upgrade [--check] [--yes]`** (`src/index.tsx` + `src/update.ts` ou `src/services/updater.ts`):
  - consulta `https://api.github.com/repos/1155dosilicon/siliconflower-linux/releases/latest` com timeout curto (ex.: 10 s) e `User-Agent: siliconflower/<versão>`;
  - compara a versão do release (`tag_name` sem o `v`) com `APP_VERSION` usando comparação semântica numérica (reaproveitar `compareVersions`, hoje em `scripts/release.ts`);
  - `--check` só informa (atualizado / versão nova disponível) e sai com código 0; sem `--check` baixa o asset `siliconflower-linux-x64`;
  - antes de instalar, baixa também `SHA256SUMS` do mesmo release e **confere o SHA-256** do arquivo baixado; checksum ausente ou divergente aborta sem tocar no binário;
  - instalação atômica: grava em arquivo temporário no mesmo diretório do executável, aplica `chmod 755`, preserva o antigo como `<binário>.old` e troca com `rename` (em falha, o antigo continua valendo); erro claro quando o diretório não é gravável (sugerir `sudo` ou instalação manual);
  - sem TTY e sem `--yes`, só imprime o que faria (não baixa nem troca);
  - **recusa** quando o Siliconflower está rodando a partir do código-fonte (`bun start`/`bun run src/index.tsx`, executável é o `bun`), dizendo para usar `git pull && bun run install`.
- [ ] **`release.yml` publica `SHA256SUMS`** junto do `siliconflower-linux-x64` (`sha256sum` no passo "Collect files"); o formato precisa ser compatível com `sha256sum -c`.
- [ ] **Aviso passivo de nova versão**: cache em `~/.siliconflower/update-check.json` (`latest`, `checkedAt`, TTL 24 h), consultado sem bloquear o boot da CLI interativa; quando há versão maior, o banner/status mostra uma linha discreta (`nova versão X.Y.Z — siliconflower upgrade`). Falha offline é silenciosa. Nunca checa em `siliconflower run`, `siliconflower mcp`, `doctor --offline` nem com `SILICONFLOWER_NO_UPDATE_CHECK=1`.
- [ ] **`siliconflower doctor`** ganha a verificação `update` (status de aviso, nunca `fail`; respeita `--offline` e o cache; `--json` inclui os campos).
- [ ] **Instalação documentada com checksum**: `README.md` e `docs/GUIA.md` mostram o `curl` do binário + `SHA256SUMS` + `sha256sum -c`, e o `siliconflower upgrade`. `docs/ARCHITECTURE.md` descreve o fluxo do upgrade. `SECURITY.md` registra que o upgrade só aceita HTTPS + checksum publicado no mesmo release e que a checagem passiva não envia dados além do pedido à API pública.
- [ ] Testes em `tests/` (servidor HTTP local simulando a API do GitHub e o download do asset, sem rede externa): comparação de versão, `--check`, recusa em execução pelo código-fonte, checksum divergente não altera o binário, troca atômica com sucesso (usando um `PATH`/diretório temporário e um "binário" falso), cache de 24 h e `SILICONFLOWER_NO_UPDATE_CHECK=1`.

## 2. Testes end-to-end da CLI real (PTY + provedor falso)

Os testes atuais exercitam a CLI com streams mockados (`tests/cli*.test.ts`), não o binário/processo real com terminal. Regressões de prompt, raw mode, streaming e autocomplete só aparecem num PTY de verdade.

- [ ] **Provedor falso** em `tests/helpers/fake-provider.ts`: servidor HTTP em `127.0.0.1:0` compatível com Chat Completions, com roteiros programáveis (texto simples, texto em pedaços, `tool_calls` como `execute_command` e `edit_file`, resposta de erro/uso) e suporte a `stream: true` (SSE com `data:`/`[DONE]`). A CLI é apontada para ele com `SILICONFLOWER_BASE_URL`, `SILICONFLOWER_API_KEY` e `SILICONFLOWER_MODEL` (sem chave real, sem rede externa).
- [ ] **Helper de PTY** em `tests/helpers/pty.ts`: abre um pseudo-terminal sem dependência nova usando `script -qefc "<cmd>" /dev/null` (util-linux) ou equivalente; `test.skipIf` com mensagem clara quando o ambiente não tiver `script`. Cada teste roda com `SILICONFLOWER_DATA_DIR` temporário e `config.json` já pronto (sem passar pelo assistente).
- [ ] **`tests/e2e-cli.test.ts`** cobrindo, pela CLI real:
  - boot: banner, prompt, status bar e `/exit`;
  - um turno com streaming Markdown e cartão de ferramenta;
  - `execute_command` mostrando saída ao vivo e colapsando ao concluir;
  - autocomplete `@arquivo` e `/comando` (`Tab` aceita, `↑`/`↓` escolhe, `Esc` fecha);
  - permissão `ask` com o prompt `[S]im / [N]ão / [E]sta sessão / [P]rojeto`;
  - `Esc`/`Ctrl+C` cancelando um turno em andamento sem sair da CLI;
  - `/mode`, `/undo` e `/diff` numa sessão que editou arquivo.
- [ ] **Fluxos sem TTY**: `siliconflower run --json -q "..."` contra o provedor falso (uma linha de JSON válida) e um smoke de `siliconflower mcp` com cliente MCP de teste (`initialize` + `tools/list`), no processo.
- [ ] Os testes e2e rodam no job `linux-x64` do CI, dentro do timeout atual de 20 min (manter a suíte rápida: poucos casos, um servidor por arquivo). `docs/ARCHITECTURE.md` (seção de testes/CI) menciona os e2e.

## 3. `/permissions` e `/hooks` na CLI

As regras de permissão e os hooks efetivos só aparecem no `config.json` ou via ferramenta do modelo (`show_hooks`). Falta o usuário ver e ajustar o que vale ali na sessão.

- [ ] **`/permissions`**: lista as regras efetivas mostrando a origem (config, agente ativo, aprovações "Esta sessão") e a precedência `deny > allow > ask`, mais o resumo do padrão inteligente (destrutivo pergunta, `readOnlyHint` libera).
- [ ] **`/permissions allow|ask|deny <regra>`** valida a sintaxe dos formatos suportados (`tool:<glob>`, `mcp:<servidor>/<ferramenta>`, `command:<glob>`, `path:<glob>`, nome puro) e grava em `permissions` no `config.json` usando `loadStoredConfig()` (mesmo caminho do "Projeto" no prompt de permissão); **`/permissions remove <regra>`** tira a regra; **`/permissions reset`** limpa só as aprovações "Esta sessão" (`sessionAllowed`). O efeito vale já na próxima ferramenta do turno seguinte e nunca imprime chaves/segredos.
- [ ] **`/hooks`**: lista os hooks efetivos por evento (`preTool`, `postTool`, `onEdit`, `onCommand`, `onSessionStart`, `onSessionEnd`) com origem (config ou `hooks.json` do workspace/global), o aviso do `hooks.json` de repositório ignorado (`ignoredRepoHooksFile`) e quais podem bloquear.
- [ ] Novos comandos entram em `SLASH_COMMANDS` (autocomplete), `/help`, na tabela de `/comandos` do `README.md` e no `docs/GUIA.md`; `SLASH_COMMANDS` e o `tests/docs-sync.test.ts` precisam continuar verdes. `SECURITY.md`/`ARCHITECTURE.md` citam o `/permissions` como forma de editar regras (mesmo efeito de editar o config).
- [ ] Testes em `tests/fase-7-*.test.ts` chamando `handleSlashCommand` como nos testes de CLI atuais: listagem, adição/remoção persistida no config (com `SILICONFLOWER_DATA_DIR` temporário), validação de regra inválida, reset só das aprovações de sessão e origem dos hooks.

## 4. `/tasks` na CLI: tarefas em background e subagentes

Hoje o agente avisa quando uma tarefa termina, mas o usuário só vê o estado pelo texto do modelo ou pela ferramenta `manage_background_task`. Falta o equivalente de `/mcp` para tarefas.

- [ ] **`/tasks`** lista as tarefas do `session.context.backgroundTasks` (comando e subagente) com id, tipo, status, tempo decorrido e comando/descrição; inclui as sessões de subagente do `session.context.subagents`. Atualiza a cada chamada e, com a lista vazia, diz isso em uma linha.
- [ ] **`/tasks <id>`** mostra o detalhe (status, comando/cwd/descrição, últimas linhas de saída disponíveis) e **`/tasks stop <id>`** / **`/tasks stop all`** encerram pelos mesmos caminhos de `manage_background_task` (`BackgroundTasks.kill`/`killAll` via `src/shell.ts`), sem matar só o processo pai (a árvore inteira é encerrada).
- [ ] O comando não interfere no wakeup automático de tarefa concluída nem nas notificações da CLI; funciona com tarefas rodando (turno ativo ou ocioso).
- [ ] Novo comando em `SLASH_COMMANDS`, `/help`, README e `docs/GUIA.md`; `docs/ARCHITECTURE.md` menciona `/tasks` ao lado de `manage_background_task`.
- [ ] Testes em `tests/fase-7-*.test.ts`: lista vazia, tarefa de comando em background listada e parada, tarefa de subagente listada, `stop all`, e id inexistente devolvendo erro claro.

---

## Critério de pronto da Fase 7

- `bun run typecheck`, `bun test` e `bun run build` 100% verdes; os e2e em PTY rodando no CI (`linux-x64`) sem rede externa, ou pulados com mensagem quando `script` não existir.
- `siliconflower upgrade --check` e `upgrade` funcionando contra a release real (verificação manual no Linux), com o fluxo de download/checksum coberto por teste com servidor HTTP local.
- `siliconflower doctor` mostrando a verificação `update` sem quebrar `--offline`/`--json`.
- `/permissions`, `/hooks` e `/tasks` disponíveis na CLI interativa (autocomplete e `/help`), com README, `docs/GUIA.md`, `docs/ARCHITECTURE.md` e `SECURITY.md` atualizados e linhas em `CHANGELOG.md` (`[Unreleased]`, uma por item).
- Tabela **Estado atual** de `docs/roadmap/README.md` marcando a Fase 7 como mergeada na `main` no mesmo PR que fechar a fase.

## Fora de escopo (ideias para depois)

- Preços por modelo e `/cost` em dinheiro: `src/providers/catalog.ts` tem janela e limite de saída, não tabela de preços.
- Publicação em gerenciadores de pacote (AUR, apt, Snap) e binários ARM.
- Empacotamento do MCP como serviço/systemd.
