# Fase 8 — Paridade MCP, Mídia Nativa e Extensibilidade

> **Status:** implementada na branch `feat/fase-8` (PR #39, aguardando merge).
>
> **Tema:** as fases 0–7 fecharam o núcleo (CLI, MCP, LSP, multi-provider, permissões, snapshots, distribuição). O que separa o Siliconflower dos concorrentes hoje são pontos específicos de paridade e extensibilidade: o cliente MCP ainda só anuncia `roots`, os adaptadores nativos só mandam imagens, os comandos `/` são fixos, agentes customizáveis só valem como agente principal e os hooks cobrem só ferramentas e sessão.

---

## 1. Cliente MCP completo: elicitation, sampling, completion e logging

`McpManager` (`src/mcp.ts`) declara só `capabilities.roots` (`{ roots: { listChanged: true } }`), então um servidor que pede `elicitation/create`, `sampling/createMessage`, `completion/complete` ou `logging/setLevel` fica esperando para sempre. O SDK instalado (`@modelcontextprotocol/sdk` 1.32) já tem os schemas (`ElicitRequestSchema`, `CreateMessageRequestSchema`, `CompleteRequestSchema`, `SetLevelRequestSchema`, `LoggingMessageNotificationSchema`).

- [x] **Elicitation** (`ElicitRequestSchema`): handler que pergunta ao usuário na CLI interativa (campos `string`, `boolean` e enum de `requestedSchema`; lista numerada quando houver opções) e responde `accept` / `decline` / `cancel`; sem terminal interativo (`run` em pipe, subagentes, `siliconflower mcp`), responde `decline` com motivo claro. Timeout padrão de 5 min, cancelável pelo `signal` do turno. Anunciar `elicitation: {}` nas capabilities mesmo sem terminal (o fallback é `decline`).
- [x] **Sampling** (`CreateMessageRequestSchema`): handler que completa o pedido pelo provedor configurado (o mesmo caminho de `completeViaAdapter` em `src/providers/index.ts`), com `maxTokens` limitado por `outputBudget`, `modelPreferences` respeitadas só até o catálogo (`catalog.ts`) e segredos redigidos (`knownSecrets`) no texto devolvido; nunca usa chave do servidor. Fica ligado por padrão e pode ser desligado por servidor com `"sampling": false` no `config.json`/`.mcp.json`; anunciar `sampling: {}` só quando habilitado.
- [x] **Completion** (`CompleteRequestSchema`): responder sugestões para argumentos de `prompt` (nomes e argumentos) e de `resource` (URIs) a partir dos caches de prompts/recursos do `McpManager` (até 100 valores, filtrados pelo prefixo `value`); na CLI, alimentar o autocomplete de `/mcp:<servidor>:<prompt>` (`services/completion.ts`).
- [x] **Logging** (`SetLevelRequestSchema` + `notifications/message`): aceitar o nível pedido, gravar no `logger.ts` com o nome do servidor e mostrar as últimas linhas em `/mcp <servidor>`, redigindo segredos.
- [x] `capabilities` anunciadas conforme o habilitado; testes com servidor MCP local de teste que chama cada método e confere a resposta, incluindo a recusa sem terminal e a sanitização.

## 2. Mídia nativa: PDF e áudio/vídeo nos adaptadores

Hoje `src/services/media.ts` aceita imagens, áudio e vídeo (`MediaKind = "image" | "audio" | "video"` em `src/types.ts`), mas **não** aceita `.pdf`, embora `siliconflower run -a` (`src/index.tsx`) e o `ask` do servidor MCP (`src/mcp-server.ts`) anunciem "imagens ou PDFs". Além disso, os adaptadores nativos só enviam `kind === "image"` (`src/providers/anthropic.ts`, `src/providers/gemini.ts`, `src/providers/openai-responses.ts`); áudio e vídeo continuam exclusivos do caminho Xiaomi MiMo (`openai-chat`).

- [x] **`document` no formato comum** (`src/types.ts`, `src/services/media.ts`): `MediaKind` ganha `"document"`, `.pdf` (`application/pdf`) entra no `FORMATS` e no `read_media`/anexos, fechando a diferença entre as descrições de `-a/--attach`/`ask` e o que `loadMedia` aceita; a mensagem de formato suportado lista os tipos novos.
- [x] **Anthropic**: imagem como hoje; `document` como bloco `document` com `source: { type: "base64", media_type: "application/pdf", data }`.
- [x] **Gemini**: `inlineData` para qualquer mídia suportada (imagem, áudio, vídeo, PDF) com o `mimeType` real.
- [x] **Responses**: `input_image` para imagem e `input_file` (`filename` + `file_data` em `data:` URL) para PDF; áudio e vídeo recusados com erro claro.
- [x] **Recusa coerente**: provedor que não aceita o tipo recusa antes de enviar, com erro claro para o modelo (como hoje com áudio/vídeo fora do MiMo), e `rejectMedia` continua trocando o anexo por uma nota quando o servidor recusar (400/413/415/422).
- [x] **Limites**: `MAX_MEDIA_BYTES` (37 MB) e 4 anexos por pedido continuam valendo; `pruneMedia` e `stripMediaData` tratam PDF como qualquer outra mídia (no histórico fica só o caminho).
- [x] Testes de builder por adaptador e de `loadMedia` (PDF aceito, tipo recusado por provedor, mensagem de erro); atualizar a seção "Mídia" de `docs/ARCHITECTURE.md` e o `docs/GUIA.md`.

## 3. Agentes customizados como subagentes

`loadAgents` (`src/agents.ts`) já carrega `~/.siliconflower/agents/*.md` e `<projeto>/.siliconflower/agents/*.md` (frontmatter `name`, `description`, `model`, `reasoning`, `mode`, `permissions-*`, `mcp`) e `/agent` aplica ao agente principal. `run_task` (`src/services/subagent.ts`) só aceita os papéis fixos (`research`, `plan`, `verification`, `coder`), então um agente customizado não pode ser delegado.

- [x] **`run_task` aceita `agent: "<nome>"`** (mutuamente exclusivo com `role`; sem nenhum dos dois o padrão continua `coder`): roda o subagente com o prompt, o modelo, o raciocínio, o modo, as permissões mescladas às do `config.json` e o filtro de MCP do agente customizado; `SubagentSession` guarda o nome do agente para `/tasks` e `send_subagent_message`.
- [x] **Descoberta pelo modelo**: o índice do prompt de sistema (e a descrição do `run_task`) lista os agentes customizados disponíveis (`nome: description`), como é feito com skills e memórias; agente de projeto sobrescreve o do usuário.
- [x] **Validação**: nome `^[a-z0-9][a-z0-9-]*$`; erro claro com a lista quando o agente não existe; nome igual a um papel fixo não sobrescreve o papel (ou tem precedência documentada).
- [x] Subagente customizado não ganha `run_task`, `send_subagent_message` nem `todowrite` (mesma regra dos papéis fixos), e `mode: "plano"` continua restringindo a leitura.
- [x] Testes: `run_task` com `agent` aplica prompt e modelo (provedor falso), erro para agente desconhecido/nome inválido, permissões e MCP filtrados do agente respeitados, `/tasks` mostra o agente.

## 4. Comandos `/` customizados

`SLASH_COMMANDS` é fixo em `src/cli/commands.ts`; não há atalho para um prompt frequente com argumentos (equivalente a `.claude/commands/*.md`). Skills mudam o conhecimento do modelo e agentes mudam a persona, mas o texto precisa ser redigitado.

- [x] **`loadCommands(cwd)`** num módulo novo (`src/commands.ts`), no mesmo padrão de `agents.ts`/`skills.ts`: lê `~/.siliconflower/commands/*.md` e `<projeto>/.siliconflower/commands/*.md` (projeto sobrescreve usuário), com YAML frontmatter (`description`) e o corpo como prompt; `$ARGUMENTS` recebe o texto digitado depois do comando (sem placeholder, o texto é acrescentado ao final); limite de 20 mil caracteres por arquivo e nada do arquivo é executado.
- [x] **`/nome [argumentos]`**: nome sem colisão com `SLASH_COMMANDS` (e só `[a-z0-9-]`), entra no autocomplete (`rankCommands`/`getCompletion`), no `/help` (seção "Comandos do usuário") e vira uma mensagem de usuário expandida (o nome e os argumentos ficam visíveis no histórico).
- [x] **`/commands`** lista os comandos customizados carregados com origem (`usuário`/`projeto`) e descrição; sem nenhum, diz isso em uma linha.
- [x] Colisão com comando fixo e nome inválido são ignorados com aviso no log; `/help` e o autocomplete incluem os comandos carregados.
- [x] Testes: carregamento usuário/projeto/sobrescrita, expansão de `$ARGUMENTS` (com e sem argumentos), colisão ignorada, autocomplete e `/commands`.

## 5. Hooks de ciclo de vida adicionais

Hooks hoje (`src/core/hooks.ts`, `src/types.ts`): `preTool`, `postTool`, `onEdit`, `onCommand`, `onSessionStart`, `onSessionEnd`. A CLI não dá ao usuário gancho em pontos comuns do turno.

- [x] **`onPromptSubmit`**: roda antes de enviar a mensagem do usuário na CLI e em `run` (não em subagentes), com `SILICONFLOWER_PROMPT` (até 16 mil caracteres); pode bloquear o envio como `preTool` (código ≠ 0 ou `block: <motivo>`), mostrando o motivo ao usuário e sem gastar um turno.
- [x] **`onCompact`**: depois de uma compactação (semântica ou `compressHistory`, inclusive `/compact`), com `SILICONFLOWER_DROPPED_MESSAGES` e `SILICONFLOWER_COMPACT_MODE` (`semantic` ou `deterministic`); não bloqueia.
- [x] **`onTurnEnd`**: fim de turno, com `SILICONFLOWER_TURN_STATUS` (`completed`, `error`, `cancelled` ou `limit`); não bloqueia e não roda em subagentes.
- [x] `HOOK_EVENTS`, `hooksOverview`, `show_hooks`, `/hooks`, `SECURITY.md` e `docs/ARCHITECTURE.md` cobrem os novos eventos (quais bloqueiam e quais variáveis recebem).
- [x] Testes: disparo de cada evento com as variáveis, bloqueio só em `onPromptSubmit`, falha de hook não quebra o turno.

## 6. `/cost` em dinheiro com preços configuráveis

`askAfterTokens`/`turnCost` medem custo em unidades ponderadas, mas o usuário não vê o custo em moeda. `src/providers/catalog.ts` tem janela e limite de saída, não tabela de preços (citado como fora de escopo na Fase 7).

- [x] **`prices` opcional no `config.json`**: `{ "<modelo ou prefixo>": { "input": 0.27, "output": 1.1, "cacheHit": 0.07, "currency": "USD" } }` em preço por 1 milhão de tokens; o casamento usa o mesmo prefixo do catálogo (`modelSpec`), e o modelo desconhecido cai no preço mais específico que casar.
- [x] **`/cost` na CLI**: mostra o custo do turno e da sessão (entrada, cache, saída e total, em moeda) junto dos tokens brutos/cacheados; sem preço para o modelo, mostra os tokens e diz como configurar.
- [x] **`run --json`** ganha o custo em moeda quando houver preço (`turnCostMoney`/`sessionCost`), mantendo `turnTokens`/`turnCost`/`cachedTokens` como estão.
- [x] Nada de rede para buscar preços: o usuário é a fonte.
- [x] Testes: `/cost` com e sem preços, soma da sessão, casamento por prefixo e `run --json`.

---

## Critério de pronto da Fase 8

- `bun run typecheck`, `bun test` e `bun run build` 100% verdes; testes novos sem rede externa (servidor MCP local de teste para sampling/elicitation/completion/logging).
- Cliente MCP anuncia e responde `elicitation`, `sampling`, `completion` e `logging`, com recusa clara onde não há terminal interativo e `"sampling": false` documentado.
- PDF aceito em `read_media`, `-a/--attach` e `ask` do servidor MCP, com suporte nos adaptadores onde a API aceita (Anthropic, Gemini, Responses) e recusa clara nos demais.
- `run_task` aceita `agent`; agentes customizados listados no prompt; comandos `/` customizados com `/commands` e autocomplete; hooks `onPromptSubmit`/`onCompact`/`onTurnEnd`; `/cost` com `prices`.
- README, `docs/GUIA.md`, `docs/ARCHITECTURE.md` e `SECURITY.md` atualizados; linhas em `CHANGELOG.md` (`[Unreleased]`, uma por item); tabela **Estado atual** de `docs/roadmap/README.md` atualizada no PR que mudar o estado.

## Fora de escopo (ideias para depois)

- Sandbox de comandos: o agente continua rodando comandos com os seus privilégios, como o [SECURITY.md](../../SECURITY.md) documenta.
- Binários para macOS/ARM e publicação em gerenciadores de pacote (AUR, apt, Snap).
- `siliconflower mcp` como serviço systemd.
- Temas/cores configuráveis na CLI e internacionalização (os textos seguem em pt-BR).
- `sampling` de um MCP com provedor diferente do configurado (fica só o modelo do config/`modelProfiles`).
