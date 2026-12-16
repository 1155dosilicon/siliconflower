# Arquitetura do Siliconflower

Referência para quem vai mudar o código. Comandos, regras e mapa resumido estão em [AGENTS.md](../AGENTS.md); uso, instalação e configuração estão no [README](../README.md) (resumo) e no [Guia de uso](GUIA.md) (detalhes).

## Fluxo de uma mensagem

1. **`index.tsx`** carrega a configuração efetiva (`config.json` + variáveis de ambiente), aplica as flags da CLI e, sem subcomando, abre a CLI interativa (`src/cli/index.ts`) quando o terminal é TTY (sem TTY, imprime a ajuda e indica `siliconflower run`). Se a configuração estiver incompleta, abre o assistente no terminal. Um `config.json` que existe mas não pode ser lido (JSON inválido, sem permissão) é um erro (`ConfigFileError`) e nunca é tratado como ausente: o assistente gravaria um arquivo novo por cima, perdendo hooks e MCP.
2. **`AgentSession`** (`session.ts`), ao iniciar, carrega as skills (do usuário e do projeto) e conecta os servidores MCP. Uma falha de MCP vai para o log e aparece como aviso na interface, sem bloquear as ferramentas nativas.
3. **A cada mensagem**, monta o prompt de sistema (`modes.ts`):
   - identidade, foco do modo e regras comuns;
   - instruções do projeto, delimitadas por `<instrucoes_do_projeto>`, e índice de memórias (`buildMemorySystemPrompt`);
   - prompt personalizado do usuário;
   - lista de skills (nome e `description` do frontmatter, com o título como fallback) e, por último, data, diretório atual e shell.
4. **`llm.ts`** (`streamChat`) roda o loop:
   - antes de **cada** requisição, recompacta o histórico (`compressHistory`: acima do orçamento de tokens estimados, `contextTokens` com padrão de 90 mil — 800 mil num modelo DeepSeek —, descontados o prompt de sistema e os schemas, reduz o conteúdo antigo e descarta turnos inteiros; o número de mensagens não conta). A partir de ~80% do orçamento efetivo de histórico, tenta primeiro a **compactação semântica**: um pedido sem ferramentas ao próprio modelo gera um resumo estruturado (objetivo, decisões, arquivos modificados, testes, pendências) e substitui os turnos antigos, preservando os recentes; se o resumo falhar ou não houver provedor, `compressHistory` segue como fallback determinístico. `/compact` (`AgentSession.compact()`) força o mesmo caminho na hora. Acima do orçamento, encurta primeiro os resultados de ferramenta que o modelo já viu, depois as mensagens do modelo e as do usuário. Os resultados do passo que acabou de rodar, que o modelo ainda não viu, vêm depois: se não couberem, dividem o espaço que sobra (os pequenos ficam inteiros) e cada um termina, numa quebra de linha, com uma nota que diz como ler o resto (em `read_file`, a linha do `offset`). O pedido atual fica no fim da fila; os argumentos das chamadas continuam um objeto JSON válido (`shrinkToolArguments`), e no Xiaomi MiMo o raciocínio das mensagens com chamadas fica, encurtado, enquanto no DeepSeek o de toda mensagem `assistant` fica (`keepAssistantReasoning`);
   - faz o streaming e executa as chamadas de ferramenta; **chamadas somente leitura consecutivas** (nativas marcadas `concurrencySafe` e MCP com `annotations.readOnlyHint: true` sem `destructiveHint`) rodam concorrentemente num pool de até 6, mantendo a ordem exata das mensagens `role: "tool"` no histórico — uma chamada de escrita separa os lotes. Cada passo concluído (a mensagem com as chamadas, um resultado para cada uma e o anexo de mídia) sai como evento `step`. Quando o mesmo passo é pedido de novo (conexão perdida, resposta só com raciocínio; veja [Provedores e raciocínio](#provedores-e-raciocínio)), sai o evento `retry`, e a sessão descarta o texto e o raciocínio recebidos desde o último `step`;
   - **steering**: mensagens enviadas por `AgentSession.steer()` enquanto o turno roda são drenadas por `takeSteering` e entram como `user` antes do próximo passo (ou no lugar de encerrar, se chegarem durante a resposta final);
   - repete até a resposta não ter mais ferramentas. Não há limite de passos: uma tarefa longa só termina na resposta final, num erro ou no cancelamento, e a recompactação a cada passo mantém o pedido dentro do orçamento. Os limites ficam em `turn-limits.ts`, que só mede: `llm.ts` decide entre os passos. `LoopGuard` conta, no turno, a mesma chamada (mesmo nome, mesmos argumentos em qualquer ordem e mesmo resultado; um resultado diferente zera a conta), o mesmo erro seguido de uma ferramenta com quaisquer argumentos (`errorSignature`: primeira frase, sem números; um sucesso da ferramenta zera) e buscas seguidas sem resultado (`isEmptyResult`); acrescenta ao resultado um aviso na 3ª vez, uma instrução de correção na 5ª e, nas duas primeiras contas, pede a parada na 8ª. `TurnBudget` soma passos, o custo dos tokens (o `usage` de cada pedido, estimado se o provedor não manda) e tempo contra `askAfterSteps`/`askAfterTokens`/`askAfterMinutes` (`0` desliga). O custo pondera a entrada por `PREFILL_WEIGHT` (0,1) e a entrada vinda do cache de prompt por `CACHE_HIT_WEIGHT` (0,025): a cada passo o contexto inteiro é reenviado, e contar o prefill inteiro transformaria o orçamento num limite de passos disfarçado (8M divididos pelo contexto de 90 mil dariam ~89 passos, e ~400 com um contexto pequeno). O cache é lido de `prompt_tokens_details.cached_tokens` (OpenAI) ou `prompt_cache_hit_tokens` (DeepSeek); um provedor que não informa conta tudo como entrada nova, e um que não manda `usage` conta tudo como saída, que superestima. A saída não tem desconto, porque é ela que custa de verdade. Os dois pesos vêm de `tokenWeights` no `config.json` (`{ prefill: 1, cacheHit: 1 }` volta à soma bruta do provedor), então quem sabe o preço do próprio plano ajusta o limite em vez de aceitar o padrão. Num limite ou loop, `ChatOptions.confirmContinue` pergunta se continua (a sessão usa `askUser`, como `ask_question`); seguir dá outro orçamento inteiro a partir dali (`extend`) e zera o `LoopGuard`. Sem `confirmContinue` (subagentes, `run` sem terminal), o modelo recebe um aviso no último resultado quando falta 10% de um orçamento (`landingNotice`) e, no limite, `wrapUp` faz um último pedido com `tool_choice: "none"` (sem ferramentas, se o provedor recusar) e a instrução de `wrapUpPrompt`, que não entra no histórico; a resposta vira a mensagem final, depois de `limitHeader`, e o evento `limit` sai antes do `done`.
5. **O evento `done`** traz em `messages` o que o turno produziu: `assistant` com `toolCalls`, resultados `tool` e a resposta final. A sessão acrescenta isso ao histórico da API, separado das mensagens exibidas. Turnos cancelados ou com erro guardam os passos concluídos (eventos `step`) e, depois deles, o texto do passo interrompido com o motivo (`[Erro: ...]` ou `[interrompido pelo usuário]`): o modelo continua sabendo o que suas ferramentas já fizeram. Um passo cortado pelo cancelamento é fechado com o resultado `NOT_RUN_AFTER_CANCEL` para as chamadas que não rodaram. Chamadas de uma resposta ainda em recepção não entram, porque não rodaram.
6. **`buildOpenAIMessages`** descarta resultados `tool` cuja chamada foi compactada, evitando HTTP 400 por mensagem órfã.

Antes de tudo, `llm.ts` troca por `***` as chaves que o agente conhece (`knownSecrets` em `config.ts`: a de API e as de MCP) no resultado de cada ferramenta, para elas não chegarem ao modelo, à interface nem às conversas salvas. Saídas de ferramenta acima de 32 mil caracteres são truncadas (início e fim). O conteúdo completo vai para `~/.siliconflower/outputs/` e o caminho aparece na resposta (`processToolOutput`); arquivos ali com mais de 7 dias são apagados na primeira gravação de cada execução. `read_file` não chega a esse corte: devolve linhas inteiras até cerca de 28 mil caracteres e diz em que linha continuar.

O histórico só é compactado (`compressHistory`) quando passa do orçamento de tokens, que é `contextTokens` do `config.json` (padrão 90 mil; 800 mil num modelo DeepSeek) menos o prompt de sistema e os schemas das ferramentas. O orçamento é uma estimativa (`estimateTokens`: razões separadas para ASCII, acento latino e caracteres largos, porque CJK, cirílico e emoji custam até um token por caractere), então quando o provedor recusa o pedido por tamanho (`isContextOverflow`: mensagem ou código de contexto excedido, nunca um 413 sozinho, que é o caso de mídia grande) o histórico é cortado para 60% e o pedido é repetido, até 2 vezes, em vez de o turno terminar. O plano aberto (`todowrite`) entra na nota de compactação, para o que falta sobreviver a um histórico descartado. `429` e `5xx` (`isTransientFailure`) são repetidos até 3 vezes com espera exponencial, respeitando o `Retry-After` do provedor (`retryAfterMs`); o retry interno do SDK fica desligado (`maxRetries: 0`) para não multiplicar as tentativas. O stream tem dois timeouts de 300 s: o de conexão e o de inatividade (`withIdleTimeout`), para o provedor que para de enviar no meio da resposta. Uma conexão perdida no meio da resposta (`isConnectionDrop`: `ECONNRESET`, "socket connection was closed" e afins, nunca um erro HTTP) faz o passo ser pedido de novo até 2 vezes, com espera curta; nada roda em dobro, porque as ferramentas só executam depois que a resposta termina. Um erro só conta como cancelamento quando o sinal do turno foi abortado (`isCancellation`), nunca pelo texto da mensagem. O corte é feito em `llm.ts`, para todo resultado: ferramentas nativas, MCP e subagentes. Imagens e áudios devolvidos por MCP viram uma nota curta (`mcpContentText`), em vez de Base64 como texto.

**Cancelamento**: `Esc` ou **Parar** na interface chama `AgentSession.cancel()`, que aborta o `AbortController` do turno. O SDK da OpenAI encerra o stream em silêncio ao abortar, então `llm.ts` confere o sinal depois do stream e antes de cada ferramenta: um turno cancelado nunca conta como concluído nem executa as chamadas já recebidas. O sinal chega:
- à requisição HTTP;
- aos comandos, que têm a árvore de processos encerrada;
- aos subagentes e às ferramentas deles;
- às chamadas MCP;
- às buscas recursivas (`grep_content`, `search_files`, `repo_map`, `find_symbol`) e à consulta DNS do `web_fetch`;
- aos hooks (uma ferramenta cancelada durante o `preTool` não roda);
- a uma pergunta pendente de `ask_question`.

## Sessão e interfaces

`AgentSession` (`session.ts`) concentra a conversa e não depende de interface: histórico da API, despacho de ferramentas, modo `plano`, cancelamento e `ask_question`. Cada sessão tem um `SessionContext` (`session-context.ts`) com o próprio `cwd`, `TodoStore`, `BackgroundTasks`, `SubagentRegistry` e `FileStateStore` (impressões digitais dos arquivos lidos/escritos para o stale check) — nada disso é mais singleton do processo, então duas sessões (ou um subagente num worktree) não misturam estado. O `WorkspaceRuntime` (`workspace-runtime.ts`) mantém o `McpManager` e o `LspManager` quentes por workspace e os fecha junto com o runtime. As ferramentas recebem `ctx.cwd` e os registros da sessão pelo `ToolContext`; `run_task` aceita `cwd` para o subagente trabalhar num worktree isolado. As interfaces leem `getState()` (objeto substituído a cada mudança, nunca alterado), assinam `subscribe`/`onStreamEvent` e chamam as ações (`send`, `steer`, `cancel`, `answer`, `setMode`, `setReasoning`, `editLastMessage`, `renameConversation`, `killBackgroundTask`, `compact`).

- **Anexos**: `send(texto, arquivos)` grava cada arquivo em `workspaces/<workspace-id>/uploads/` e o envia ao modelo na mensagem do usuário (`services/media.ts`, os mesmos formatos e limites de `read_media`). A conversa salva guarda só o caminho.
- **Editar a última mensagem**: `editLastMessage(texto)` tira do histórico da API, da tela e dos cartões o último turno e roda outro com o novo texto. O corte acontece antes de qualquer `await`, então o servidor redesenha as páginas logo após a chamada. O que as ferramentas do turno antigo já fizeram não é desfeito.
- **Tarefas em background**: o estado traz `backgroundTasks`, só com o que ainda roda. **Parar** encerra o turno, não essas tarefas; a interface as lista e encerra uma a uma. Cada sessão tem o próprio registro: quando um comando ou subagente termina sozinho (`completed`/`failed`), `onSettled` dispara um aviso ao agente — se o turno está rodando, entra como steering; se está ocioso, `onWakeup` entrega o texto ao front end, que a CLI transforma num novo turno (com ninguém ouvindo, fica guardado para o próximo turno).
- **Duas janelas no mesmo projeto**: cada gravação leva uma revisão aleatória (`rev`), e ao salvar `ConversationStore.save` confere se o arquivo ainda tem a revisão que esta sessão viu por último (arquivos antigos, sem `rev`, são comparados por `updatedAt`). Se outra janela gravou no meio, a conversa é salva como cópia, com outro id, em vez de apagar os turnos da outra.
- **Texto da resposta**: o servidor manda só o trecho novo (`liveAppend`) enquanto a resposta cresce.

- **CLI interativa** (`src/cli/`, `src/ascii.ts`): interface de terminal em ANSI puro (sem Ink/React), com fluxo contínuo preservando o scroll nativo do terminal. Exibe o banner ASCII responsivo (`renderLogo`), histórico `voce>` / `ia>` com Markdown colorido por linha (`StreamingMarkdownRenderer`), `thinking:` discreto em cinza itálico, resumo compacto de ferramentas, caixa de entrada com divisórias e barra de status (`Model`, `Reasoning`, `Mode`, `Tools`, `Skills`, `Tokens`). Atalhos no prompt: `Shift+Tab` (modo), `Ctrl+T` (pensamento), `Ctrl+L` (limpar), `Ctrl+D` (sair); durante o turno, `Esc` ou `Ctrl+C` cancela sem fechar a CLI e o que for digitado + `Enter` vira steering para o próximo passo. Um wakeup de tarefa em background resolve o prompt ocioso com `{ type: "wakeup" }` e inicia um novo turno. Comandos `/help`, `/mode`, `/reasoning`, `/new`, `/compact`, `/conversations`, `/resume`, `/mcp` (detalhes, `reconnect`, `on`/`off`, `resources`, `prompts`), `/mcp:<servidor>:<prompt>`, `/skills`, `/doctor`, `/logs`, `/clear` e `/exit`.

- **Diagnóstico** (`doctor.ts`): `runDoctor` não depende de interface e devolve uma lista de verificações (`ok`, `warn`, `fail` ou `skip`, com o jeito de resolver). Tem duas entradas: `/doctor` dentro da CLI interativa (reaproveita o estado MCP da sessão ativa para não subir servidores stdio em dobro) e `siliconflower doctor` no terminal (`--fix`, `--offline`, `--json`, `--projects`).

  Ordem: primeiro o log (erros das últimas 24 h, lidos antes que as outras verificações gravem os seus), a pasta de dados e a configuração efetiva; depois, em paralelo, o provedor, os servidores MCP, o shell (um `echo` com acento, via `runShell`), o git, os hooks, o projeto, as skills e as conversas. O provedor é testado por `checkProvider` (`provider-check.ts`), que tira a chave de qualquer mensagem. Só uma falha (`fail`) muda o código de saída; MCP, git e log são avisos, porque o agente funciona sem eles. Nada é alterado sem `--fix`, que só faz o que não perde dado: renomeia conversas danificadas para `*.jsonl.danificada` e aplica `700` à pasta de dados. Um `hooks.json` dentro do repositório é só apontado, nunca movido.

- **Terminal avulso (`run.ts`)**: `siliconflower run` cria uma `AgentSession` com o mesmo `ConversationStore` da CLI, espera `start()`, roda um turno com `runTurn` e fecha a sessão e as tarefas em background. O texto chega por `onStreamEvent` (stdout) e as ferramentas e erros vão para o stderr; `--json` imprime `RunResult`. Ao receber `SIGTERM` ou `SIGHUP`, cancela o turno e mata as tarefas em background antes de sair.
- **Servidor MCP** (`mcp-server.ts`): `siliconflower mcp` usa o `Server` de baixo nível do SDK em stdio, com as ferramentas `ask`, `list_conversations` e `read_conversation`. No caminho normal, `ask` roda **no processo do servidor**: um `WorkspaceRuntime` (`workspace-runtime.ts`) por pasta mantém o `McpManager` quente (as conexões MCP são reaproveitadas entre asks, até 8 workspaces em LRU) e cada `ask` cria uma `AgentSession` nova que se liga a ele; cancelar a chamada ou fechar o servidor aborta a sessão em andamento (e mata as tarefas em background dela), e `stopRuns` fecha os runtimes. Quando `createMcpServer` recebe um `command` explícito, `ask` usa o caminho antigo: inicia `siliconflower run --json` em grupo de processos próprio com `cwd` na pasta pedida e a mensagem pelo stdin; as linhas `🔨` do stderr (ou o `tool_call` da sessão em processo) viram `notifications/progress` quando o cliente manda `progressToken`. O stdout é o protocolo: nada mais escreve nele.

**Conversas salvas** (`services/conversations.ts`): `AgentSession` recebe um `ConversationStore` por dependência (`getWorkspaceDataDir(cwd)/sessions`). Cada `<id>.jsonl` tem uma linha de resumo e uma de conteúdo (histórico da API, mensagens exibidas, cartões de ferramentas e tarefas). A gravação é atômica com revisão aleatória (`rev`), evitando sobrescrita entre dois terminais no mesmo projeto. Fechar no meio de uma resposta aborta o turno e `close()` espera ele ser salvo.

## Provedores e raciocínio

Todos os provedores usam Chat Completions compatível com OpenAI (`llm.ts`):

- **Xiaomi MiMo** (`reasoning.ts`; hostname `xiaomimimo.com` ou subdomínio):
  - o raciocínio vira `thinking.type` `enabled`/`disabled`;
  - `reasoning_content` é preservado na mensagem `assistant` que antecede resultados de ferramenta;
  - o seletor **Pensamento** só oferece `none` e `high` (desligado/ligado).
- **DeepSeek** (`reasoning.ts`; hostname `api.deepseek.com` ou `api.deepseek.ai`):
  - `reasoning_content` volta em **todas** as mensagens `assistant` de um pedido com `tools`, e o campo vai vazio quando o pensamento foi descartado: é assim que o raciocínio anterior continua no contexto deles (sem o campo, o modelo relê o que já tinha lido);
  - o pensamento vem ligado por padrão (`high`), então `none` é explícito: `thinking.type: "disabled"`;
  - todos os níveis vão como `reasoning_effort`, sem o rebaixamento para `high`; o limite de saída é 393216 tokens (384 mil, o teto do modelo) e o padrão de `contextTokens` é 800 mil nos modelos V4, de janela de 1M (um DeepSeek antigo hospedado em gateway, `deepseek-chat`/`deepseek-r1`, fica com os 90 mil do padrão), porque compactar a cada passo muda o começo do pedido e derruba o cache de prefixo do provedor;
  - um gateway que hospede um modelo DeepSeek (o nome é o que identifica) recebe `thinking` e o mesmo `reasoning_content` de volta em cada mensagem `assistant`; um 400 reclamando de `thinking` ou de `reasoning_content` faz o pedido ser repetido sem o campo (o `reasoning_content` só é dispensado no gateway: as APIs oficiais o exigem), e o ajuste vale até o fim do turno.
- **Demais provedores**: `low`/`medium`/`high`/`max`/`ultra` vão como `reasoning_effort`, e o seletor **Pensamento** oferece os seis níveis (com `none`). `max` e `ultra` só existem em alguns provedores: se o provedor recusar um deles, a requisição é repetida com `high`.
- **Limite de saída** (32768 tokens; 393216 num modelo DeepSeek, que é o teto dele): vai em `max_completion_tokens` para `api.openai.com` e em `max_tokens` nos demais. Se o provedor recusar o valor, a requisição é repetida com 16384. Se a resposta for cortada nele, uma chamada de ferramenta incompleta não executa (o modelo recebe o erro, e o histórico guarda `{}` no lugar do JSON quebrado) e um texto cortado termina com um aviso. O mesmo vale para um stream encerrado sem `finish_reason` e para os `finish_reason` que só o DeepSeek documenta (`insufficient_system_resource` e `aborted`), todos tratados como resposta interrompida.
- **Resposta só com raciocínio**: se o limite de saída acabar antes de qualquer texto ou chamada, o passo é repetido uma vez com menos raciocínio (`reasoning_effort` `low`; no MiMo e num modelo DeepSeek, `thinking` desligado). Se o nível já era `low` ou nenhum, ou se acontecer de novo, o turno termina com um aviso que diz isso, e o raciocínio não entra no histórico.
- **HTTP 400 só com "Request failed"**: o Xiaomi MiMo devolve isso às vezes para pedidos válidos, e a requisição é repetida uma vez.

Quando o provedor rejeita `reasoning_effort` ou o parâmetro de tokens, a requisição é repetida com o ajuste. Cada ajuste é feito no máximo uma vez e vale para os passos seguintes.

## Execução de shell (`shell.ts`)

`runShell`/`startShell` são usados por `execute_command`, hooks e tarefas em background. O shell vem de `platform.ts` (`getDefaultShell`): `$SHELL -c` (ou `/bin/bash`). Em timeout, abort ou estouro de buffer, o grupo de processos inteiro (`-pid`) é encerrado com `SIGTERM` e depois `SIGKILL`, para não deixar filhos órfãos.

## Projetos e memória

**Projeto** (`project.ts`): uma pasta é projeto quando contém `SILICONFLOWER.md` ou `AGENTS.md`; o primeiro tem prioridade. `findProject` procura na pasta atual e nas pastas acima dela, sem considerar `~`. `siliconflower init` cria o arquivo.

- **Dentro de um projeto**:
  - o conteúdo do arquivo entra no prompt como instruções, até 20 mil caracteres;
  - as memórias de projeto ficam ativas;
  - o workspace é identificado pela raiz do projeto, então as subpastas compartilham memórias, artefatos e hooks.
- **Fora de um projeto**:
  - a memória de projeto fica desligada e a leitura não cria diretórios;
  - `memory` com `save` ou `forget` no escopo `project` devolve um erro que orienta usar `global` ou `init`.

**Armazenamento**, sempre fora do repositório:

| Dado | Local |
| :--- | :--- |
| Memórias de projeto | `~/.siliconflower/workspaces/<workspace-id>/memory/` |
| Memórias globais | `~/.siliconflower/memory/` (valem em qualquer pasta) |
| Artefatos | `.../workspaces/<workspace-id>/artifacts/` ou `~/.siliconflower/artifacts/`; metadados em `<id>.meta` |
| Legado (só leitura e exclusão) | `<raiz-do-projeto>/.siliconflower/` |

`<workspace-id>` = nome da pasta + 8 caracteres do SHA-256 do caminho (`getWorkspaceDataDir`). `SILICONFLOWER_DATA_DIR` substitui `~/.siliconflower`, e a suíte de testes usa isso.

**Memória sob demanda**: o prompt recebe só o **índice** (nome, tipo, escopo e descrição; até 60 entradas e 6 mil caracteres). O modelo lê o conteúdo com `memory` (`action: "recall"`) quando for relevante. Tipos: `user`, `feedback`, `project`, `reference`.

## Hooks (`core/hooks.ts`)

| Hook | Quando |
| :--- | :--- |
| `preTool`, `postTool` | Antes e depois de cada ferramenta nativa ou MCP (não no modo `plano`) |
| `onEdit` | Depois de `write_file`, `edit_file`, `apply_patch`, `move_path` e `delete_path` bem-sucedidos |
| `onCommand` | Antes de `execute_command` |
| `onSessionStart`, `onSessionEnd` | Abertura e fechamento da sessão (GUI ou app), inclusive no modo `plano` |

Origem (`resolveHooks`), evento por evento: `hooks` do `config.json`; se o evento não estiver lá, o primeiro `hooks.json` em: workspace → `~/.siliconflower/`.

Os hooks rodam via `shell.ts`, com timeout de 30 s, e recebem estas variáveis:
- `SILICONFLOWER_EVENT`;
- `SILICONFLOWER_TOOL_NAME`;
- `SILICONFLOWER_TOOL_ARGS` (JSON; textos acima de 2 mil caracteres são encurtados, e o todo fica em até 16 mil, para caber numa variável de ambiente);
- `SILICONFLOWER_COMMAND` (até 16 mil caracteres);
- `SILICONFLOWER_FILE_PATH`.

Um `hooks.json` dentro do repositório (`<raiz>/.siliconflower/hooks.json`, lido até a 0.8.0) nunca roda, porque um projeto clonado executaria comandos seus: ele vira um aviso no log e em `show_hooks`, que indica para onde movê-lo. O resultado de um hook não bloqueia a ferramenta. A saída do `onEdit` é acrescentada ao resultado da edição (até 8 mil caracteres), que continua sem erro mesmo se o hook falhar. `show_hooks` mostra a configuração em vigor.

## Modo `plano` e MCP

**Modo `plano`**: `tool-policy.ts` define uma allowlist fechada, só com leitura, busca, web, perguntas e `todowrite`. Ferramentas com `action` entram só nas ações de leitura: `manage_background_task` (`list`, `status`), `memory` (`recall`) e `artifact` (`read`, `list`). Ferramentas MCP entram **somente** quando o servidor declara `annotations.readOnlyHint: true` (e não `destructiveHint: true`), como consultas `lsp_*`. Fica bloqueado:
- qualquer ferramenta fora da lista;
- MCP sem `readOnlyHint: true` ou marcado como destrutivo;
- subagentes;
- qualquer mutação.

A checagem é feita em `session.ts` antes de despachar a ferramenta (e os schemas fora da política nem vão ao modelo no modo `plano`). `programação` e `sistema` só mudam o foco do prompt e não restringem nada. A mesma política vale para os subagentes `research` e `plan` (`services/subagent.ts`).

**MCP** (`mcp.ts`):
- os servidores de `mcpServers` sobem via stdio (`command`, com `cwd` opcional e `stderr: "pipe"` capturado no log e em `/mcp <servidor>`) ou são acessados por HTTP/SSE (`url`, `headers` e `transport`/`type` opcional; padrão Streamable HTTP, `sse` usa o cliente SSE legado), com OAuth básico (`oauth.accessToken` estático ou `grant_type=client_credentials` em `tokenUrl`) e timeout de conexão de 20 s; `enabled: false` desativa um servidor sem removê-lo da config;
- o cliente declara `capabilities.roots` (`listChanged: true`) e responde `roots/list` com a raiz do workspace (`roots` por servidor opcional), enviada como URI `file://`;
- `resources` e `prompts` do protocolo são lidos no connect e atualizados por `notifications/resources/list_changed` e `notifications/prompts/list_changed`: `mcp_list_resources` e `mcp_read_resource` (nativas, somente leitura) expõem os recursos (texto ou imagem como mídia), e os prompts viram `/mcp:<servidor>:<prompt> [arg=valor ...]` na CLI;
- `notifications/tools/list_changed` relê as ferramentas do servidor em runtime, atualiza `toolCount` e o cache de schemas da sessão (`McpManager.onChange`); a sessão também reage a ativar/desativar e reconectar via `/mcp reconnect|on|off`;
- **carregamento sob demanda**: acima de 15 ferramentas MCP não-`eager` (ou de 8 mil tokens de schema) só um índice compacto (`formatMcpToolIndex`) vai no prompt de sistema; `mcp_describe_tool` mostra descrição e schema e `mcp_activate_tool` ativa uma ferramenta ou um servidor inteiro. `llm.ts` relê `getTools()` a cada passo, então a ferramenta ativada já entra no próximo pedido. `"eager": true` por servidor mantém os schemas sempre enviados;
- `.mcp.json` na raiz do workspace é lido por `mcp-project.ts`, com expansão de `${VAR}`/`${VAR:-padrão}` e filtros `allowedTools`/`disabledTools` por servidor. O arquivo só conecta após aprovação explícita (CLI interativa ou `run` interativo); o hash SHA-256 do conteúdo fica em `~/.siliconflower/workspaces/<id>/trusted-mcp.json` e editar o arquivo pede aprovação de novo. Sem terminal (`run` não interativo, `siliconflower mcp`), um `.mcp.json` não aprovado é ignorado com aviso. Os servidores do projeto sobrepõem os de mesmo nome do `config.json` e seus segredos entram na redação (`knownSecrets` via `runtimeConfig`);
- as `instructions` do handshake (`client.getInstructions()`) entram no prompt de sistema (`<instrucoes_mcp>`), e as `annotations` de cada ferramenta são preservadas;
- um servidor cuja conexão caiu é reconectado antes da chamada seguinte; a chamada que falhou nunca é repetida sozinha, porque pode já ter tido efeito;
- as ferramentas são expostas como `mcp_<servidor>_<ferramenta>_<hash>` (no máximo 64 caracteres, sem colisões), e o nome original é usado só no transporte. Um nome sem o `_<hash>` ou o `originalName` puro vale quando único (`resolveMcpToolName`); fora isso, o modelo recebe os nomes certos ou os mais parecidos (`toolNotFoundMessage`), também para nomes nativos errados;
- cada chamada tem timeout padrão de 300 s (ajustável por servidor em `timeoutMs`, de 5 s a 30 min), é cancelável e usa `resetTimeoutOnProgress` + `onprogress`;
- `structuredContent` é serializado quando `content` vem vazio, imagens válidas viram anexos de mídia (`ToolResult.media`) e `isError: true` do servidor chega ao modelo como erro.

## Ferramentas nativas

Os schemas em `src/tools.ts` são a fonte de verdade; esta tabela só indica onde está cada coisa e o comportamento que não é óbvio.

| Ferramenta | Implementação | Observações |
| :--- | :--- | :--- |
| `read_file`, `write_file`, `list_directory`, `create_directory`, `move_path`, `file_info` | `tools.ts` | Caminhos validados por `isPathBlockedSafe` (`/etc`, `/root`, `/boot`, `.ssh`, `.aws`, o `config.json` global, incluindo links) |
| `read_media` | `tools.ts` + `services/media.ts` | Veja "Mídia" abaixo |
| `delete_path` | `tools.ts` | Exige `confirm: true`; protege raízes de disco, a pasta do usuário, o cwd e as pastas acima deles |
| `edit_file` | `services/smart-edit.ts` | Correspondência exata → quebras de linha normalizadas → espaços flexíveis (erro se ambíguo); preserva CRLF; stale check por `mtime`/hash contra a última leitura/escrita e mini-diff unificado no retorno |
| `apply_patch` | `tools.ts` | Vários blocos, gravação única; preserva CRLF; stale check e mini-diff unificado no retorno |
| `search_files` | `glob-util.ts` | No máximo 1000 resultados, 200 exibidos com aviso; não entra nas pastas bloqueadas, nem com `includeHidden` |
| `grep_content` | `grep.ts` | Usa `rg --json` quando instalado (respeitando `.gitignore`) com fallback JS que também aplica `.gitignore`; `contextLines`, `caseSensitive` e `filesOnly`; ignora `IGNORED_SOURCE_DIRS`, pastas ocultas e bloqueadas, binários e arquivos acima de 2 MB; para em 200 ocorrências e avisa; recusa regex com repetição aninhada, como `(a+)+`, que travaria o agente, e testa só os 2 mil primeiros caracteres de cada linha no fallback |
| `repo_map`, `find_symbol` | `services/repomap.ts` | Extração por regex: TS/JS, Python, Go, Rust e C/C++ (`.c`, `.h`, `.cc`, `.cpp`, `.hpp`); não entram nas pastas bloqueadas; `find_symbol` exige um nome |
| `execute_command` | `tools.ts` + `shell.ts` | Timeout de até 120 s; `runInBackground` cria tarefa com timeout de até 1 h |
| `manage_background_task` | `services/background-tasks.ts` | `list`, `status`, `kill`; o `status` de um comando ainda rodando traz `partialOutput`, o que ele já imprimiu (últimos 16 mil caracteres), e `runningForSeconds`, para esperar um build silencioso não parecer loop ao `LoopGuard` |
| `run_task`, `send_subagent_message` | `services/subagent.ts` | Sem timeout fixo, cancelável; subagentes não têm `run_task`, `send_subagent_message` nem `todowrite`, herdam os servidores MCP conectados e um nível de raciocínio apropriado ao papel (`research` usa `low` quando disponível; demais papéis herdam da sessão); recebem o contexto do projeto e instruções MCP (`buildSubagentPrompt`), e `research` e `plan` ficam restritos a leitura (incluindo apenas MCPs `readOnlyHint: true`); `send_subagent_message` recusa um subagente ainda em execução |
| `ask_question` | `tools.ts` + `session.ts` | Pausa e espera a resposta na interface; sem interface, pede ao modelo que repasse a pergunta |
| `todowrite` | `todo.ts` | Checklist da sessão |
| `memory` | `services/memory.ts` | `save`, `recall`, `forget`; veja "Projetos e memória" |
| `artifact` | `services/artifact.ts` | `create`, `read`, `list`, `delete`; mudar o tipo remove o arquivo antigo |
| `enter_worktree`, `exit_worktree`, `list_worktrees` | `services/worktree.ts` | `<raiz>/.worktrees/<branch>` + `.git/info/exclude`; não muda o cwd |
| `web_fetch`, `web_search` | `services/web.ts` | Bloqueio de SSRF (inclui IPv6 que embute IPv4); `maxChars` limita o Markdown, não o HTML |
| `read_logs` | `logger.ts` | Log de 200 KB, mantendo as últimas 500 linhas |
| `show_hooks` | `core/hooks.ts` | Somente leitura |
| `read_skill` | `skills.ts` | Skills em `~/.siliconflower/skills/*.md`, `~/.siliconflower/skills/<nome>/SKILL.md` e `<projeto>/.agents/skills/<nome>/SKILL.md`; YAML frontmatter (`name`/`description`) e sobrescrita do usuário pelo projeto |
| `mcp_list_resources`, `mcp_read_resource` | `tools.ts` + `mcp.ts` | Somente leitura; listam e leem `resources` MCP (`anvil://skills/*`), imagens viram mídia |
| `mcp_describe_tool`, `mcp_activate_tool` | `tools.ts` + `mcp.ts` | Carregamento sob demanda: mostram o schema de uma ferramenta adiada e a ativam para o próximo passo (`name` ou `server`); no modo `plano` só ativam ferramentas `readOnlyHint` |

### Inteligência de código (Fase 4)

- **Diagnósticos pós-edição** (`services/diagnostics.ts`, `tools.ts`): depois de `edit_file`, `write_file` ou `apply_patch` bem-sucedidos, `diagnosticsFeedback` consulta o `lsp_diagnostics` de um MCP conectado (quando a linguagem é coberta por ele) ou o `LspManager` nativo, com timeout de 4 s (`AbortSignal`), e anexa à resposta apenas os erros novos em relação à última consulta do arquivo (chave absoluta em `seenDiagnostics`; `resetDiagnosticsState()` existe para testes). O MCP é identificado pela ferramenta `lsp_diagnostics`; as linguagens cobertas saem de nome/descrição/instruções do servidor (`languagesCoveredByMcp`), então Rust/C/C++ no `anvil-unix` não sobem `rust-analyzer`/`clangd` nativos. Falha ou timeout do MCP não vira erro da edição nem duplica o servidor nativo; a consulta nunca bloqueia além do timeout.
- **Cliente LSP nativo** (`services/lsp.ts`): `LspManager` é guardado no `WorkspaceRuntime` (reaproveitado entre sessões do mesmo workspace) e sobe o servidor de cada linguagem só na primeira consulta — `typescript-language-server --stdio` (TS/JS), `rust-analyzer`, `clangd` (C/C++), `basedpyright-langserver`/`pyright-langserver --stdio` (Python) e `gopls serve` (Go). Fala JSON-RPC 2.0 sobre stdio com `Content-Length` (initialize/initialized, `textDocument/didOpen`, `didChange`, `didSave`, `publishDiagnostics`), responde a requisições do servidor (`workspace/configuration`, `workspace/workspaceFolders`, `workspace/applyEdit`) e normaliza posições para base 1. Servidor ausente é lembrado como indisponível; `close()` encerra o grupo de processos (`killProcessTree`) e o ambiente do processo remove segredos (`withoutSecrets`).
- **`grep_content`** (`grep.ts`): com `rg` no PATH usa `rg --json` (ou `-l --null` para `filesOnly`) com `-i`/`-C`, `--max-filesize 2M`, exclusões de `IGNORED_SOURCE_DIRS` e `--no-require-git` para respeitar `.gitignore` também fora de um repositório git; sem `rg` (ou em erro) cai para o walker JS com um matcher próprio de `.gitignore` (ancestrais + `.gitignore` de cada pasta, negação, `dirOnly`, `**`), mantendo `contextLines`, `caseSensitive` e `filesOnly`. Ambos filtram caminhos bloqueados por `isPathBlocked`.
- **Edição segura e diff** (`services/smart-edit.ts`, `tools.ts`, `cli/`): `FileStateStore` guarda `mtime`/tamanho/hash SHA-256 (arquivos até 2 MB) de cada arquivo lido ou escrito; `edit_file`, `apply_patch` e `write_file` recusam arquivo cujo estado atual divergiu, pedindo nova leitura; `unifiedDiff` (LCS com poda de prefixo/sufixo, contexto 3, corte em 160 linhas) vai junto do resultado de `edit_file`/`apply_patch` sob o marcador `Diff:`. A CLI extrai esse bloco (`extractDiffFromToolResult`) e colore `+`/`-`/`@@` (`formatUnifiedDiff`) ao exibir o `tool_result`.
- **Skills** (`skills.ts`, `modes.ts`): `loadSkills(cwd)` lê `~/.siliconflower/skills/*.md` (legado), `~/.siliconflower/skills/<nome>/SKILL.md` e `<cwd ou raiz do projeto>/.agents/skills/<nome>/SKILL.md`; skills de projeto sobrescrevem as do usuário com o mesmo nome. O frontmatter YAML (`--- ... ---`, escalares e blocos `|`/`>`) fornece `name` e `description`, removidos do corpo; o índice do prompt usa `name: description` (título como fallback).

### Mídia

`read_media` lê o arquivo em Base64 (até 37 MB) e devolve o texto do resultado mais um anexo. Mensagens `tool` só levam texto, então `llm.ts` envia os anexos do passo numa mensagem `user` logo depois de todos os resultados, marcada como dado e não como pedido do usuário.

- **Formato** (`services/media.ts`): `image_url` em qualquer provedor. `input_audio` e `video_url` seguem o formato da API Xiaomi MiMo; nos demais provedores a ferramenta recusa áudio e vídeo.
- **Reenvio**: o histórico vai inteiro a cada passo, então `pruneMedia` mantém só os 4 arquivos mais recentes, até 50 MB em Base64 no total. Os mais antigos viram uma nota com o caminho, e o modelo pode ler de novo.
- **Conversas salvas**: `stripMediaData` grava só o caminho, nunca o conteúdo.
- **Recusa do provedor**: um HTTP 400, 413, 415 ou 422 num pedido com mídia faz `rejectMedia` trocar os arquivos por uma nota e repetir o pedido. Sem isso, o arquivo ficaria no histórico e todos os pedidos seguintes da conversa falhariam.

Limites de segurança e o que **não** é protegido (comandos de shell, MCP): [SECURITY.md](../SECURITY.md).
