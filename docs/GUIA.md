# Guia de uso do Siliconflower

O [README](../README.md) é o resumo. Este guia traz os detalhes: instalação no Linux, CLI interativa, configuração completa, `siliconflower run`, servidor MCP e o que fazer quando algo dá errado.

- [Instalação](#instalação)
- [CLI interativa](#cli-interativa)
- [Configuração](#configuração)
- [No terminal (`siliconflower run`)](#no-terminal-siliconflower-run)
- [Servidor MCP (`siliconflower mcp`)](#servidor-mcp-siliconflower-mcp)
- [Diagnóstico](#diagnóstico)
- [Problemas comuns](#problemas-comuns)

Requisitos de plataforma: [PLATAFORMAS.md](PLATAFORMAS.md).

---

## Instalação

### Binário standalone (Linux x86_64)

Baixe `siliconflower-linux-x64` e `SHA256SUMS` da [última versão](https://github.com/1155dosilicon/siliconflower/releases/latest), confira o checksum e instale:

```bash
base=https://github.com/1155dosilicon/siliconflower/releases/latest/download
curl -fLO "$base/siliconflower-linux-x64" -fLO "$base/SHA256SUMS"
sha256sum -c SHA256SUMS --ignore-missing
chmod +x siliconflower-linux-x64
mv siliconflower-linux-x64 ~/.local/bin/siliconflower
```

### Atualizar o binário

```bash
siliconflower upgrade --check   # só informa: atualizado ou versão nova disponível
siliconflower upgrade           # pergunta e troca o binário
siliconflower upgrade --yes     # sem perguntar (scripts)
```

O `upgrade` consulta a última release no GitHub, baixa `siliconflower-linux-x64` e `SHA256SUMS` do mesmo release, confere o SHA-256 (checksum ausente ou divergente aborta sem tocar no binário) e troca o executável atomicamente: grava um temporário no mesmo diretório com permissão `755`, guarda o anterior como `siliconflower.old` e faz `rename`. Sem terminal e sem `--yes`, só imprime o que faria. Se o diretório não for gravável, ele diz para usar `sudo` ou trocar à mão. Rodando pelo código-fonte (`bun start`), recusa e pede `git pull && bun run install:bin`.

Na CLI interativa, o boot consulta o cache de 24 h (`~/.siliconflower/update-check.json`) sem bloquear e mostra uma linha discreta quando há versão maior (`nova versão X.Y.Z — siliconflower upgrade`); `SILICONFLOWER_NO_UPDATE_CHECK=1` desliga isso (e nunca checa em `run`, `mcp` ou `doctor --offline`).

### A partir do código-fonte

Requer [Bun >= 1.3](https://bun.sh):

```bash
git clone https://github.com/1155dosilicon/siliconflower.git
cd siliconflower
bun install
bun start                # abre a CLI interativa (assistente de configuração na 1ª vez)

bun run build            # gera dist/siliconflower
npm run install:bin      # copia para ~/.local/bin/siliconflower
```

---

## CLI interativa

Rode `siliconflower` dentro da pasta do projeto. Na primeira vez, o assistente de configuração pede provedor, chave e modelo.

| Ação | Como |
| :--- | :--- |
| Enviar / quebrar linha | `Enter` / `Alt+Enter` (ou colar texto multi-linha) |
| Ajustar o rumo durante a resposta | digite e tecle `Enter` (entra no próximo passo do turno) |
| Cancelar resposta em andamento | `Esc` ou `Ctrl+C` |
| Alternar modo (`PROG`, `SISTEMA`, `PLANO`) | `Shift+Tab` ou `/mode [prog\|sistema\|plano]` |
| Trocar o modelo em tempo real | `/model [id]` (sem argumento mostra principal, perfis e catálogo) |
| Desfazer o último turno / ver o diff acumulado | `/undo` / `/diff` |
| Alternar raciocínio | `Ctrl+T` ou `/reasoning [nível]` |
| Autocompletar arquivo ou comando | digite `@` ou `/` no prompt e use `Tab` (aceita a sugestão), `↑`/`↓` (escolhe na lista) ou `Esc` (fecha); a lista de `@arquivo` respeita o `.gitignore` |
| Trocar o modelo / o agente | `/model [id]` / `/agent [nome\|off]` |
| Comandos próprios / custo | `/commands` (lista os comandos `/` customizados), `/<nome> [argumentos]` e `/cost` (tokens e custo em dinheiro do turno e da sessão) |
| Conversas salvas | `/conversations`, `/resume <n\|id>`, `/new`, `/compact` |
| MCP, skills, diagnóstico e logs | `/mcp` (`<servidor>`, `reconnect`, `on`/`off`, `resources`, `prompts`), `/mcp:<servidor>:<prompt>`, `/skills`, `/doctor [--fix]`, `/logs [n]` |
| Permissões e hooks | `/permissions` (listar regras efetivas com origem; `allow\|ask\|deny <regra>`, `remove <regra>`, `reset`, `bypass [on\|off\|save]`), `--bypass-permissions` e `/hooks` (hooks efetivos dos nove eventos, origem e quais podem bloquear) |
| Tarefas em background | `/tasks` (lista comandos e subagentes com id, tipo, status, tempo e descrição), `/tasks <id>` (detalhe com cwd e últimas linhas de saída) e `/tasks stop <id\|all>` (encerra a árvore de processos) |
| Limpar tela / sair | `Ctrl+L` (`/clear`) / `Ctrl+D` (`/exit`) |

**Modos:** `programação` e `sistema` mudam o foco do prompt e não restringem ferramentas. `plano` é somente leitura: bloqueia edições, comandos e subagentes; ferramentas MCP só entram quando o servidor as marca com `annotations.readOnlyHint: true`.

---

## Configuração

Tudo fica em `~/.siliconflower/` (ou em `SILICONFLOWER_DATA_DIR`, se definida):

| O quê | Onde |
| :--- | :--- |
| Configuração | `config.json` |
| Skills | `skills/` |
| Agentes customizados | `agents/` (projeto: `.siliconflower/agents/`) |
| Comandos `/` customizados | `commands/` (projeto: `.siliconflower/commands/`) |
| Memórias e artefatos globais | `memory/`, `artifacts/` |
| Dados do projeto (memórias, artefatos, hooks, conversas em texto puro, arquivos anexados em `uploads/`) | `workspaces/<workspace-id>/` |
| Logs e saídas longas truncadas (apagadas depois de 7 dias) | `logs/`, `outputs/` |

Exemplo completo do `config.json`:

```json
{
  "baseURL": "https://api.siliconflow.cn/v1",
  "apiKey": "sk-...",
  "model": "deepseek-ai/DeepSeek-V4-Pro",
  "modelProfiles": {
    "main": "deepseek-ai/DeepSeek-V4-Pro",
    "subagent": "deepseek-ai/DeepSeek-V4-Flash",
    "compaction": "deepseek-ai/DeepSeek-V4-Flash"
  },
  "reasoning": "high",
  "mode": "programação",
  "system": "prompt personalizado (opcional)",
  "contextTokens": 90000,
  "askAfterSteps": 150,
  "askAfterTokens": 8000000,
  "askAfterMinutes": 60,
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/user/Workspace"],
      "env": { "EXEMPLO_API_KEY": "..." }
    },
    "remoto": {
      "url": "https://exemplo.com/mcp",
      "headers": { "Authorization": "Bearer ..." }
    }
  },
  "hooks": {
    "onEdit": "bun x tsc --noEmit",
    "onPromptSubmit": "scripts/checa-prompt.sh",
    "onTurnEnd": "true",
    "postTool": "git status --short"
  },
  "permissions": {
    "allow": ["read_file", "grep_content", "command:git status*", "path:src/**"],
    "ask": ["command:*", "mcp:github/*"],
    "deny": ["command:rm -rf *", "delete_path"]
  },
  "prices": {
    "deepseek-ai/DeepSeek-V4-Pro": { "input": 0.27, "output": 1.1, "cacheHit": 0.07, "currency": "USD" }
  }
}
```

### Variáveis de ambiente e chaves

- `SILICONFLOWER_API_KEY`, `SILICONFLOWER_BASE_URL` e `SILICONFLOWER_MODEL` substituem os campos do `config.json` sem serem gravadas nele.
- `SILICONFLOWER_NO_UPDATE_CHECK=1` desliga o aviso passivo de nova versão e a verificação `update` do `doctor`.
- A chave de API e as chaves de MCP aparecem como `***` em tudo que as ferramentas devolvem ao modelo, até num `cat` do `config.json`. O que isso cobre e o que não cobre está no [SECURITY.md](../SECURITY.md).

### Contexto

`contextTokens` é quanto cada pedido pode usar (prompt, ferramentas e histórico); acima disso o histórico antigo é compactado. Quando ausente, o padrão segue o catálogo de modelos: 80% da janela documentada (DeepSeek V4, MiMo V2.6, Qwen4/3.8/3.7/3.6/3.5 e GLM-5.4/5.3/5.2 têm 1M → 800 mil; Qwen3.5-Omni 262K → ~209 mil; GLM-4.6/4.7 200K → 160 mil; Qwen3/3-max 128K → ~104 mil; Qwen3-Omni 64K → 52 mil) e 90 mil para modelos desconhecidos. Um valor explícito no `config.json` sempre vence.

- Ao atingir ~80% do orçamento efetivo (histórico, descontados prompt e ferramentas), o agente pede ao próprio modelo um resumo estruturado do começo da conversa (objetivo, decisões, arquivos modificados, testes, pendências) e mantém os turnos recentes. Se o provedor falhar nessa hora, a compactação determinística (`compressHistory`) assume. `/compact` força a compactação na hora.
- Os resultados que o modelo ainda não viu são os últimos a encolher: antes de cortá-los, turnos antigos inteiros são descartados para abrir espaço; se ainda não couberem, cada um mostra o começo e diz como ler o resto. O pedido atual e o par `tool_calls`→`tool` do passo nunca são descartados no meio.
- O raciocínio preservado (DeepSeek, MiMo, Qwen e GLM) nunca é encurtado. Só no último recurso, se uma única mensagem (com o raciocínio dela) já passar do orçamento, esse raciocínio é descartado; o mesmo vale no fallback determinístico de `/compact`.
- O plano aberto (`todowrite`) entra na nota de compactação, então continua valendo depois de um histórico descartado.
- Se o provedor recusar o pedido por tamanho, o histórico é cortado pela metade e o pedido repetido, até três vezes; `429` e `5xx` são repetidos com espera exponencial, respeitando o `Retry-After`.

### Provedores, catálogo e perfis

- **Endpoint OpenAI-compatible**: é o único protocolo; a chave vai em `Authorization: Bearer`. Use o endereço `/v1` (ou `/compatible-mode/v1`) do provedor chinês: SiliconFlow (`https://api.siliconflow.cn/v1`), Alibaba Model Studio (`https://dashscope.aliyuncs.com/compatible-mode/v1`), Zhipu/Z.AI (`https://open.bigmodel.cn/api/paas/v4` ou `https://api.z.ai/api/paas/v4`), Xiaomi MiMo (`https://api.xiaomimimo.com/v1`) e DeepSeek (`https://api.deepseek.com/v1`). Gateways que oferecem modelos chineses pelo mesmo protocolo também funcionam. O antigo campo `provider` e o `SILICONFLOWER_PROVIDER` não são mais necessários: valores de Anthropic Messages, Google Gemini e OpenAI Responses são descartados.
- **Catálogo de modelos**: janela de contexto e limite de saída vêm de `src/providers/catalog.ts` (DeepSeek V4, MiMo V2.6, Qwen4, Qwen3.8/3.7/3.6/3.5, Qwen3.5-Omni, Qwen3-Omni, Qwen3/genérico, GLM-5.4/5.3/5.2 e GLM genérico/4.6/4.7). O limite de saída é o teto catalogado (DeepSeek V4 393216; qwen4-max 262144 com thinking ligado e 131072 com thinking desligado; MiMo, Qwen3.8/3.7 e GLM 131072; Qwen3.6/3.5 e Qwen3.5-Omni 65536; Qwen3/3-max e fora do catálogo 32768; Qwen3-Omni 16384). Se o provedor recusar o valor, a requisição é repetida com 16384.
- **Famílias chinesas**: reconhecidas pelo nome do modelo (funciona em gateway) e, num nome genérico, pelo host do endpoint (DeepSeek, MiMo e Zhipu oficiais; no Alibaba Model Studio, que hospeda várias famílias e aliases como `auto`, só o nome decide). Cada uma recebe o parâmetro que o endpoint aceita:
  - **DeepSeek** (`deepseek`): `thinking: { type }` na API oficial (ou `enable_thinking` em SiliconFlow/Alibaba; no Alibaba os dois estilos são aceitos); `reasoning_effort` mapeado (low/high/max; `medium` → `high`, `ultra` → `max`); `reasoning_content` de volta em todas as mensagens `assistant` (vazio quando descartado), janela de 1M e saída de 393216 nos modelos V4/Flash. `deepseek-r1` é thinking-only.
  - **Xiaomi MiMo** (`mimo`): `thinking: { type }` na API oficial (ou `enable_thinking` no Alibaba e no SiliconFlow), `none`/`high`, `reasoning_content` de volta em todo `assistant` (a doc recomenda manter o histórico), `max_completion_tokens` como limite de saída; aceita áudio e vídeo na API oficial e no Alibaba (neste, no formato de mídia do gateway).
  - **Qwen** (`qwen`): `enable_thinking` em Alibaba/SiliconFlow; `preserve_thinking: true` no Alibaba Model Studio nos modelos que o suportam (Qwen4/3.8/3.7/3.6); `reasoning_effort` mapeado (low/medium/high; `max` em qwen4/qwen3.8; em qwen3.7/3.6/3.5 `max`/`ultra` → `xhigh`; `ultra` → `max` em qwen4/qwen3.8) — não enviado no SiliconFlow; `reasoning_content` integral de cada `assistant` volta no histórico. `qwen3.8-2.4t` e `qwen3.7-max-preview`/`2026-05-17` são thinking-only e não recebem `disabled`. O Qwen-Omni aceita áudio e vídeo; os Qwen de texto/VL aceitam vídeo no Alibaba (Qwen4/3.8/3.7/3.6/3.5 e Qwen3-VL) e o Qwen3-VL aceita vídeo no SiliconFlow; Qwen3.5-Omni não tem deep thinking e Qwen3-Omni-Flash só usa `enable_thinking`.
  - **GLM** (`glm`): `thinking: { type, clear_thinking: false }` na Zhipu/Z.AI (ou `enable_thinking` + `clear_thinking: false` em Alibaba, aceito em GLM-5.4/5.3/5.2; no SiliconFlow só `enable_thinking`); `reasoning_effort` mapeado (medium → high, ultra → max) só a partir do GLM-5.2 na Zhipu, nos GLM-5.x do Alibaba (glm-5.1: max/ultra → xhigh) e no GLM-5.2 do SiliconFlow; o `reasoning_content` integral volta em cada `assistant` para o pensamento preservado e o cache de prefixo. Só GLM-5.4/5.3/5.3-Flash são thinking-only; **GLM-4.7 pode desligar** o pensamento (turn-level thinking), e GLM-4.6/4.7/5/5.1 não recebem `reasoning_effort`.
  - **Cache completo**: cada passo reenvia o histórico inteiro (system, ferramentas, mensagens e o `reasoning_content` integral). A compactação só descarta turnos antigos inteiros; nunca encurta o raciocínio preservado dessas famílias, porque alterar o prefixo derrubaria o cache do provedor. Se um gateway recusar `reasoning_content`, `preserve_thinking`/`clear_thinking`, `thinking`/`enable_thinking`, `reasoning_effort` ou `max_tokens`/`max_completion_tokens`, o pedido é repetido sem aquele campo (ou com o outro nome) e o ajuste vale até o fim do turno. No Alibaba Model Studio o limite de saída vai em `max_completion_tokens` por padrão (é o único nome que sempre conta raciocínio + resposta); se o provedor recusar, o pedido é repetido com `max_tokens`.
  - **Seletor de Pensamento**: níveis que o modelo não distingue não aparecem. MiMo oferece `none`/`high`; GLM-4.7, Qwen no SiliconFlow e modelos sem `reasoning_effort` oferecem `none`/`high`; thinking-only não oferecem `none`; qwen3.5-omni só tem `none`. A barra de status mostra `on (forçado)` quando um modelo thinking-only está com `reasoning` `none`.
- **Perfis (`modelProfiles`)**: `main`, `subagent` e `compaction`; os dois últimos herdam `main`, que herda `model`. O resumo de compactação e os subagentes usam o modelo do perfil, então dá para usar um modelo barato para resumir/explorar sem trocar o principal.
- **`/model`**: sem argumento mostra o modelo atual, os perfis resolvidos e os ids do catálogo; com argumento troca o modelo principal em tempo real (vale já na próxima mensagem). `-m/--model` e `SILICONFLOWER_MODEL` continuam valendo para a sessão.

### Permissões e hooks bloqueantes

`permissions` tem três listas de regras (`allow`, `ask`, `deny`). Uma regra pode ser:

| Formato | Casa com | Exemplos |
| :--- | :--- | :--- |
| `nome` ou `tool:<glob>` | ferramenta nativa ou MCP | `read_file`, `write_*`, `mcp_*` |
| `mcp:<servidor>/<ferramenta>` | servidor e/ou ferramenta MCP (qualquer lado pode ser `*` ou omitido) | `mcp:anvil/lsp_*`, `mcp:github` |
| `command:<glob>` ou `shell:<glob>` | comando do `execute_command` (`*` cruza `/`); prefixo `=` exige o texto exato | `command:git status*`, `command:=rm x` |
| `path:<glob>` | caminhos de `path`/`destination`/`source` (relativos ao cwd; `**` cruza pastas; começando por `/` compara com o absoluto) | `path:src/**`, `deny: path:*.env` |

Precedência: `deny` > `allow` > `ask`. Sem regra que case, o padrão é inteligente: ferramentas destrutivas (`delete_path`, MCP com `destructiveHint: true`) perguntam, e também `pkexec` e instalações fora do projeto (`pip install`, `npm -g`, `cargo install`, `curl | sh`...) e comandos que mexem no `config.json` do próprio siliconflower. `sudo`, `su` e `doas` são recusados, porque não há terminal para a senha: o modelo é orientado a usar `pkexec`, que abre a janela de senha do sistema (2 min para digitá-la e, depois de autorizado, até 30 min para o comando terminar). Para liberar, use por exemplo `/permissions allow command:pkexec apt*` (ou `command:sudo *`, se o seu sudo não pede senha); o resto roda. Em comandos encadeados (`;`, `&&`, `||`, `|`, `&`, `$(...)`, crases), `deny` e `ask` valem se qualquer parte casar, e um `allow` com `*` só vale se todas as partes estiverem liberadas: com `command:pkexec apt*`, `pkexec apt update; pkexec id` ainda pergunta. Uma chamada `ask` pede na CLI `[S]im / [N]ão / [E]sta sessão / [P]rojeto` (números também funcionam): `E` aprova aquela ferramenta/alvo pelo resto da sessão, `P` grava uma regra em `permissions.allow` no `config.json` (comando exato para shell, nome da ferramenta nos demais). Sem terminal interativo (`run` em pipe, `siliconflower mcp`), `ask` vira recusa com instrução para liberar no config. Subagentes herdam as mesmas regras e, sem terminal, também tratam `ask` como recusa.

Hooks `preTool`, `onCommand` e `onPromptSubmit` podem bloquear a ação: sair com código diferente de zero **bloqueia** e a saída (stdout/stderr) vira o motivo devolvido ao modelo (ou mostrado ao usuário, no `onPromptSubmit`); imprimir uma linha `block: <motivo>` (ou `bloquear: <motivo>`) bloqueia mesmo com saída 0. `onPromptSubmit` roda antes de a mensagem ir ao modelo (CLI e `run`, não em subagentes), recebe `SILICONFLOWER_PROMPT` e, bloqueando, não gasta turno. `postTool` e `onEdit` não bloqueiam (a ação já aconteceu); a saída do `onEdit` continua sendo anexada ao resultado. `onCompact` roda depois de cada compactação (semântica ou determinística, inclusive `/compact`) com `SILICONFLOWER_COMPACT_MODE` (`semantic`/`deterministic`) e `SILICONFLOWER_DROPPED_MESSAGES`; `onTurnEnd` roda no fim do turno com `SILICONFLOWER_TURN_STATUS` (`completed`, `error`, `cancelled` ou `limit`), também sem bloquear.

Na CLI interativa, `/permissions` lista as regras efetivas mostrando a origem (config, agente ativo ou aprovações "Esta sessão") e a precedência `deny > allow > ask`, com o resumo do padrão inteligente. `/permissions allow|ask|deny <regra>` valida a sintaxe (formatos da tabela acima), grava em `permissions` no `config.json` — o mesmo efeito de editar o config à mão — e vale já na próxima ferramenta; `/permissions remove <regra>` tira a regra e `/permissions reset` limpa só as aprovações "Esta sessão". Para pular todas as confirmações de permissão (inclusive em subagentes), use `--bypass-permissions` (ou `SILICONFLOWER_BYPASS_PERMISSIONS=1`), `bypassPermissions: true` no `config.json` ou `/permissions bypass [on|off|save [on|off]]` — quando ativo, a barra de status exibe `Bypass: ON`. `/hooks` lista os hooks efetivos dos nove eventos com origem (`config.json` tem prioridade sobre o `hooks.json` do workspace/global), marca `preTool`/`onCommand`/`onPromptSubmit` como capazes de bloquear e avisa quando há um `hooks.json` dentro do repositório (ignorado).

### /undo e /diff

Antes de cada turno, a CLI captura a árvore de trabalho como um objeto Git (`GIT_INDEX_FILE` temporário + `git write-tree`), incluindo arquivos não rastreados que não estejam no `.gitignore`. O índice real, o HEAD, as branches e o stash não são tocados, então `git status` continua como você deixou. `/diff` mostra o diff unificado colorido acumulado da sessão (do estado anterior ao primeiro turno até agora; sem turnos ainda, compara com o HEAD). `/undo` restaura os arquivos do último turno — remove os criados, recupera modificados e apagados e os modos — e tira o turno do histórico e da tela; chamadas repetidas desfazem os turnos anteriores. Fora de um repositório Git os dois avisam que não há snapshot. Os snapshots vivem na memória da sessão (não são gravados em disco).

A conversa é gravada durante o turno. Se o programa for encerrado no meio, `--continue` ou `/resume` mostram o turno como interrompido, com os passos que terminaram. O `/undo` desse turno também desfaria o que você mudou depois da queda, por isso lista os arquivos e só age quando repetido.

### Limites por resposta

Não há um teto fixo, mas três orçamentos por resposta:

| Campo | Mede | Padrão |
| :--- | :--- | :--- |
| `askAfterSteps` | passos de ferramentas | 150 |
| `askAfterTokens` | custo de todos os pedidos ao modelo somados | 8 milhões |
| `askAfterMinutes` | tempo, conferido entre os passos | 60 |

Quando um acaba, a interface pergunta se deve continuar, e o orçamento recomeça dali; `0` desliga cada um. Sem ninguém para perguntar (subagentes, `run` sem terminal, MCP), o modelo é avisado quando faltam 10% e, se chegar ao fim, a resposta termina com um resumo escrito sem ferramentas: o que foi feito, o que descobriu, o que falta e o próximo passo.

### Custo em dinheiro (`/cost` e `prices`)

`prices` no `config.json` associa cada modelo (ou prefixo) ao preço em moeda por 1 milhão de tokens:

```json
{
  "prices": {
    "deepseek-ai/DeepSeek-V4-Pro": { "input": 0.27, "output": 1.1, "cacheHit": 0.07, "currency": "USD" },
    "qwen3.8-max": { "input": 1.5, "output": 4.5, "cacheHit": 0.3 }
  }
}
```

- O casamento usa o nome exato, depois um prefixo do nome (`deepseek-ai/...` casa com `deepseek`, `qwen3.8` casa com `qwen3.8-max-0902`) e, por último, o id do catálogo (`modelSpec`); em empate vence a chave mais específica (mais longa). O prefixo do nome vence o id do catálogo para um id genérico não cobrar de um modelo o preço de outro. Sem `cacheHit`, os tokens do cache são cobrados pelo preço de entrada; sem `currency`, considera-se `USD`.
- `/cost` mostra os tokens de entrada, cache e saída e o custo do turno e da sessão em moeda; se o modelo atual não tiver preço, mostra os tokens e um exemplo de configuração. Nada é consultado na rede: você é a fonte dos preços.
- `run --json` ganha `turnCostMoney`, `sessionCost` e `currency` quando há preço, mantendo `turnTokens`/`turnCost`/`cachedTokens` como estão.

### MCP, hooks, skills e projetos

- **MCP:** um servidor sobe por stdio (`command`) ou é acessado por HTTP/SSE (`url`, com `headers` opcionais e `transport: "sse"` quando for o transporte legado; `oauth` aceita `accessToken` ou `tokenUrl`/`clientId`/`clientSecret`/`scope` para `client_credentials`). As ferramentas aparecem para o modelo como `mcp_<servidor>_<ferramenta>_<hash>`; se ele esquecer o `_<hash>` e só uma ferramenta tiver aquele nome, ela é usada mesmo assim. Um servidor que caiu é reconectado na chamada seguinte. Ferramentas MCP com `annotations.readOnlyHint: true` (e sem `destructiveHint`) rodam em paralelo quando o modelo pede várias no mesmo passo. No `siliconflower mcp`, as conexões MCP ficam quentes num `WorkspaceRuntime` e são reaproveitadas entre os `ask` do mesmo projeto.
  - **Carregamento sob demanda:** acima de 15 ferramentas MCP (ou de 8 mil tokens de schema) o prompt recebe só um índice compacto; o modelo usa `mcp_describe_tool` para ver o schema e `mcp_activate_tool` (`name` ou `server`) para ativá-la — o schema completo entra no próximo passo. Marque `"eager": true` num servidor para sempre enviar as ferramentas dele.
  - **Capacidades do cliente:** além de `roots`, o cliente anuncia `elicitation` (formulários `elicitation/create` perguntados um a um no terminal — `string`, `boolean`, enum e array — com `accept`/`decline`/`cancel`, timeout de 5 min e `decline` quando não há terminal interativo), `sampling` (`sampling/createMessage` completado pelo provedor configurado, com `maxTokens` limitado pelo `outputBudget`, `modelPreferences` honradas pelo catálogo e segredos redigidos; desligue por servidor com `"sampling": false`), `completion` (até 100 sugestões a partir dos caches de prompts/recursos, também no autocomplete de `/mcp:<servidor>:<prompt>` e dos argumentos) e `logging` (`logging/setLevel` pedido a servidores que anunciam `logging`, `notifications/message` gravadas no log e mostradas em `/mcp <servidor>`).
  - **Recursos e prompts:** `mcp_list_resources` e `mcp_read_resource` leem recursos como `anvil://skills/*`; prompts viram `/mcp:<servidor>:<prompt> chave=valor ...` (valores com espaço entre aspas). Na CLI, `/mcp` lista os servidores, `/mcp <servidor>` mostra ferramentas, recursos, prompts e o stderr, e `/mcp reconnect|on|off <servidor>` mexe no servidor sem fechar a sessão. `notifications/tools/list_changed` atualiza as ferramentas em runtime.
  - **`.mcp.json` do projeto:** na raiz do workspace, com o formato `{ "mcpServers": { ... } }` e expansão de `${VAR}`/`${VAR:-padrão}`; aceita `allowedTools`, `disabledTools`, `eager`, `sampling`, `transport`/`type` e `oauth` por servidor. Na primeira vez a CLI interativa mostra os servidores e pede confirmação; o hash SHA-256 do arquivo fica em `~/.siliconflower/workspaces/<id>/trusted-mcp.json` e qualquer edição pede aprovação de novo. Em execuções sem terminal (`run` não interativo, `siliconflower mcp`), um `.mcp.json` não aprovado é ignorado com aviso.
- **Hooks:** `preTool`, `postTool`, `onEdit`, `onCommand`, `onSessionStart`, `onSessionEnd`, `onPromptSubmit`, `onCompact` e `onTurnEnd`, no `config.json` ou num `hooks.json` em `workspaces/<workspace-id>/` ou na raiz de `~/.siliconflower/`. Cada evento vem do `config.json` quando está lá e, se não, do `hooks.json`; um `hooks.json` dentro do repositório não roda. `preTool`, `onCommand` e `onPromptSubmit` podem bloquear; `preTool`/`onCommand`/`onPromptSubmit`/`onCompact`/`onTurnEnd` são vistos em `/hooks` e em `show_hooks`. Quando cada um roda e as variáveis que recebe: [ARCHITECTURE.md](ARCHITECTURE.md#hooks-corehooksts).
- **Skills:** arquivos Markdown em `~/.siliconflower/skills/*.md` (formato antigo, retrocompatível), `~/.siliconflower/skills/<nome>/SKILL.md` e, no escopo do projeto, `.agents/skills/<nome>/SKILL.md` (o do projeto sobrescreve o do usuário com o mesmo nome). O YAML frontmatter opcional aceita `name` e `description`; o índice no prompt mostra nome e descrição, e o agente lê o corpo com `read_skill` quando relevante.
- **Inteligência de código:**
  - **Diagnósticos pós-edição:** depois de `edit_file`, `write_file` ou `apply_patch` bem-sucedidos, o agente consulta rapidamente (timeout de 4 s) o `lsp_diagnostics` de um MCP conectado (como o `anvil-unix` para Rust/C/C++) ou o cliente LSP nativo, e anexa à resposta só os erros novos em relação à última consulta do arquivo.
  - **LSP nativo:** sobe sob demanda apenas o servidor da linguagem editada — `typescript-language-server` (TS/JS), `rust-analyzer` (Rust), `clangd` (C/C++), `pyright`/`basedpyright` (Python) e `gopls` (Go) — enviando `didOpen`/`didChange`/`didSave`. Se um MCP conectado já cobre aquela linguagem, o servidor nativo correspondente não é iniciado (sem `clangd`/`rust-analyzer` duplicados).
  - **`grep_content`:** usa `rg --json` quando o ripgrep está instalado (com fallback em JS) e respeita `.gitignore` nos dois caminhos; aceita `contextLines`, `caseSensitive` e `filesOnly`.
  - **Edição segura:** o agente guarda a impressão digital (`mtime`/hash) dos arquivos que leu ou escreveu e recusa editar um arquivo modificado externamente até que ele o leia de novo; `edit_file`, `apply_patch` e `write_file` (em sobrescrita) devolvem um mini-diff unificado compacto, exibido colorido na CLI com números de linha e corte para diffs longos.
  - **`repo_map`:** também extrai símbolos de C/C++ (`.c`, `.h`, `.cc`, `.cpp`, `.hpp`).
- **Agentes customizáveis:** arquivos Markdown em `~/.siliconflower/agents/*.md` e `<projeto>/.siliconflower/agents/*.md` (o do projeto sobrescreve o do usuário com o mesmo nome). O YAML frontmatter opcional aceita `name`, `description`, `model`, `reasoning`, `mode`, `permissions-allow`, `permissions-ask`, `permissions-deny` (listas separadas por vírgula) e `mcp` (nomes dos servidores MCP visíveis ao agente); o corpo do arquivo vira a persona no prompt de sistema. `/agent` lista os agentes, `/agent <nome>` aplica prompt, modelo, raciocínio, modo, regras de permissão mescladas às da config (as do agente primeiro, precedência sempre `deny` > `allow` > `ask`) e o filtro de servidores MCP, e `/agent off` restaura a persona e os valores anteriores. Os agentes também podem ser delegados como subagentes: `run_task` aceita `agent: "<nome>"` (mutuamente exclusivo com `role`), aplicando no subagente o prompt, o modelo, o raciocínio, o modo (`mode: plano` continua somente leitura), as permissões mescladas e o filtro de MCP do agente; o prompt de sistema e a descrição do `run_task` listam os agentes disponíveis, e `/tasks` mostra o agente da sessão de subagente.
- **Comandos `/` customizados:** arquivos Markdown em `~/.siliconflower/commands/*.md` e `<projeto>/.siliconflower/commands/*.md` (o do projeto sobrescreve o do usuário). O nome é o do arquivo (`[a-z0-9-]`), o frontmatter opcional aceita `description` e o corpo é o prompt (até 20 mil caracteres). `/nome [argumentos]` vira uma mensagem de usuário expandindo `$ARGUMENTS` (sem o placeholder, os argumentos são anexados ao final); nomes inválidos, corpo vazio e colisão com um comando fixo são ignorados com aviso no log. `/commands` lista os comandos carregados com origem (usuário/projeto) e descrição; `/help` ganha a seção "Comandos do usuário" e o autocomplete do prompt inclui esses comandos.
- **Acabamento do terminal:** enquanto uma ferramenta roda, `execute_command` mostra as últimas linhas da saída abaixo do cartão (sem na CLI fora de TTY) e servidores MCP enviam `notifications/progress` para a mesma área; ao terminar, a área é apagada e só o cartão/resultado fica no scroll.
- **Projeto:** uma pasta com `SILICONFLOWER.md` ou `AGENTS.md` vira projeto; o arquivo traz suas instruções e liga a memória do projeto, guardada fora do repositório. `siliconflower init` cria o `SILICONFLOWER.md` na pasta atual. Sem esse arquivo na pasta ou acima dela, a memória de projeto fica desligada.
- **Git worktrees:** ficam em `<repo>/.worktrees/<branch>`, sem mexer na sua área de trabalho. `run_task` aceita `cwd` (por exemplo, o caminho do worktree) para o subagente trabalhar isolado de verdade.
- **Tarefas em background:** quando um comando ou subagente em background termina sozinho, o agente é avisado automaticamente para continuar o trabalho (na CLI, o aviso vira um novo turno; com o turno em andamento, entra no próximo passo). Na CLI, `/tasks` lista as tarefas e sessões de subagente da sessão (id, tipo, status, tempo decorrido e comando/descrição), `/tasks <id>` mostra o detalhe (comando, cwd, descrição e últimas linhas de saída disponíveis) e `/tasks stop <id>` ou `/tasks stop all` encerra pelos mesmos caminhos de `manage_background_task` (`BackgroundTasks.kill`/`killAll`, com a árvore de processos inteira via `src/shell.ts`), sem interferir no aviso automático de tarefa concluída.

### Mídia e anexos

`read_media`, `-a/--attach` e `attachments` do `ask` (servidor MCP) aceitam imagem, áudio e vídeo (até 37 MB por arquivo e 4 anexos por pedido; nos caminhos multimídia de gateway — Qwen-Omni, vídeo dos Qwen e MiMo no Alibaba, Qwen3-VL no SiliconFlow — até 7 MB por arquivo, porque o limite de Base64 do provedor é 10 MB), conforme o que o provedor configurado aceita:

- **Imagem** (JPEG, PNG, GIF, WebP, BMP): todos os provedores, menos nos modelos só de texto (`glm-5.2`, `glm-5.3`, `qwen3.7-max` e `deepseek-v4-pro`), que recusam qualquer mídia com uma mensagem sugerindo um modelo com visão.
- **PDF** (`.pdf`): não há parte comum no protocolo OpenAI-compatible; recusado com mensagem clara.
- **Áudio e vídeo**: API Xiaomi MiMo (`input_audio` com data URL e sem `format`; `video_url` com `fps` e `media_resolution`), Qwen-Omni e MiMo hospedado no Alibaba. No Alibaba Model Studio o Qwen-Omni e o MiMo usam `input_audio` com `data:;base64,<b64>` e `format` (`mp3`, `wav`, `flac`, `m4a`, `ogg`); o Qwen-Omni manda `video_url` com `fps` na parte (sem `media_resolution`) e o MiMo manda `video_url` com a URL e sem `fps`/`media_resolution`; no SiliconFlow o Qwen3-Omni usa `audio_url` e `video_url` com `fps` dentro de `video_url`.
- **Vídeo sem áudio**: os Qwen de texto/VL no Alibaba Model Studio (Qwen4, Qwen3.8, Qwen3.7, Qwen3.6, Qwen3.5 e Qwen3-VL) aceitam `video_url` com `data:;base64,<b64>`, `fps` na parte e sem `media_resolution`; no SiliconFlow só o Qwen3-VL aceita vídeo (`video_url` com data URL/MIME e `fps` dentro de `video_url`). Nesses modelos o áudio é recusado com mensagem própria; nos demais provedores, áudio e vídeo são recusados.

Um pedido que o provedor recuse por causa do arquivo (400/413/415/422) passa por `rejectMedia`, que troca o anexo por uma nota e repete o pedido; as conversas salvas guardam só o caminho.

### Provedores

Qualquer endpoint compatível com a chamada OpenAI Chat Completions funciona, com suporte de primeira linha às quatro famílias chinesas:

- **DeepSeek** (`deepseek`): níveis `low` a `ultra` (`medium` → `high`, `ultra` → `max`), `none` desliga o pensamento de verdade, o `reasoning_content` volta em todas as mensagens `assistant` e o limite de saída sobe para 393216 tokens nos modelos V4/Flash.
- **Xiaomi MiMo** (`mimo`): o raciocínio vira desligado/ligado (`none`/`high`), enviado como `thinking.type` na API oficial ou `enable_thinking` em gateway; o limite de saída vai em `max_completion_tokens`; o `reasoning_content` é preservado em todo `assistant`; aceita áudio e vídeo na API oficial e no Alibaba.
- **Qwen** (`qwen`): `enable_thinking`, `preserve_thinking` (Alibaba Model Studio, modelos Qwen4/3.8/3.7/3.6) e `reasoning_effort` (fora do SiliconFlow; em qwen3.7/3.6/3.5 `max`/`ultra` → `xhigh`); o `reasoning_content` integral volta no histórico para o pensamento preservado e o cache de prefixo; Qwen-Omni aceita áudio e vídeo, e os Qwen de texto/VL aceitam vídeo no Alibaba (Qwen4/3.8/3.7/3.6/3.5 e Qwen3-VL) e no SiliconFlow (Qwen3-VL).
- **GLM** (`glm`): `thinking` (Zhipu/Z.AI) ou `enable_thinking` (Alibaba/SiliconFlow) com `clear_thinking: false` onde suportado; `reasoning_effort` (Zhipu a partir do 5.2; GLM-5.x no Alibaba; GLM-5.2 no SiliconFlow) e `reasoning_content` integral no histórico. GLM-4.7 pode desligar o pensamento; só GLM-5.4/5.3/5.3-Flash são thinking-only.

O modelo é reconhecido pelo nome mesmo em gateways chineses (SiliconFlow, Alibaba Model Studio); o endpoint decide a forma do parâmetro de raciocínio, o nome do limite de saída e o formato de mídia, e o host pode ser trocado sem mudar o modelo. No Alibaba Model Studio, aliases genéricos como `auto`/`decision-model` não são tratados como Qwen e não recebem parâmetro de raciocínio.

Como cada provedor é tratado em detalhe: [ARCHITECTURE.md](ARCHITECTURE.md#provedores-e-raciocínio).

---

## No terminal (`siliconflower run`)

Roda uma resposta completa do agente, com as mesmas ferramentas, skills, MCP e memória da CLI interativa, e sai. A conversa é salva no projeto, então aparece em `/conversations` e pode ser continuada.

```bash
siliconflower run "corrija o teste que está falhando"
siliconflower run -c "agora rode os testes de novo"        # continua a conversa mais recente
siliconflower run --resume <id> "e o outro arquivo?"        # continua uma conversa específica
siliconflower run -a tela.png "o que está errado nesta tela?"   # anexos (até 4)
cat erro.log | siliconflower run --stdin "explique este erro"   # junta o que veio pelo pipe
echo "resuma o README" | siliconflower run                      # sem texto, lê a mensagem do pipe
siliconflower run --json -q "quantos testes existem?"           # uma linha de JSON, para scripts
```

- A resposta vai para a saída padrão (aparecendo aos poucos num terminal, inteira no fim quando redirecionada); as ferramentas usadas e os erros vão para a saída de erro, que `-q` silencia.
- `--json` imprime no fim `{ok, cancelled, text, error, conversationId, tools, tokens, turnTokens, turnCost, cachedTokens, stopped}` (e também `turnCostMoney`, `sessionCost` e `currency` quando o modelo tem preço em `prices`):
  - `tokens` é o tamanho do último pedido e `turnTokens` o total bruto da resposta;
  - `turnCost` é o mesmo turno já ponderado como em `askAfterTokens`, e `cachedTokens` mostra quanto disso o provedor serviu do cache;
  - `stopped` (`reason`: `steps`, `tokens`, `time` ou `loop`) aparece quando ela parou num limite, com `text` sendo o resumo.
- `--max-steps`, `--max-tokens` e `--max-minutes` trocam os limites só nesta execução (`0` = sem limite).
- Num terminal, as perguntas do agente (`ask_question` e o "continuar?" dos limites) aparecem para você responder; um número escolhe a opção. Sem terminal (script, pipe), o agente põe a pergunta na resposta final e, num limite, a resposta termina com o resumo, como nos subagentes.
- Ctrl+C cancela a resposta; um segundo Ctrl+C sai na hora. Código de saída: `0` ok, `1` erro, `130` cancelado.
- O agente tem o mesmo poder da CLI interativa: roda comandos e altera arquivos na pasta atual, sujeito às mesmas regras de permissão (um pedido `ask` pergunta no terminal; sem terminal, vira recusa). Use `--mode plano` para só analisar.

Opções globais, para qualquer comando e só naquela execução: `-m/--model`, `-r/--reasoning`, `--mode`, `--base-url`, `--api-key`.

---

## Servidor MCP (`siliconflower mcp`)

`siliconflower mcp` transforma o agente num servidor MCP (stdio). Com ele, o Claude Code (ou o Claude Desktop, o Cursor e qualquer cliente MCP) pode delegar tarefas ao siliconflower, pedir uma segunda opinião com outro modelo ou pôr os dois para trabalhar em paralelo.

No Claude Code, uma vez só, para todos os projetos:

```bash
claude mcp add --scope user siliconflower -- siliconflower mcp
```

Em clientes configurados por JSON (Claude Desktop, Cursor...):

```json
{
  "mcpServers": {
    "siliconflower": { "command": "siliconflower", "args": ["mcp"] }
  }
}
```

Ferramentas oferecidas ao cliente:

| Ferramenta | O que faz |
| :--- | :--- |
| `ask` | Manda uma tarefa ou pergunta e espera a resposta final. Argumentos: `message`; opcionais `cwd` (pasta do projeto, padrão: a pasta onde o cliente iniciou o servidor), `conversation_id` ou `continue` (continuar uma conversa), `attachments` (até 4 imagens, áudios ou vídeos, conforme o provedor; PDF não é suportado), `mode`, `model`, `reasoning` e os limites `max_steps`, `max_tokens` e `max_minutes`. A resposta termina com o `conversation_id`, para continuar depois; se parou num limite ou num loop, diz o motivo (`stopped=...`) e que a resposta é um resumo parcial. |
| `list_conversations` | Lista as conversas salvas de um projeto, com o id de cada uma. |
| `read_conversation` | Mostra as últimas mensagens de uma conversa salva. |

- Cada `ask` roda dentro de `cwd`, com a configuração, as skills, os servidores MCP e a memória daquele projeto; as conexões MCP ficam quentes no processo do servidor e são reaproveitadas entre os `ask` do mesmo projeto. As conversas são as mesmas da CLI interativa: o que o Claude pediu aparece em `/conversations`, e você pode continuar dali.
- Enquanto trabalha, cada ferramenta que o agente usa chega ao cliente como notificação de progresso.
- Cancelar a chamada no cliente (Esc no Claude Code) encerra o agente e tudo o que ele iniciou, inclusive comandos em segundo plano. O mesmo vale quando o cliente fecha.
- Não há ninguém para responder perguntas: o agente as põe na resposta final, e o cliente responde com um novo `ask` no mesmo `conversation_id`.
- As opções globais valem como padrão para todos os pedidos: `siliconflower mcp --mode plano` deixa o agente só analisar, a menos que o pedido escolha outro modo. A chave de `--api-key` chega a cada pedido pelo ambiente, não pela linha de comando.

> [!CAUTION]
> O cliente ganha o mesmo poder do agente na pasta que escolher, sem confirmação a cada comando. Veja [SECURITY.md](../SECURITY.md#servidor-mcp-siliconflower-mcp).

---

## Diagnóstico

Na CLI interativa, use `/doctor` (ou `/doctor --fix` para corrigir o que der). Ele confere a configuração, faz um pedido mínimo ao provedor (chave, endereço e modelo), mostra como estão os servidores MCP, roda um comando no shell e olha a pasta de dados, o git, os hooks, as conversas salvas e os erros recentes do log. Cada item aparece como certo (✓), aviso (!) ou problema (✕), e os dois últimos trazem o jeito de resolver.

- O `--fix` resolve sozinho o que dá para resolver sem apagar nada: renomeia conversas danificadas para `*.jsonl.danificada` e fecha a pasta de dados para outros usuários (`chmod 700`).
- Rode `/doctor` de novo depois de mexer em algo.
- Para testar só a conexão com o provedor fora da CLI, use `siliconflower doctor` ou o assistente de configuração (`siliconflower config`).

No terminal, `siliconflower doctor` faz as mesmas verificações (com `--fix` e `--offline`, que pula o provedor, a atualização e os servidores MCP) e sai com código `1` quando algo impede o agente de funcionar. A verificação `Atualização` usa o cache de 24 h (ou a API do GitHub quando vence) e é só aviso, nunca falha; `--json` inclui `version.current` e `version.latest`.

O log fica em `~/.siliconflower/logs/siliconflower.log` (`siliconflower logs --level error`).

## Problemas comuns

- **HTTP 401:** confira a chave no `config.json` e em `SILICONFLOWER_API_KEY`.
- **HTTP 404:** confira o endereço base (normalmente termina em `/v1`) e o nome exato do modelo.
- **`config.json` com erro:** a CLI mostra o problema e não mexe no arquivo, para não perder hooks e servidores MCP. Corrija-o num editor ou apague-o para configurar do zero.
- **Hooks pararam depois de atualizar:** `<projeto>/.siliconflower/hooks.json` não roda mais, porque um repositório clonado poderia executar comandos assim. Mova o arquivo para `~/.siliconflower/workspaces/<workspace-id>/hooks.json`; `show_hooks` mostra o caminho exato.
- **MCP não conecta:** a CLI mostra o aviso e as ferramentas nativas continuam. `Executable not found in $PATH` no log quer dizer que o agente não acha o `command` (comum com `npx` do nvm, já que os comandos rodam sem carregar `.bashrc`/`.zshrc`): use o caminho completo, por exemplo `"command": "/home/você/.nvm/versions/node/<versão>/bin/node"` com o script do servidor em `args`, ou acerte o `PATH`.
- **Alias ou função do shell não funciona em `execute_command` (Linux/Unix):** os comandos rodam com `$SHELL -c`, sem carregar `.bashrc`/`.zshrc`. Use caminhos completos.
- **Memória de outro projeto, ou nenhuma:** a memória de projeto só existe dentro de uma pasta com `SILICONFLOWER.md`/`AGENTS.md`. Confira com `siliconflower show` (linha `Project`).
- **Comando em background parou ao fechar:** sair da CLI (ou terminar o `run`) encerra as tarefas em background da sessão. O que deve continuar precisa ser iniciado fora do agente (`systemd`, `tmux`, `nohup`).
- **Resposta ou arquivo cortado:** o limite de saída segue o catálogo (32768 por padrão; 393216 em DeepSeek V4; 262144 no qwen4-max com thinking e 131072 sem thinking; 131072 em MiMo, Qwen3.8/3.7 e GLM; 65536 em Qwen3.6/3.5 e Qwen3.5-Omni; 16384 em Qwen3-Omni; 16384 se o provedor recusar o valor). O modelo é avisado e pode escrever em partes; num texto cortado, envie `continue`. Se o modelo gastar o limite inteiro pensando, sem escrever nada, o passo é repetido uma vez com menos pensamento (`reasoning_effort` `low` ou o parâmetro de pensamento desligado quando o modelo permite); se acontecer de novo, baixe o **Pensamento** ou divida o pedido.
- **A conexão caiu no meio da resposta (`ECONNRESET`):** o passo é repetido até duas vezes, e a interface mostra "a conexão caiu; repetindo". Nenhuma ferramenta roda em dobro, porque elas só executam depois que a resposta termina.
- **O agente não para de chamar ferramentas:** não há limite fixo de passos por mensagem, para tarefas longas irem até o fim. A mesma chamada com o mesmo resultado, ou o mesmo erro de uma ferramenta com argumentos diferentes, leva um aviso ao modelo na 3ª vez, uma instrução para mudar de abordagem na 5ª e para a resposta na 8ª (na CLI, pergunta antes); buscas seguidas sem resultado também são avisadas. Além disso, os [limites por resposta](#limites-por-resposta) fazem a interface perguntar se deve continuar. A qualquer momento, `Esc` ou **Parar** encerram a resposta: o que as ferramentas já fizeram fica no histórico.
- **`siliconflower: command not found`:** abra um novo terminal e confira se `~/.local/bin` está no `PATH`.
