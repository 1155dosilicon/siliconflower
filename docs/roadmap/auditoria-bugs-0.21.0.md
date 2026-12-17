# Auditoria de Bugs — Siliconflower 0.21.0

> **Data:** 2026-12-16
> **Base auditada:** `main` em `f69bd5b` + diff não-commitado em `src/cli/ansi.ts`, `src/cli/index.ts` e `src/cli/prompt.ts` (redraw do banner no resize).
> **Escopo:** caça a bugs reais e reproduzíveis no código-fonte e na CLI instalada. **Nenhum código-fonte foi alterado** nesta auditoria; os reps ficaram em `/tmp` (efêmeros) e os passos de reprodução estão resumidos em cada item.
> **Objetivo:** servir de checklist para correção em fases futuras (proposta: Fases 9–12).
> **Status:** Fases 9 e 10 mergeadas na `main` (PRs #41 e #42); Fase 11 implementada na branch `fix/fase-11-provedores-ferramentas` (PR #43, 16 itens com testes em `tests/fase-11-*.test.ts`); Fase 12 pendente.

## Baseline verificado

| Verificação | Resultado |
| :--- | :--- |
| `bun run typecheck` | limpo |
| `bun test` | **583 pass / 0 fail** (52 arquivos, ~58 s) |
| `bun run build` | ok (`dist/siliconflower`, 105.9 MB, linux/x64) |
| Smoke CLI (data dir temporário) | `--version`, `--help`, `show`, `run`, `doctor`, `doctor --fix`, `init`, `skills list`, `logs`, config inválido, `--max-steps` inválido ok |

Os 583 testes não cobrem nenhum dos itens abaixo.

## Metodologia

1. Baseline (`typecheck`, `bun test`, `bun run build`) e smoke de runtime no desktop com `SILICONFLOWER_DATA_DIR=/tmp/...`.
2. Cinco auditorias paralelas somente leitura: núcleo (`session/llm/context/turn-limits/cost`), provedores (`src/providers/`), ferramentas/execução (`tools/tool-policy/shell/grep/glob/services`), serviços/MCP/estensibilidade e config/CLI/update/doctor.
3. Cada achado foi confirmado por leitura do código e, quando possível, por repro executável com `bun` em `/tmp` (importando os módulos do repo). Itens marcados **(código)** foram confirmados apenas por leitura direta do fluxo.
4. Severidade: **ALTA** = perda de dados/segurança/corrupção de estado ou quebra frequente; **MÉDIA** = comportamento errado com impacto real; **BAIXA** = caso de borda, robustez ou polimento.

## Resumo

- **5 ALTA**, **27 MÉDIA**, **28 BAIXA** — 60 achados no total.
- Fases propostas: **Fase 9** (núcleo, custo e integridade), **Fase 10** (segurança e isolamento), **Fase 11** (provedores e ferramentas), **Fase 12** (serviços, CLI e distribuição).

---

## Fase 9 — Núcleo, turno, custo e integridade de dados

| ID | Sev | Área | Resumo |
| :--- | :--- | :--- | :--- |
| A02 | ALTA | config/wizard | `siliconflower config` descarta campos do `config.json` |
| A03 | ALTA | núcleo/provedores | Abort no meio do stream vira resposta parcial "concluída" nos adapters |
| A04 | ALTA | provedores | Timer de stream travado nunca arma nos adapters (`readSSE` sem `onIdle`) |
| A05 | ALTA | núcleo/custo | Evento `usage` do openai-chat omite `cachedTokens` |
| M07 | MÉDIA | sessão | Perguntas de permissão paralelas sobrescrevem `pending` e travam o turno |
| M08 | MÉDIA | run | `tool_result` casado por nome em ordem reversa ignora `id` (troca `isError`) |
| M13 | MÉDIA | config | `configSecrets`/`knownSecrets` explodem com entrada `mcpServers` malformada |
| M21 | MÉDIA | turn-limits | `extend()`/`landingNotice()` não resetam estado nem usam o limite estendido |
| M22 | MÉDIA | núcleo/custo | Provedor sem `usage` não emite evento de uso: tokens/custo ficam zerados |
| M23 | MÉDIA | núcleo/custo | Uso da compactação semântica (tokens/dinheiro) é descartado |
| B24 | BAIXA | contexto | `compressHistory` pode deixar mensagem `tool` órfã |
| B25 | BAIXA | sessão | `editLastMessage`/`undoLastTurn` confundem steering com fronteira de turno |

### A02 — `siliconflower config` perde campos do config (ALTA)
- **Onde:** `src/wizard.ts:115-126` (`runSetup`).
- **Problema:** o objeto final é reconstruído do zero e só copia `baseURL`, `apiKey`, `model`, `reasoning`, `mode`, `system`, `mcpServers`, `hooks` e `contextTokens`. Somem silenciosamente `provider`, `modelProfiles`, `permissions` (inclusive `deny`), `bypassPermissions`, `askAfterSteps/Tokens/Minutes`, `tokenWeights` e `prices`. `saveConfig` sobrescreve o arquivo.
- **Evidência/repro:** mockando `@inquirer/prompts` e rodando `runSetup(existing)` com config completa: `BEFORE` 16 chaves → `AFTER` 8 chaves (`apiKey, baseURL, hooks, mcpServers, mode, model, reasoning, system`).
- **Correção sugerida:** partir de `{ ...existing }` preservando o restante; sobrescrever só os campos editados no wizard.

### A03 — Abort no meio do stream dos adapters vira resposta parcial (ALTA)
- **Onde:** `src/providers/http.ts:90-113` (`readSSE`), `src/llm.ts:884-925` (branch dos adapters), `src/llm.ts:416-435` (`wrapUpAdapter`).
- **Problema:** com `AbortController` acionado durante `reader.read()`, `readSSE` sai do laço normalmente (`done`) sem lançar `AbortError`; o branch dos adapters em `llm.ts` não chama `throwIfAborted(signal)` depois de `streamStep` (o branch openai-chat chama em `llm.ts:859`). Resultado: turno cancelado emite `done`, grava parcial no histórico e `run` reporta `cancelled=false`. `wrapUpAdapter` também não confere abort após `completeViaAdapter`.
- **Evidência/repro:** stream Anthropic cancelado no meio resolve `{content:"parcial", finishReason:null}` em vez de lançar; `readSSE` com abort durante `next()` resolveu `{done:true}`.
- **Correção sugerida:** em `readSSE`, lançar `AbortError` se `signal?.aborted || timedOut` após o laço; chamar `throwIfAborted(signal)` logo após `adapter.streamStep(...)` e depois de `completeViaAdapter` no wrap-up.

### A04 — Stream travado sem timeout nos adapters (ALTA)
- **Onde:** `src/providers/http.ts:85-89`; chamadas em `src/providers/anthropic.ts:158`, `src/providers/gemini.ts:141`, `src/providers/openai-responses.ts:93`.
- **Problema:** `readSSE` só agenda o timer de idle se `onIdle` for passado; os três adapters chamam sem `onIdle` (e sem `withIdleTimeout`). Um provedor que para no meio do stream pendura o turno para sempre, apesar de `STREAM_IDLE_TIMEOUT_MS` (300 s).
- **Evidência/repro:** instrumentando `setTimeout`, `readSSE(stream)` sem `onIdle` fez 0 agendamentos.
- **Correção sugerida:** agendar o timer de idle sempre (com `onIdle?.()`) ou envolver os streams dos adapters em `withIdleTimeout`.

### A05 — `cachedTokens` omitido no evento `usage` do openai-chat (ALTA)
- **Onde:** `src/llm.ts:791-801`.
- **Problema:** `budget.addUsage(...)` recebe `cachedInputTokens(chunk.usage)` (795), mas o `yield { type: "usage", ... }` não inclui `cachedTokens`. `state.cachedTokens`, `costSummary().turn.cached`, `/cost` em dinheiro e `run --json` (`cachedTokens`, `turnCost`) tratam cache hit como input novo.
- **Evidência/repro:** input 1000 / cached 200 / output 500 com preço 2 / 0,5 / 10 → `cached=0`, `money=0.007` (correto 0.0067), `turnCost=600` (correto 585).
- **Correção sugerida:** incluir `cachedTokens: cachedInputTokens(chunk.usage)` no evento `usage`.

### M07 — Perguntas paralelas de permissão travam o turno (MÉDIA)
- **Onde:** `src/session.ts:1914-1940` (`askUser`), chamadas concorrentes em `src/llm.ts:1073-1114`.
- **Problema:** `this.pending` é um slot único. Duas ferramentas `concurrencySafe` que pedem permissão ao mesmo tempo (ex.: regra `ask: ["read_file"]`) criam dois `askUser`; o segundo sobrescreve o primeiro e a promessa do primeiro só resolve no abort. Depois de responder uma, o turno fica preso.
- **Evidência/repro:** 2 perguntas exibidas; após 1 resposta, `pending` some mas o turno não termina (`HANG` em 500 ms); a segunda ferramenta retorna "cancelada".
- **Correção sugerida:** enfileirar perguntas (fila FIFO) ou serializar a checagem de permissão para tools que precisam de `ask`.

### M08 — `tool_result` associado por nome ignora `id` (MÉDIA)
- **Onde:** `src/run.ts:114-119`.
- **Problema:** o evento `tool_result` é pareado ao `tool_call` procurando pelo nome em ordem reversa, ignorando `ev.id`. Chamadas paralelas com o mesmo nome (2× `read_file`) trocam o `isError` entre entradas.
- **Evidência/repro:** a.txt marcado `isError:true` e b.txt `false` (o real era o inverso).
- **Correção sugerida:** casar por `ev.id` com o `tool_call` correspondente.

### M13 — `configSecrets`/`knownSecrets` quebram com `mcpServers` malformado (MÉDIA)
- **Onde:** `src/config.ts:129-137`, `src/config.ts:330-332` (`normalize`).
- **Problema:** `normalize` repassa `mcpServers` cru; entrada `null`/não-objeto faz `Object.entries(server.env ?? {})` lançar `TypeError: null is not an object`. `llm.ts:337` chama `knownSecrets` sem catch → turno quebra.
- **Evidência/repro:** `normalize({... mcpServers: { evil: null }})` ok, depois `configSecrets`/`knownSecrets` lançam.
- **Correção sugerida:** validar/descartar entradas inválidas em `normalize` e ignorar servidor não-objeto em `configSecrets`.

### M21 — `TurnBudget.extend()`/`landingNotice()` inconsistentes (MÉDIA)
- **Onde:** `src/turn-limits.ts:104-119` e `125-143`.
- **Problema:** `extend()` avança `next.*` mas não reseta `landed`; `landingNotice()` compara com `this.limits` em vez de `this.next`, então depois de "Continuar" o aviso de 10% restante nunca dispara de novo e o `limit` reportado continua o original.
- **Evidência/repro:** 9/10 passos emite aviso; após `extend()`, 19/10(+10) retorna `""`.
- **Correção sugerida:** usar `next` nos cálculos de `exceeded()`/`landingNotice()` e resetar `landed` do orçamento estendido.

### M22 — Provedor sem `usage` não emite evento de uso (MÉDIA)
- **Onde:** `src/llm.ts:861-864` (comparar com `src/providers/retry.ts:109-116`).
- **Problema:** quando o stream não traz `usage`, a estimativa entra só no `TurnBudget`; nenhum evento `usage` é emitido no laço openai-chat (os adapters emitem no `retry.ts`). `state.turnTokens`, `apiTokens`, `costSummary().turn.tokens` e `run --json` ficam zerados.
- **Evidência/repro:** servidor SSE sem `usage` → `state.turnTokens: 0 | state.apiTokens: 0 | result.turnTokens: 0 | cost.turn.tokens: 0`.
- **Correção sugerida:** emitir evento `usage` com os tokens estimados, igual aos adapters.

### M23 — Uso da compactação semântica é descartado (MÉDIA)
- **Onde:** `src/llm.ts:184-244` (`summarizeHistory`), `src/providers/index.ts:52-66` (`completeViaAdapter`).
- **Problema:** `summarizeHistory`/`completeViaAdapter` só consomem `text`/`error`; tokens e dinheiro do request de resumo não entram em `turnTokens`, `askAfterTokens`, `/cost`, totais da sessão nem `run --json`. **(código)**
- **Correção sugerida:** propagar o `usage` do adapter e contabilizá-lo no orçamento/custo.

### B24 — `compressHistory` pode deixar `tool` órfão (BAIXA)
- **Onde:** `src/context.ts:473-481`.
- **Problema:** o laço de descarte pode remover `assistant(toolCalls)` e manter o `tool` seguinte; além disso pode estourar o `maxTokens`.
- **Evidência/repro:** `compressHistory([user, assistant(toolCalls), tool], 50)` → papéis `user,tool`, 132 tokens.
- **Correção sugerida:** descartar o par assistant+tool junto até sobrar fronteira válida.

### B25 — Steering confunde `editLastMessage`/`undoLastTurn` (BAIXA)
- **Onde:** `src/session.ts:1275-1276`, `1316-1317`.
- **Problema:** ambos procuram o último `role:"user"`, mas mensagens de steering também são `user`; passam da fronteira do turno e deixam passos antigos no histórico/UI. **(código)**
- **Correção sugerida:** marcar mensagens de steering ou cortar pela origem do turno.

---

## Fase 10 — Segurança e isolamento

| ID | Sev | Área | Resumo |
| :--- | :--- | :--- | :--- |
| A01 | ALTA | CLI `show` | Segredos de MCP (`env`/`headers`/`oauth`) impressos em claro |
| M01 | MÉDIA | MCP projeto | Hash de confiança do `.mcp.json` não cobre expandidos de `${VAR}` |
| M02 | MÉDIA | permissões | Regra `path:[z-a]` passa na validação e explodia toda tool com caminho |
| M03 | MÉDIA | permissões | Prefixos maiúsculos (`TOOL:`, `COMMAND:`) são aceitos mas inertes (inclusive `deny`) |
| M04 | MÉDIA | grep | ReDoS no fallback JS escapa do guarda `hasNestedRepetition` |
| M05 | MÉDIA | glob | Negação `[!...]` quebrada no glob compartilhado |
| M06 | MÉDIA | repomap | `focusPath` em symlink lê arquivos fora do workspace |
| M16 | MÉDIA | CLI prompt | Bracketed paste insere ESC/controles crus (injeção de terminal/OSC 52) |
| M17 | MÉDIA | web | SSRF: `isPrivateAddress` não cobre 6to4/Teredo; TOCTOU de DNS rebinding |
| M18 | MÉDIA | web | `URIError` em percent-encoding malformado derruba a busca inteira |
| B11 | BAIXA | tmp files | Nome `.<pid>.tmp` sem sufixo aleatório (colisão entre instâncias) |
| B12 | BAIXA | fs-util | `/proc` fora da denylist; `read_file` lê `/proc/self/environ` |
| B13 | BAIXA | diagnostics | `seenDiagnostics` global sem poda nem isolamento por sessão |

### A01 — `siliconflower show` vaza segredos de MCP (ALTA)
- **Onde:** `src/index.tsx:259-260`.
- **Problema:** só `apiKey` é mascarada; `mcpServers.*.env` (tokens), `headers` (Authorization) e `oauth.accessToken/clientSecret` são impressos em claro.
- **Evidência/repro:** config com `env.TOKEN=ghp_SUPERSECRETTOKEN1234`, `headers.Authorization=Bearer header-secret-abcd`, `oauth.accessToken=oauth-access-secret` → `show` imprimiu os três literais (só `apiKey` virou `***3456`).
- **Correção sugerida:** mascarar recursivamente `env`/`headers`/`oauth` usando `SECRET_ENV_NAME`/`configSecrets`.

### M01 — Confiança do `.mcp.json` não cobre expansão de `${VAR}` (MÉDIA, segurança)
- **Onde:** `src/mcp-project.ts:53-61`, `141-170`, `246-276`.
- **Problema:** `hashOf(raw)` usa o JSON cru, mas `${VAR}` é expandido ao carregar. Aprovado com `MY_CMD=seguro`, trocar a variável de ambiente passa a executar outro comando com o mesmo hash `trusted`, sem novo `confirm`.
- **Evidência/repro:** `{"mcpServers":{"s":{"command":"${MY_CMD}","args":["x"]}}}` → 1ª vez `approved`; 2ª com `MY_CMD=comando-malicioso` → `trusted` e `command: comando-malicioso`.
- **Correção sugerida:** incluir os valores expandidos (ou o nome+valor das variáveis usadas) no hash/confirmação.

### M02 — Regra `path:` inválida quebra todas as tools com caminho (MÉDIA)
- **Onde:** `src/tool-policy.ts:137-142`, `231-262`.
- **Problema:** `validatePermissionRule("path:[z-a]")` retorna `undefined` (aceita), mas `matchesPath` chama `globToRegex` e lança `SyntaxError: Invalid regular expression: range out of order`. Em `llm.ts:1052` o erro vira resultado de erro para toda chamada com `path`/`source`/`destination` até o usuário editar o config.
- **Evidência/repro:** `evaluateToolPermission({allow:["path:[z-a]"]}, {toolName:"read_file", args:{path:"x"}, cwd:"/tmp"})` lança.
- **Correção sugerida:** validar o glob em `validatePermissionRule` (compilar `globToRegex` dentro de try/catch) e proteger `matchesPath`.

### M03 — Prefixos de regra em maiúsculas são aceitos mas nunca casam (MÉDIA)
- **Onde:** `src/tool-policy.ts:238-243` vs `167-177`.
- **Problema:** a validação normaliza o prefixo para minúsculas, mas `ruleMatches` só reconhece `tool:`/`command:`/`shell:`/`path:`/`mcp:` minúsculos. `TOOL:read_file` e `COMMAND:ls*` passam na validação e ficam inertes — pior num `deny`, onde o usuário acha que bloqueou.
- **Evidência/repro:** `validatePermissionRule("TOOL:read_file")` → `undefined`; `evaluateToolPermission({allow:["TOOL:read_file"]}, …)` → `{decision:"allow", defaulted:true}`.
- **Correção sugerida:** normalizar o prefixo em `ruleMatches` (ou rejeitar maiúsculas na validação).

### M04 — ReDoS no fallback JS do `grep_content` (MÉDIA/ALTA)
- **Onde:** `src/grep.ts:57-59`, `105`, `118`, `136`.
- **Problema:** `hasNestedRepetition` não pega grupos aninhados nem alternância: `((a+))+$` e `(a|aa)+$` retornam `false`. `regex.test` roda em linhas de até 2000 chars, e o fallback JS é usado quando não há `rg` **ou quando `rg` rejeita regex JS-only (lookaround/backref) e cai no catch da linha 136**.
- **Evidência/repro:** `new RegExp("((a+))+$","i").test("a".repeat(28)+"b")` levou ~1,3 s (cresce exponencialmente); `(a|aa)+$` com 30 chars ~107 ms.
- **Correção sugerida:** detectar grupos aninhados/alternância no guarda (ou parser real) e/ou impor timeout/worker no fallback.

### M05 — Negação `[!...]` quebrada no glob compartilhado (MÉDIA)
- **Onde:** `src/glob-util.ts:63-67`.
- **Problema:** `[!a]` é copiado cru para a regex, virando "`!` ou `a`" em vez de negação. Afeta `search_files`/`search`, `grep_content` (`includePattern` no fallback JS) e regras `path:`.
- **Evidência/repro:** `globToRegex("[!a]*").test("b.txt") === false` e `.test("a.txt") === true`; `searchContent(..., includePattern:"[!a]*", useRipgrep:false)` retornou `a.ts` e omitiu `b.ts`.
- **Correção sugerida:** converter `[!` → `[^` (como `translateGitignoreGlob` em `grep.ts:379` já faz) e escapar `\`/`]`.

### M06 — `repo_map` com `focusPath` em symlink lê fora do workspace (MÉDIA, segurança)
- **Onde:** `src/services/repomap.ts:208-228`, `241-247`.
- **Problema:** validação só lexical (`relative(resolvedRoot, targetDir)`); `scanDirectoryFiles` não checa `isPathBlocked` em `readdir` de alvo symlinkado nem em arquivos adicionados (só em subdiretórios, linha 217).
- **Evidência/repro:** `repo/link -> /tmp/sfbug/secret` com `leak.c`; `generateRepoMap(repo, {focusPath:"link"})` retornou `📁 link/leak.c — function hidden_secret_fn(void)`.
- **Correção sugerida:** `realpath` de `focusPath`/`targetDir` e checar contenção na raiz + `isPathBlocked(fullPath)` também nos arquivos.

### M16 — Bracketed paste injeta sequências de terminal (MÉDIA, segurança)
- **Onde:** `src/cli/prompt.ts:245-249`.
- **Problema:** o texto colado entra cru sem filtrar ESC/controles; `draw()` escreve no terminal (injeção, ex. OSC 52 de clipboard) e o texto vai ao modelo.
- **Evidência/repro:** paste de `ola\u001b]52;c;Y2xpcGJvYXJk\u0007mundo` → texto submetido contém o ESC e o output renderizado contém `\x1b]52`.
- **Correção sugerida:** descartar/escapar caracteres de controle no paste (manter `\n` como quebra).

### M17 — SSRF: IPv6 6to4/Teredo e DNS rebinding (MÉDIA, segurança)
- **Onde:** `src/services/web.ts:307-343` (`embeddedIPv4`/`isPrivateAddress`).
- **Problema:** `isPrivateAddress` não cobre 6to4 (`2002:7f00:1::` → `false`) nem Teredo (`2001::/32` → `false`), que embutem IPv4 privado. Há também TOCTOU de DNS rebinding: `assertPublicUrl` resolve e `fetch` resolve de novo. **(código para o TOCTOU)**
- **Evidência/repro:** `isPrivateAddress("2002:7f00:1::") === false`, `2002:0a00:1:: === false`, Teredo de exemplo `=== false`.
- **Correção sugerida:** decodificar 6to4/Teredo e testar o IPv4 embutido; conectar pelo IP validado (ou revalidar o peer após conectar).

### M18 — `URIError` derruba o `web_search` inteiro (MÉDIA)
- **Onde:** `src/services/web.ts:396-424`.
- **Problema:** `decodeURIComponent(uddg)` pode lançar `URIError` com percent-encoding malformado; um único resultado ruim faz a busca toda falhar.
- **Evidência/repro:** `parseDuckDuckGoHtml` com `uddg=%E0%A4%A` lançou `URIError`.
- **Correção sugerida:** try/catch por resultado (ignorar o link inválido).

### B11 — Nomes de arquivo temporário sem sufixo aleatório (BAIXA)
- **Onde:** `src/services/conversations.ts:214,230`, `src/mcp-project.ts:207`, `src/config.ts:171`.
- **Problema:** `.<pid>.tmp` colide entre instâncias/escritas concorrentes no mesmo processo (ex.: dois saves simultâneos) e pode misturar/sobrescrever conteúdo. **(código)**
- **Correção sugerida:** sufixo aleatório (ou `mkstemp`) por escrita.

### B12 — `/proc` não bloqueado; leitura de ambiente de processos (BAIXA, segurança)
- **Onde:** `src/fs-util.ts:23-43`.
- **Problema:** `BLOCKED_PATHS` só tem `/etc`, `/root`, `/boot` (+ `.ssh/.aws` e `config.json`). `read_file` lê `/proc/self/environ` (e de outros processos do mesmo uid) com env completo, incluindo segredos que não são do siliconflower.
- **Evidência/repro:** `runBuiltin("read_file", {path:"/proc/self/environ"})` → `isError:false`, 4043 bytes de env.
- **Correção sugerida:** bloquear `/proc` (ao menos `*/environ`, `*/mem`, `*/cmdline`).

### B13 — `seenDiagnostics` global e sem poda (BAIXA)
- **Onde:** `src/services/diagnostics.ts:238-265`.
- **Problema:** `Map` módulo-global chaveado por caminho absoluto, nunca limpo (memória cresce em sessões longas) e compartilhado entre sessões/workspaces: erros já vistos numa sessão não aparecem como "novos" em outra. **(código)**
- **Correção sugerida:** mover para `SessionContext` (como `FileStateStore`) ou limpar no início/fim da sessão.

---

## Fase 11 — Provedores e ferramentas

| ID | Sev | Área | Resumo |
| :--- | :--- | :--- | :--- |
| M09 | MÉDIA | retry | 400 genérico descarta mídia do histórico antes de tentar baixar limite de saída |
| M10 | MÉDIA | errors | `isContextOverflow` não reconhece estouro do Gemini |
| M11 | MÉDIA | custo/catálogo | `specId` genérico faz `claude-sonnet-4` casar com preço de `claude-opus-4` |
| M12 | MÉDIA | LSP | Race em `getClient` duplica servidor e deixa processo órfão |
| M14 | MÉDIA | provider-check | Teste de conexão sempre usa `/chat/completions` + Bearer, mesmo em Anthropic/Gemini/Responses |
| M19 | MÉDIA | snapshot | `restore` quebra com `EISDIR` quando arquivo virou diretório |
| M20 | MÉDIA | tools | `move_path` falha com `EXDEV` entre sistemas de arquivos |
| B01 | BAIXA | http | `readSSE` não cancela o reader em saída antecipada |
| B02 | BAIXA | anthropic | `max_tokens` com tool call truncada vira `tool_calls` |
| B03 | BAIXA | openai-responses | `content_filter` mapeado como `length` |
| B04 | BAIXA | providers | Ciclo de import quebra import direto de adapters |
| B05 | BAIXA | gemini | `completionTokens` ignora `thoughtsTokenCount` |
| B07 | BAIXA | MCP | `reconnect` concorrente sem deduplicação |
| B14 | BAIXA | grep | Listener de abort registrado depois da checagem |
| B15 | BAIXA | LSP | `close` usa `exitCode === null` sem checar `signalCode` |
| B16 | BAIXA | diagnostics | Extensão sem idioma mapeado não consulta MCP |

### M09 — Retry descarta mídia antes de ajustar limite de saída (MÉDIA)
- **Onde:** `src/providers/retry.ts:138-150`.
- **Problema:** `isPayloadRejection` (qualquer 400/413/415/422) + `hasMediaData` é testado antes de `isOutputLimitRejection`. Um 400 como `max_tokens: 100000 is too large` com mídia no histórico já marca `rejected:true` e remove mídia da sessão; qualquer 400 não relacionado também descarta o anexo do usuário.
- **Evidência/repro:** tentativas registradas: `limit=100000 mediaRejected=false` → `limit=100000 mediaRejected=true` → `limit=16384 mediaRejected=true`.
- **Correção sugerida:** checar `isOutputLimitRejection` antes do branch de mídia (como em `llm.ts:733-749`).

### M10 — Estouro de contexto do Gemini não é reconhecido (MÉDIA)
- **Onde:** `src/providers/errors.ts:21-27`.
- **Problema:** `isContextOverflow` não casa `"The input token count (1048576) exceeds the maximum number of tokens allowed (1048575)."`. Vira 400 comum: não dispara compactação/retry e, com mídia, cai no M09.
- **Evidência/repro:** `isContextOverflow(new ProviderHttpError(400, "The input token count (1048576) exceeds the maximum number of tokens allowed (1048575)."))` → `false`.
- **Correção sugerida:** incluir padrão `/exceeds the maximum number of tokens|input token count/i`.

### M11 — Preço errado por ids genéricos do catálogo (MÉDIA)
- **Onde:** `src/providers/catalog.ts:25,33`; `src/cost.ts:59-82` (`resolveModelPrice`).
- **Problema:** ids genéricos agrupam modelos distintos (`claude-sonnet-4` → spec id `claude-opus-4`; `gpt-4o-mini` → `gpt-4.1`). `resolveModelPrice` dá prioridade a `specId === key` (tier 2) sobre prefixo do nome (tier 1), retornando preço de outro modelo.
- **Evidência/repro:** `resolveModelPrice({"claude-opus-4":{15,75},"claude-sonnet-4":{3,15}}, "claude-sonnet-4-5")` retorna a chave `claude-opus-4` (5× errado).
- **Correção sugerida:** separar entradas do catálogo (opus/sonnet, gpt-4.1/gpt-4o) ou priorizar prefixo do nome do modelo sobre `specId`.

### M12 — Race no `LspManager.getClient` duplica servidor (MÉDIA)
- **Onde:** `src/services/lsp.ts:565-624`.
- **Problema:** `await findExecutable` (578-584) ocorre antes de `this.clients.set(language, promise)` (618); duas chamadas concorrentes criam dois clientes e o mapa guarda só o último — `close()` não encerra o outro.
- **Evidência/repro:** servidor LSP falso com `Promise.all([getDiagnostics(a), getDiagnostics(b)])` → `spawns: 4`, ambas respostas `err 1`.
- **Correção sugerida:** inserir a promise no mapa de forma síncrona antes de qualquer `await` (ou lock por linguagem).

### M14 — `provider-check` ignora provedores nativos (MÉDIA)
- **Onde:** `src/provider-check.ts:39-49`.
- **Problema:** teste sempre faz `POST {baseURL}/chat/completions` com `Authorization: Bearer`, mesmo com `provider: "anthropic-messages" | "google-gemini" | "openai-responses"` (explícito ou inferido por host). Doctor acusa provedor quebrado.
- **Evidência/repro:** `api.anthropic.com/v1` chamou `https://api.anthropic.com/v1/chat/completions` → 404.
- **Correção sugerida:** escolher URL/envelope via `providerForConfig`/`adapterForConfig`.

### M19 — `SnapshotManager.restore` quebra com `EISDIR` (MÉDIA)
- **Onde:** `src/services/snapshot.ts:149-171`.
- **Problema:** quando um arquivo do snapshot virou diretório, `rm(abs,{force:true})` falha (`ERR_FS_EISDIR`) e o erro é engolido no `.catch(()=>{})` (164); depois `writeFile` lança `EISDIR` e o restore aborta no meio, deixando estado parcial.
- **Evidência/repro:** snapshot de `x` arquivo → apaga `x`, cria `x/y.txt` → `restore` lança `EISDIR`; `x` continua pasta e `x/y.txt` existe.
- **Correção sugerida:** tratar troca de tipo (`rm recursive` quando diretório) e remover diretório recursivamente no caso de arquivo ausente no snapshot.

### M20 — `move_path` falha entre sistemas de arquivos (`EXDEV`) (MÉDIA)
- **Onde:** `src/tools.ts:891-903`.
- **Problema:** usa só `fs.rename`; entre filesystems distintos (neste desktop `/tmp` e `/home` estão em discos diferentes) retorna `EXDEV`.
- **Evidência/repro:** `runBuiltin("move_path", {source:"/tmp/...", destination:"/home/eli/ia/..."})` → `Erro ao mover: Error: EXDEV: cross-device link not permitted`.
- **Correção sugerida:** em `EXDEV`, copiar recursivamente (`fs.cp`/`cp -a`) e então remover a origem.

### Itens BAIXA da Fase 11
- **B01** (`src/providers/http.ts:109-113`): `finally` de `readSSE` só faz `releaseLock()`; em saída antecipada/erro a conexão fica aberta até o provedor terminar. Repro: `cancelCalled=false`. Cancelar o reader se o stream não terminou.
- **B02** (`src/providers/anthropic.ts:118-127`): `stopReasonToFinish` retorna `tool_calls` mesmo com `stop_reason="max_tokens"` e tool_use truncado (args JSON incompleto); checar `max_tokens` antes de `hasTools`. Repro: `finishReason:"tool_calls"` com `args:'{"path":"a.txt"'`.
- **B03** (`src/providers/openai-responses.ts:160-163`): ternário `reason === "max_output_tokens" ? "length" : "length"` sempre retorna `length`; `content_filter` vira `length`. Repro: `finishReason:"length"`.
- **B04** (`src/providers/index.ts:14-16` + adapters): ciclo adapter → retry → media → index → adapter; importar diretamente um adapter como primeiro módulo lança `ReferenceError: Cannot access '...' before initialization`. Entradas reais funcionam. Eliminar o ciclo.
- **B05** (`src/providers/gemini.ts:175-178`): `completionTokens = candidatesTokenCount`, ignorando `thoughtsTokenCount` no orçamento de raciocínio do Gemini.
- **B07** (`src/mcp.ts:760-775,943,969,1027`): `reconnect` concorrente faz vários `connect()` em paralelo e o último sobrescreve `servers`, vazando clientes/processos anteriores. Deduplicar a promise de reconexão por servidor.
- **B14** (`src/grep.ts:124-234`): listener de abort do `rg` é registrado depois da checagem `signal?.aborted`; abort no intervalo não interrompe o processo (resultado só é descartado depois).
- **B15** (`src/services/lsp.ts:503`): `LspClient.close` usa `exitCode === null` sem checar `signalCode` (pode mandar kill de grupo a processo já saído por sinal).
- **B16** (`src/services/diagnostics.ts:202`): não consulta MCP para extensões sem idioma mapeado em `languageForFile`.

---

## Fase 12 — Serviços, CLI e distribuição

| ID | Sev | Área | Resumo |
| :--- | :--- | :--- | :--- |
| M15 | MÉDIA | doctor | Config válida só com `modelProfiles.main` é reportada como falha |
| M24 | MÉDIA | mcp-server | LRU evicta `WorkspaceRuntime` que pode estar em uso por um `ask` ativo |
| M25 | MÉDIA | sessão/MCP | Hooks de cliente do runtime compartilhado são sobrescritos por sessão e não limpos |
| M26 | MÉDIA | comandos `/` | `$ARGUMENTS` interpreta `$&`/`$$`/`$'`; sem args colapsa indentação |
| M27 | MÉDIA | mcp-server | `conversation_id` aceita maiúsculas no `parseAsk` e é rejeitado na store |
| B06 | BAIXA | web | `webFetch`/`webSearch` ignoram `signal` já abortado; abort externo vira "tempo limite" |
| B08 | BAIXA | subagente | Dois `send_subagent_message` concorrentes passam pelo `running` check |
| B09 | BAIXA | elicitation | Campo numérico vazio vira `0` |
| B10 | BAIXA | background | Poda por ordem de inserção, não de conclusão |
| B17 | BAIXA | CLI diff | Linha de conteúdo `---`/`+++` desliga o hunk e perde cores/numeração |
| B18 | BAIXA | CLI `mcp` | `mcp --model X` rejeita config sem `model` |
| B19 | BAIXA | CLI `run` | `--json` em erro de pré-voo não emite a linha JSON prometida |
| B20 | BAIXA | CLI | Comando desconhecido cai na ação padrão (help/interativo) e sai 0 |
| B21 | BAIXA | update | `upgrade` não repassa `signal` para a consulta ao GitHub |
| B22 | BAIXA | logger | Rotação `readFile`→`writeFile` perde linhas concorrentes |
| B23 | BAIXA | custo | `parsePrices` aceita `true`/`[5]` como número |
| B26 | BAIXA | CLI (diff não-commitado) | Largura do header usa `out.columns ??` (0/NaN) em vez da largura normalizada |
| B27 | BAIXA | doctor | Denominador de "n falhou de N" inclui servidores `enabled:false` |
| B28 | BAIXA | worktree | `exitWorktree` compara caminhos com `toLowerCase()` em Linux |

### M15 — `doctor` rejeita config válida com `modelProfiles.main` (MÉDIA)
- **Onde:** `src/doctor.ts:150-156` (comparar com `isValid`, `src/config.ts:339`, e `resolveProfileModel`).
- **Problema:** `checkConfig` exige `config.model`; config válida só com `modelProfiles.main` é reportada `fail`/`usable:false` e pula o teste do provedor.
- **Evidência/repro:** `doctor --offline --json` com `{baseURL, apiKey, modelProfiles:{main:"deepseek-v4"}}` → `status:"fail", detail:"... falta o modelo (model)"`.
- **Correção sugerida:** validar/detalhar com `resolveProfileModel(config, "main")`.

### M24 — LRU do `mcp-server` fecha runtime em uso (MÉDIA)
- **Onde:** `src/mcp-server.ts:479-499`.
- **Problema:** ao passar de `MAX_WORKSPACES`, o mais antigo é removido e fechado com `void oldest?.close()` sem verificar se um `ask` em andamento ainda usa o runtime; um 9º workspace concorrente derruba MCPs do ask ativo. **(código)**
- **Correção sugerida:** contar referências de uso (acquire/release por ask) ou não evictar runtimes ativos.

### M25 — Hooks MCP do runtime compartilhado são sobrescritos (MÉDIA)
- **Onde:** `src/session.ts:550-554`.
- **Problema:** cada sessão chama `runtime.mcp.setClientHooks(...)` no `McpManager` compartilhado; dois `ask` in-process no mesmo `cwd` misturam `elicit`/`sample`, e a sessão não-dona nunca limpa os hooks ao fechar. **(código)**
- **Correção sugerida:** associar hooks por sessão/chamada (ou limpar no close com identidade/checagem de dono).

### M26 — Expansão de comando `/` customizado interpreta padrões de substituição (MÉDIA)
- **Onde:** `src/commands.ts:121-130`.
- **Problema:** `replaceAll("$ARGUMENTS", typed)` interpreta `$&`, `$$`, `$'` dos argumentos como padrões de substituição; sem argumentos, `replace(/[ \t]{2,}/g, " ")` destrói indentação/código do prompt.
- **Evidência/repro:** `"Use $ARGUMENTS aqui"` + `"valor $& e $$"` → `"Use valor $ARGUMENTS e $ aqui"`; `"it's $'"` → `"Use it's  aqui aqui"`; `"  indented code"` → `" indented code"`.
- **Correção sugerida:** `replaceAll("$ARGUMENTS", () => typed)` e não colapsar espaços globalmente.

### M27 — `conversation_id` validado de forma divergente (MÉDIA)
- **Onde:** `src/mcp-server.ts:165-214` (`parseAsk`) vs `src/services/conversations.ts:6,120` (`VALID_ID = /^[a-z0-9-]{1,64}$/`).
- **Problema:** `parseAsk` aceita maiúsculas (`ABC`); a store rejeita com "id de conversa inválido". O `ask` falha com erro interno em vez de rejeitar na entrada.
- **Evidência/repro:** `parseAsk({message:"oi",cwd:"/tmp",conversation_id:"ABC"})` aceita `"ABC"`; `ConversationStore.stamp("ABC")` lança.
- **Correção sugerida:** usar a mesma regex `VALID_ID` em `parseAsk` (rejeitar logo na entrada).

### Itens BAIXA da Fase 12
- **B06** (`src/services/web.ts:185-235,446-492`): `webFetch`/`webSearch` não checam `signal?.aborted` na entrada; no `webSearch` abort externo é reportado como "Tempo limite de busca excedido" (492). Checar abort no início e distinguir a causa.
- **B08** (`src/services/subagent.ts:379-421`): `if (session.running)` é checado antes de `await buildSubagentSystemPrompt`, e `running = true` só é setado dentro de `runSubagentExecution`; dois `send_subagent_message` concorrentes passam e rodam sobre o mesmo histórico. Setar `running` de forma síncrona/atômica.
- **B09** (`src/services/elicitation.ts:151-158`): resposta vazia em campo numérico vira `0` (`Number("")`), retornando `accept {"n":0}` ao servidor. Repro: `{"action":"accept","content":{"n":0}}`. Tratar vazio como ausente/inválido.
- **B10** (`src/services/background-tasks.ts:79-87`): `pruneFinishedTasks` usa ordem de inserção do `Map` (início), não de conclusão; tarefas antigas concluídas há pouco podem ser podadas antes de antigas em execução/recém-concluídas. Ordenar por conclusão.
- **B17** (`src/cli/ansi.ts:75-79`): `formatUnifiedDiff` reconhece `---`/`+++` em qualquer posição; linha removida cujo conteúdo começa com `--` (ou adicionada com `++`) desliga `inHunk` e o resto do hunk perde cor/numeração. Repro: `--- removed rule` e ` end` sem gutter. Só tratar cabeçalho antes do primeiro `@@`.
- **B18** (`src/index.tsx:212`): `mcp --model X` monta `isValid` com `baseURL/apiKey` dos overrides mas esquece `model`; config sem `model` + `--model` válido ainda lança `ConfigRequiredError`. Repro: exit 1 com `Falta configurar o provedor de IA` usando config só com `baseURL`+`apiKey`. Incluir `model: opts.model` no objeto validado.
- **B19** (`src/index.tsx:63-149`, `src/run.ts:198`): `run --json` promete `error` no JSON, mas erros de pré-voo (config ausente/inválida, `--max-steps` inválido, anexo inexistente) saem só como texto em stderr, sem linha JSON em stdout. Emitir `{ok:false, error}` também nesses casos (ou ajustar a doc).
- **B20** (`src/index.tsx:33-48`): `siliconflower <comando-desconhecido>` não é rejeitado; sem TTY imprime help e sai 0, com TTY abre a CLI interativa (ação padrão). Repro: `siliconflower bogus-command` → help, exit 0. Definir `allowExcessArguments(false)`/comando desconhecido com erro e exit ≠ 0.
- **B21** (`src/update.ts:322`): `runUpgrade` não repassa `opts.signal` a `fetchLatestRelease` (só ao `download`); cancelar o upgrade não interrompe a consulta à API do GitHub. **(código)**
- **B22** (`src/logger.ts:25-41`): rotação faz `readFile`→`writeFile`; `log()` concorrente pula a rotação (`isRotating`) e faz `appendFile`, então linhas gravadas nesse intervalo são sobrescritas e perdidas. Serializar em fila ou rotacionar via rename+cópia. **(código)**
- **B23** (`src/cost.ts:31-34`): `parsePrices` usa `Number(raw)`, aceitando `true`/`[5]` como preço numérico; exigir `typeof raw === "number"`. **(código)**
- **B26** (`src/cli/index.ts:99-103`, diff não-commitado): `renderBannerLines` usa `out.columns ?? 120/80`; num resize transitório com `columns=0` (janela minimizada), `renderLogo(0)` cai no logo compacto e `divider(0)` vira 1 coluna, divergindo da largura normalizada usada no cálculo de linhas (`redrawHeaderOnResize`/`cols()`). Usar a largura normalizada/fallback `||`.
- **B27** (`src/doctor.ts:264`): mensagem "n falhou de N" usa `statuses.length`, incluindo servidores `enabled:false` no denominador (cosmético).
- **B28** (`src/services/worktree.ts:118`): `exitWorktree` compara caminhos com `toLowerCase()` em Linux, podendo casar caminho com caixa diferente. Comparar exatamente (ou normalizar só onde o FS for case-insensitive).

---

## Fora de escopo / notados e não confirmados como bug

- `src/cli/ansi.ts`/`prompt.ts`/`index.ts` têm diff não-commitado do usuário; a auditoria avaliou o estado atual da árvore (inclui B26).
- `siliconflower show` imprime "No config found..." em inglês no meio de mensagens em pt-BR (cosmético).
- `tests/` cobre 583 casos e segue verde; nenhuma correção foi aplicada e nenhum teste novo foi criado nesta auditoria.
- Repros executáveis usados durante a auditoria foram criados em `/tmp` (`/tmp/sf-audit*.ts`, `/tmp/prov-audit/`, `/tmp/repro_*.ts`, `/tmp/sf-audit/`, `/tmp/t*.ts`, `/tmp/globtest.ts`, `/tmp/snaptest2.ts`, `/tmp/lspbug/`); são efêmeros e não fazem parte do repositório.

## Sugestão de execução das fases

- Cada fase em branch própria (`fix/fase-9-nucleo`, `fix/fase-10-seguranca`, `fix/fase-11-provedores-ferramentas`, `fix/fase-12-servicos-cli`), com PR e linha por item no `CHANGELOG.md` (`[Unreleased]`), testes de regressão em `tests/regressions.test.ts` (ou arquivo específico da área) e `bun run typecheck && bun test && bun run build` verdes antes do merge.
- Ordem recomendada: **9 → 10 → 11 → 12** (9 corrige perda de config/custo e travamentos do turno; 10 fecha os pontos de segurança; 11 e 12 são correções funcionais/polimento e podem ser paralelizadas após a 9).
