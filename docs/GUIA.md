# Guia de uso do Siliconflower

O [README](../README.md) é o resumo. Este guia traz os detalhes: instalação no Linux e no Windows, a tela, configuração completa, `siliconflower run`, servidor MCP e o que fazer quando algo dá errado.

- [Instalação](#instalação)
- [A tela](#a-tela)
- [Comandos e atalhos](#comandos-e-atalhos)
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

### Binário standalone (Windows x86_64)

No PowerShell, sem precisar de administrador:

```powershell
$base = "https://github.com/1155dosilicon/siliconflower/releases/latest/download"
curl.exe -fLO "$base/siliconflower-windows-x64.exe" -fLO "$base/SHA256SUMS"
(Get-FileHash siliconflower-windows-x64.exe).Hash                       # os dois precisam ser iguais
Select-String windows SHA256SUMS
$dir = "$env:LOCALAPPDATA\Programs\siliconflower"
New-Item -ItemType Directory -Force $dir | Out-Null
Move-Item siliconflower-windows-x64.exe "$dir\siliconflower.exe"
[Environment]::SetEnvironmentVariable("Path", [Environment]::GetEnvironmentVariable("Path", "User") + ";$dir", "User")
```

Abra outro terminal para o `PATH` novo valer.

### Atualizar o binário

```bash
siliconflower upgrade --check   # só informa: atualizado ou versão nova disponível
siliconflower upgrade           # pergunta e troca o binário
siliconflower upgrade --yes     # sem perguntar (scripts)
```

O `upgrade` consulta a última release no GitHub, baixa o binário do seu sistema (`siliconflower-linux-x64` ou `siliconflower-windows-x64.exe`) e `SHA256SUMS` do mesmo release, confere o SHA-256 (checksum ausente ou divergente aborta sem tocar no binário) e troca o executável atomicamente: grava um temporário no mesmo diretório com permissão `755`, guarda o anterior com `.old` no fim do nome e faz `rename`. Sem terminal e sem `--yes`, só imprime o que faria. Se o diretório não for gravável, ele diz para usar `sudo` ou trocar à mão. Rodando pelo código-fonte (`npm start`), ele recusa: atualize com `git pull && npm ci && npm run build && npm run install:bin`.

Ao abrir, a tela consulta o cache de 24 h (`~/.siliconflower/update-check.json`) sem bloquear e mostra uma linha discreta quando há versão maior (`nova versão X.Y.Z — siliconflower upgrade`); `SILICONFLOWER_NO_UPDATE_CHECK=1` desliga isso (e nunca checa em `run`, `mcp` ou `doctor --offline`).

### A partir do código-fonte

Requer o [Node.js](https://nodejs.org) 24 ou mais novo e, para o `npm run build`, o [Rust](https://rustup.rs), que compila a tela (`SILICONFLOWER_SEM_TELA=1 npm run build` gera sem ela):

```bash
git clone https://github.com/1155dosilicon/siliconflower.git
cd siliconflower
npm ci
npm run build            # gera dist/siliconflower (.exe no Windows)
npm run install:bin      # copia para ~/.local/bin/siliconflower
npm start                # roda sem compilar, com a tela anterior
```

No Windows, o `npm run install:bin` usa o `scripts/install.ps1`: instala em `%LOCALAPPDATA%\Programs\siliconflower`, põe a pasta no `PATH` do usuário e registra em Aplicativos instalados, por onde também se desinstala.

---

## A tela

Rode `siliconflower` dentro da pasta do projeto. Na primeira vez, o assistente de configuração pede endereço, chave e modelo; depois a tela abre, cheia. `/ajuda` mostra as teclas e `/` lista os comandos.

| Ação | Como |
| :--- | :--- |
| Rolar | rodinha, `PgUp`/`PgDn` ou arrastar a barrinha da direita |
| Copiar | arraste o mouse (dois cliques: palavra; três: linha); `/copiar` copia a última resposta e `/copiar codigo`, o último código |
| Colar | `Ctrl+V`, ou botão direito dentro da caixa; imagem copiada vira anexo |
| Usar o mouse do terminal | segure `Shift` |
| Ver tudo o que as ferramentas fizeram | `/detalhes` |
| Plano, tarefas, o que está ligado, cada servidor MCP e comandos | `/painel` (`Esc` fecha) |
| Responder a uma pergunta ou permissão | número da opção e `Enter`; só vale depois que a pergunta aparece e você para de digitar |

No Linux, copiar e colar usam o `xclip` (`sudo apt install xclip`). Sem ele, a tela avisa, e `Shift` com o mouse ainda copia pelo terminal. No Windows não é preciso nada; no Windows Terminal o `Ctrl+V` é do próprio terminal e só cola texto: para uma imagem, use `Alt+V` ou o botão direito dentro da caixa.

O programa vem dentro do binário e é gravado em `~/.siliconflower/bin/` na primeira vez (no Windows, a biblioteca que encerra os processos de um comando vai para `~/.siliconflower/lib/`). A tela anterior continua em `siliconflower --tela-antiga` por mais uma versão, abre sozinha se a nova não puder rodar e é a do código-fonte (`npm start`).

## Comandos e atalhos

Valem nas duas telas.

| Ação | Como |
| :--- | :--- |
| Enviar / quebrar linha | `Enter` / `Alt+Enter` (na tela nova, também `Ctrl+J` ou `\` no fim da linha e `Enter`; no Windows Terminal, use estes, porque `Alt+Enter` é a tela cheia dele) |
| Ajustar o rumo durante a resposta | digite e tecle `Enter` (entra no próximo passo do turno) |
| Cancelar resposta em andamento | `Esc` ou `Ctrl+C` |
| Alternar modo (`PROG`, `SISTEMA`, `PLANO`) | `Shift+Tab`, `/mode` (abre a lista; na tela antiga, passa ao próximo) ou `/mode <prog\|sistema\|plano>` |
| Desfazer o último turno / ver o diff acumulado | `/undo` / `/diff` |
| Escolher o raciocínio | `Ctrl+T` ou `/reasoning` (abre a lista de níveis do modelo: setas, `Enter`, `Esc`; na tela antiga, passa ao próximo) / `/reasoning <nível>` (troca direto) |
| Autocompletar arquivo ou comando | digite `@` ou `/` no prompt e use `Tab` (aceita a sugestão), `↑`/`↓` (escolhe na lista) ou `Esc` (fecha); a lista de `@arquivo` respeita o `.gitignore` |
| Trocar o modelo / o agente | `/model` (abre a lista dos testados; na tela antiga, só mostra o atual, os perfis e os testados) ou `/model <id>` / `/agent [nome\|off]` |
| Comandos próprios / custo | `/commands` (lista os comandos `/` customizados), `/<nome> [argumentos]` e `/cost` (tokens e custo em dinheiro do turno e da sessão) |
| Conversas salvas | `/resume` (abre a lista, da mais nova para a mais antiga; na tela antiga, use o número de `/conversations`) ou `/resume <n\|id>`, `/conversations`, `/new`, `/compact` |
| MCP, skills, diagnóstico e logs | `/mcp` (`<servidor>`, `reconnect`, `on`/`off`, `resources`, `prompts`), `/mcp:<servidor>:<prompt>`, `/skills`, `/doctor [--fix]`, `/logs [n]` |
| Permissões e hooks | `/permissions` (listar regras efetivas com origem; `allow\|ask\|deny <regra>`, `remove <regra>`, `reset`, `bypass [on\|off\|save]`), `--bypass-permissions` e `/hooks` (hooks efetivos dos nove eventos, origem e quais podem bloquear) |
| Tarefas em background | `/tasks` (lista comandos e subagentes com id, tipo, status, tempo e descrição), `/tasks <id>` (detalhe com cwd e últimas linhas de saída) e `/tasks stop <id\|all>` (encerra a árvore de processos) |
| Pausar a tela (só no Linux) | `Ctrl+Z`; `fg` no shell volta. O que está em andamento continua |
| Limpar tela / sair | `Ctrl+L` (`/clear`) / `Ctrl+D` (`/sair` ou `/exit`) |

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
| Travas temporárias, para duas janelas não editarem o mesmo arquivo ao mesmo tempo | `locks/` |

Exemplo completo do `config.json`:

```json
{
  "baseURL": "https://dashscope-intl.aliyuncs.com/apps/anthropic",
  "apiKey": "sk-...",
  "model": "qwen4-max",
  "modelProfiles": {
    "main": "qwen4-max",
    "subagent": "qwen3.8-flash",
    "compaction": "qwen3.8-flash"
  },
  "reasoning": "high",
  "mode": "programação",
  "system": "prompt personalizado (opcional)",
  "contextTokens": 800000,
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
    "onEdit": "npx tsc --noEmit",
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
    "qwen4-max": { "input": 0.27, "output": 1.1, "cacheHit": 0.07, "currency": "USD" }
  }
}
```

### Variáveis de ambiente e chaves

- `SILICONFLOWER_API_KEY`, `SILICONFLOWER_BASE_URL` e `SILICONFLOWER_MODEL` substituem os campos do `config.json` sem serem gravadas nele. O arquivo ainda precisa existir, mesmo que só com `{}`: sem ele, o programa pede para configurar.
- `SILICONFLOWER_DATA_DIR` troca a pasta de dados (padrão: `~/.siliconflower`).
- `SILICONFLOWER_BYPASS_PERMISSIONS=1` pula as confirmações de permissão, como `--bypass-permissions`.
- `SILICONFLOWER_NO_UPDATE_CHECK=1` desliga o aviso passivo de nova versão e a verificação `update` do `doctor`.
- A chave de API e as chaves de MCP aparecem como `***` em tudo que as ferramentas devolvem ao modelo, até num `cat` do `config.json`. O que isso cobre e o que não cobre está no [SECURITY.md](../SECURITY.md).

### Contexto

`contextTokens` é quanto cada pedido pode usar (prompt, ferramentas e histórico); acima disso o histórico antigo é compactado. Quando ausente, o padrão segue o catálogo de modelos: 80% da janela documentada (800 mil em todos os modelos da lista testada, que têm 1M, menos o `auto`, com ~104 mil por não dizer qual modelo escolheu) e 90 mil para modelos desconhecidos. Um valor explícito no `config.json` sempre vence.

- Ao atingir ~80% do orçamento efetivo (histórico, descontados prompt e ferramentas), o agente pede ao próprio modelo um resumo estruturado do começo da conversa (objetivo, decisões, arquivos modificados, testes, pendências) e mantém os turnos recentes. Num pedido único e longo, resume os passos antigos dele e mantém o pedido inteiro. Se o provedor falhar nessa hora, a compactação determinística (`compressHistory`) assume. `/compact` compacta na hora, em qualquer tamanho de conversa: resume quase tudo e mantém só os últimos pedidos (até 20% da conversa, no máximo ~20 mil tokens; o último pedido sempre fica).
- Os resultados que o modelo ainda não viu são os últimos a encolher: antes de cortá-los, turnos antigos inteiros são descartados para abrir espaço; se ainda não couberem, cada um mostra o começo e diz como ler o resto. O pedido atual e o par `tool_calls`→`tool` do passo nunca são descartados no meio.
- O raciocínio preservado (Qwen, DeepSeek e GLM) nunca é encurtado. Só no último recurso, se uma única mensagem (com o raciocínio dela) já passar do orçamento, esse raciocínio é descartado; o mesmo vale no fallback determinístico de `/compact`.
- O plano aberto (`todowrite`) entra na nota de compactação, então continua valendo depois de um histórico descartado.
- Se o provedor recusar o pedido por tamanho, o histórico é cortado pela metade e o pedido repetido, até três vezes; `429` e `5xx` são repetidos com espera exponencial, respeitando o `Retry-After`.

### Provedores, catálogo e perfis

- **Só Alibaba Cloud**: o `baseURL` é um endereço `https` de `aliyuncs.com` terminado em `/apps/anthropic` (o endpoint da Alibaba compatível com a Anthropic), e a chave vai em `Authorization: Bearer`. Um endereço antigo, terminado em `/compatible-mode/v1`, é convertido sozinho, e o resto do `config.json` fica como está. O `siliconflower config` oferece os mais comuns e só aceita endereços da Alibaba:
  - Token Plan: `https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic`
  - API do Model Studio, internacional: `https://dashscope-intl.aliyuncs.com/apps/anthropic`
  - API do Model Studio, China: `https://dashscope.aliyuncs.com/apps/anthropic`
  - outra região ou workspace: copie o endereço do painel. "Workspace endpoint is invalid" quer dizer que esse endereço não existe.
- **Outros provedores não são suportados** desde a 0.23.0 (SiliconFlow, Xiaomi MiMo e as APIs próprias da DeepSeek e da Zhipu/Z.AI). Um `config.json` antigo não é bloqueado nem alterado, mas o pedido sai no formato da Alibaba e pode ser recusado. Para usá-los, fique na 0.22.x.
- **Modelos testados**: `qwen4-max`, `qwen4-35b-a3b`, `qwen3.8-max`, `qwen3.8-flash`, `qwen3.7-max`, `qwen3.7-plus`, `qwen3.6-flash`, `deepseek-v4.1-flash` (e `-1214`, `-1017`), `deepseek-v4-pro` (e `-0813`), `deepseek-v4-flash-0731`, `glm-5.4`, `glm-5.3`, `glm-5.2` e `auto` (a Alibaba escolhe o modelo).
- **Modelo fora da lista**: funciona com um aviso; os limites são estimados pelo nome.
- **Modelos de voz, imagem e vídeo** (`qwen-audio-*`, `qwen-image-*`, `wan*`, `happywan`, `happyhorse-*`) e o `decision-model` não conversam, então não servem como modelo do agente: o `/model` e o `config` recusam. Para gerar mídia, conecte uma ferramenta externa (MCP).
- **Limite de saída** (`src/providers/catalog.ts`): DeepSeek V4 393216; `qwen4-*` 262144 com raciocínio e 131072 sem; Qwen3.8/3.7/3.6 e GLM 131072; `auto` e modelos desconhecidos 32768. Se o modelo recusar o valor, o pedido é repetido com 16384.
- **Raciocínio** (`/reasoning`): um nível que o modelo não tem vira o mais próximo.
  - `none` desliga o raciocínio, menos no `glm-5.4` e no `glm-5.3`, que sempre pensam e não oferecem `none`.
  - `max` e `ultra` viram `xhigh` em Qwen3.7/3.6; nos outros, `ultra` vira `max`.
  - Em DeepSeek e GLM, `medium` vira `high`.
- **Cache**: cada passo reenvia o histórico inteiro com o raciocínio integral, e a compactação descarta turnos antigos inteiros em vez de encurtá-lo, para o cache da Alibaba continuar valendo. O system e o fim do histórico vão marcados com `cache_control`: no `qwen4-max` isso grava um cache próprio, e nos outros testados o cache é automático.
- **Perfis (`modelProfiles`)**: `main`, `subagent` e `compaction`; os dois últimos herdam `main`, que herda `model`. O resumo de compactação e os subagentes usam o modelo do perfil, então dá para usar um modelo barato para resumir/explorar sem trocar o principal.
- **`/model`**: sem argumento abre a lista dos modelos testados, com o atual e os perfis marcados (durante uma resposta, e na tela antiga, só mostra essas informações); com argumento troca o modelo principal em tempo real (vale já na próxima mensagem). `-m/--model` e `SILICONFLOWER_MODEL` continuam valendo para a sessão.

### Comandos e hooks no Windows

O `execute_command` e os hooks rodam no **Windows PowerShell 5.1**, sem carregar o seu perfil. Escreva os hooks nessa sintaxe: as variáveis são `$env:SILICONFLOWER_PROMPT` (e não `$SILICONFLOWER_PROMPT`), um script é chamado com `& .\scripts\checa-prompt.ps1`, e `&&` não existe (use `;` ou `if ($?) { ... }`).

### Permissões e hooks bloqueantes

`permissions` tem três listas de regras (`allow`, `ask`, `deny`). Uma regra pode ser:

| Formato | Casa com | Exemplos |
| :--- | :--- | :--- |
| `nome` ou `tool:<glob>` | ferramenta nativa ou MCP | `read_file`, `write_*`, `mcp_*` |
| `mcp:<servidor>/<ferramenta>` | servidor e/ou ferramenta MCP (qualquer lado pode ser `*` ou omitido) | `mcp:anvil/lsp_*`, `mcp:github` |
| `command:<glob>` ou `shell:<glob>` | comando do `execute_command` (`*` cruza `/`); prefixo `=` exige o texto exato | `command:git status*`, `command:=rm x` |
| `path:<glob>` | caminhos de `path`/`destination`/`source` (relativos ao cwd; `**` cruza pastas; começando por `/` compara com o absoluto) | `path:src/**`, `deny: path:*.env` |

Precedência: `deny` > `allow` > `ask`.

**No Windows**, os caminhos são comparados com `/`. Para uma pasta fora do projeto, use o caminho inteiro (`path:C:/Pasta/**`). Como no próprio Windows, maiúsculas não contam, e as outras formas de escrever o mesmo arquivo (`.env::$DATA`, `\\?\C:\...`, nome curto) caem na mesma regra.

**Sem regra que case**, só perguntam as ferramentas destrutivas (`delete_path`, MCP com `destructiveHint: true`), `pkexec`, instalações fora do projeto (`pip install`, `npm -g`, `cargo install`, `curl | sh`...) e comandos que mexem no `config.json` do próprio siliconflower. O resto roda.

**Administrador:** `sudo`, `su` e `doas` são recusados, porque não há terminal para a senha: o modelo é orientado a usar `pkexec`, que abre a janela de senha do sistema (2 min para digitá-la e, depois de autorizado, até 30 min para o comando terminar). Para liberar, use por exemplo `/permissions allow command:pkexec apt*` (ou `command:sudo *`, se o seu sudo não pede senha). No Windows não há `pkexec`: o modelo mostra o comando para você rodar em um PowerShell de administrador.

**Comandos encadeados** (`;`, `&&`, `||`, `|`, `&`, `$(...)`, crases): `deny` e `ask` valem se qualquer parte casar, e um `allow` com `*` só vale se todas as partes estiverem liberadas: com `command:pkexec apt*`, `pkexec apt update; pkexec id` ainda pergunta.

**Uma chamada `ask`** pergunta `Sim / Não / Esta sessão / Projeto`, e você responde com o número (na tela anterior, a letra também vale): `Esta sessão` aprova aquela ferramenta/alvo pelo resto da sessão, `Projeto` grava uma regra em `permissions.allow` no `config.json` (comando exato para shell, nome da ferramenta nos demais). Sem terminal interativo (`run` em pipe, `siliconflower mcp`), `ask` vira recusa com instrução para liberar no config. Subagentes herdam as mesmas regras e, sem terminal, também tratam `ask` como recusa.

**Hooks que bloqueiam:** `preTool`, `onCommand` e `onPromptSubmit`. Sair com código diferente de zero **bloqueia** e a saída (stdout/stderr) vira o motivo devolvido ao modelo (ou mostrado ao usuário, no `onPromptSubmit`); imprimir uma linha `block: <motivo>` (ou `bloquear: <motivo>`) bloqueia mesmo com saída 0. `onPromptSubmit` roda antes de a mensagem ir ao modelo (CLI e `run`, não em subagentes), recebe `SILICONFLOWER_PROMPT` e, bloqueando, não gasta turno. `postTool` e `onEdit` não bloqueiam (a ação já aconteceu); a saída do `onEdit` continua sendo anexada ao resultado. `onCompact` roda depois de cada compactação (semântica ou determinística, inclusive `/compact`) com `SILICONFLOWER_COMPACT_MODE` (`semantic`/`deterministic`) e `SILICONFLOWER_DROPPED_MESSAGES`; `onTurnEnd` roda no fim do turno com `SILICONFLOWER_TURN_STATUS` (`completed`, `error`, `cancelled` ou `limit`), também sem bloquear.

Na CLI interativa, `/permissions` lista as regras efetivas mostrando a origem (config, agente ativo ou aprovações "Esta sessão") e a precedência `deny > allow > ask`, com o resumo do padrão inteligente. `/permissions allow|ask|deny <regra>` valida a sintaxe (formatos da tabela acima), grava em `permissions` no `config.json` — o mesmo efeito de editar o config à mão — e vale já na próxima ferramenta. `/permissions remove <regra>` tira a regra e `/permissions reset` limpa só as aprovações "Esta sessão".

**Pular todas as confirmações** (inclusive em subagentes): `--bypass-permissions` (ou `SILICONFLOWER_BYPASS_PERMISSIONS=1`), `bypassPermissions: true` no `config.json` ou `/permissions bypass [on|off|save [on|off]]` — quando ativo, a barra de status mostra `Permissões: desligadas` (na tela anterior, `Bypass: ON`).

`/hooks` lista os hooks efetivos dos nove eventos com origem (`config.json` tem prioridade sobre o `hooks.json` do workspace/global), marca `preTool`/`onCommand`/`onPromptSubmit` como capazes de bloquear e avisa quando há um `hooks.json` dentro do repositório (ignorado).

### /undo e /diff

Antes de cada turno, a CLI captura a árvore de trabalho como um objeto Git (`GIT_INDEX_FILE` temporário + `git write-tree`), incluindo arquivos não rastreados que não estejam no `.gitignore`. O índice real, o HEAD, as branches e o stash não são tocados, então `git status` continua como você deixou. `/diff` mostra o diff unificado colorido acumulado da sessão (do estado anterior ao primeiro turno até agora; sem turnos ainda, compara com o HEAD). `/undo` restaura os arquivos do último turno — remove os criados, recupera modificados e apagados e os modos — e tira o turno do histórico e da tela; chamadas repetidas desfazem os turnos anteriores. Fora de um repositório Git os dois avisam que não há snapshot. Se o git falhar ao capturar um turno (ex.: um repositório dentro do projeto ainda sem commit), o `/undo` dele avisa e não altera nada. Com um subagente trabalhando em background, o `/undo` recusa: espere ou encerre com `/tasks stop <id>`. Os snapshots vivem na memória da sessão (não são gravados em disco).

Se algum arquivo mudou depois do fim do turno, por você ou por outro programa, o `/undo` lista o que mudou e só age quando repetido: a restauração leva essas mudanças junto. Ele não cobre arquivos ignorados pelo Git nem o que está dentro de submódulos, worktrees e outros repositórios na pasta do projeto: esses ficam como estão.

A conversa é gravada durante o turno. Se o programa for encerrado no meio, `--continue` ou `/resume` mostram o turno como interrompido, com os passos que terminaram. O `/undo` desse turno também desfaria o que você mudou depois da queda, por isso lista os arquivos e só age quando repetido.

### Limites por resposta

Não há um teto fixo, mas três orçamentos por resposta:

| Campo | Mede | Padrão |
| :--- | :--- | :--- |
| `askAfterSteps` | passos de ferramentas | 150 |
| `askAfterTokens` | custo de todos os pedidos ao modelo somados | 8 milhões |
| `askAfterMinutes` | tempo, conferido entre os passos | 60 |

O custo em `askAfterTokens` é ponderado: a saída conta inteira, a entrada conta 0,1 e a entrada que veio do cache, 0,025. `"tokenWeights": { "prefill": 1, "cacheHit": 1 }` volta à soma bruta.

Quando um acaba, a interface pergunta se deve continuar, e o orçamento recomeça dali; `0` desliga cada um. Sem ninguém para perguntar (subagentes, `run` sem terminal, MCP), o modelo é avisado quando faltam 10% e, se chegar ao fim, a resposta termina com um resumo escrito sem ferramentas: o que foi feito, o que descobriu, o que falta e o próximo passo.

### Custo em dinheiro (`/cost` e `prices`)

`prices` no `config.json` associa cada modelo (ou prefixo) ao preço em moeda por 1 milhão de tokens:

```json
{
  "prices": {
    "qwen4-max": { "input": 0.27, "output": 1.1, "cacheHit": 0.07, "currency": "USD" },
    "qwen3.8-max": { "input": 1.5, "output": 4.5, "cacheHit": 0.3 }
  }
}
```

- O casamento usa o nome exato, depois um prefixo do nome (`deepseek-ai/...` casa com `deepseek`, `qwen3.8` casa com `qwen3.8-max-0902`) e, por último, o id do catálogo (`modelSpec`); em empate vence a chave mais específica (mais longa). O prefixo do nome vence o id do catálogo para um id genérico não cobrar de um modelo o preço de outro. Sem `cacheHit`, os tokens lidos do cache são cobrados pelo preço de entrada; `cacheWrite` é o preço dos tokens gravados no cache e, sem ele, também vale o da entrada; sem `currency`, considera-se `USD`.
- `/cost` mostra os tokens de entrada, cache e saída e o custo do turno e da sessão em moeda; se o modelo atual não tiver preço, mostra os tokens e um exemplo de configuração. Nada é consultado na rede: você é a fonte dos preços.
- `run --json` ganha `turnCostMoney`, `sessionCost` e `currency` quando há preço, mantendo `turnTokens`/`turnCost`/`cachedTokens` como estão.

### MCP, hooks, skills e projetos

- **MCP:** um servidor sobe por stdio (`command`) ou é acessado por HTTP/SSE (`url`, com `headers` opcionais e `transport: "sse"` quando for o transporte legado; `oauth` aceita `accessToken` ou `tokenUrl`/`clientId`/`clientSecret`/`scope` para `client_credentials`). As ferramentas aparecem para o modelo como `mcp_<servidor>_<ferramenta>_<hash>`; se ele esquecer o `_<hash>` e só uma ferramenta tiver aquele nome, ela é usada mesmo assim. Um servidor que caiu é reconectado na chamada seguinte, e `/mcp` mostra o motivo enquanto ele está sem conexão. Ferramentas MCP com `annotations.readOnlyHint: true` (e sem `destructiveHint`) rodam em paralelo quando o modelo pede várias no mesmo passo. No `siliconflower mcp`, as conexões MCP ficam quentes num `WorkspaceRuntime` e são reaproveitadas entre os `ask` do mesmo projeto; um servidor que falhou é tentado de novo a cada `ask`.
  - **Campos opcionais por servidor:** `enabled: false` desliga sem apagar; `timeoutMs` é o tempo de cada chamada (padrão 300000, de 5 s a 30 min); `cwd` é a pasta em que um servidor stdio roda; `roots` troca as pastas anunciadas a ele (padrão: a raiz do projeto); `allowedTools` e `disabledTools` escolhem as ferramentas; `eager` e `sampling` estão explicados abaixo.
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
  - **Edição segura:** o agente guarda a impressão digital (`mtime`/hash) dos arquivos que leu ou escreveu e recusa editar um arquivo modificado externamente (ou por um subagente) até que ele o leia de novo; `edit_file`, `apply_patch` e `write_file` (em sobrescrita) devolvem um mini-diff unificado compacto, exibido colorido na CLI com números de linha e corte para diffs longos.
  - **`repo_map`:** também extrai símbolos de C/C++ (`.c`, `.h`, `.cc`, `.cpp`, `.hpp`).
- **Agentes customizáveis:** arquivos Markdown em `~/.siliconflower/agents/*.md` e `<projeto>/.siliconflower/agents/*.md` (o do projeto sobrescreve o do usuário com o mesmo nome). O YAML frontmatter opcional aceita `name`, `description`, `model`, `reasoning`, `mode`, `permissions-allow`, `permissions-ask`, `permissions-deny` (listas separadas por vírgula) e `mcp` (nomes dos servidores MCP visíveis ao agente); o corpo do arquivo vira a persona no prompt de sistema. `/agent` lista os agentes, `/agent <nome>` aplica prompt, modelo, raciocínio, modo, regras de permissão mescladas às da config (as do agente primeiro, precedência sempre `deny` > `allow` > `ask`) e o filtro de servidores MCP, e `/agent off` restaura a persona e os valores anteriores. Os agentes também podem ser delegados como subagentes: `run_task` aceita `agent: "<nome>"` (mutuamente exclusivo com `role`), aplicando no subagente o prompt, o modelo, o raciocínio, o modo (`mode: plano` continua somente leitura), as permissões mescladas e o filtro de MCP do agente; o prompt de sistema e a descrição do `run_task` listam os agentes disponíveis, e `/tasks` mostra o agente da sessão de subagente.
- **Comandos `/` customizados:** arquivos Markdown em `~/.siliconflower/commands/*.md` e `<projeto>/.siliconflower/commands/*.md` (o do projeto sobrescreve o do usuário). O nome é o do arquivo (`[a-z0-9-]`), o frontmatter opcional aceita `description` e o corpo é o prompt (até 20 mil caracteres). `/nome [argumentos]` vira uma mensagem de usuário expandindo `$ARGUMENTS` (sem o placeholder, os argumentos são anexados ao final); nomes inválidos, corpo vazio e colisão com um comando fixo são ignorados com aviso no log. `/commands` lista os comandos carregados com origem (usuário/projeto) e descrição; `/help` ganha a seção "Comandos do usuário" e o autocomplete do prompt inclui esses comandos.
- **Acabamento do terminal:** enquanto uma ferramenta roda, `execute_command` mostra as últimas linhas da saída abaixo dela e servidores MCP enviam `notifications/progress` para a mesma área; ao terminar, fica só a linha da ferramenta; `/detalhes` mostra tudo.
- **Projeto:** uma pasta com `SILICONFLOWER.md` ou `AGENTS.md` vira projeto; o arquivo traz suas instruções e liga a memória do projeto, guardada fora do repositório. `siliconflower init` cria o `SILICONFLOWER.md` na pasta atual. Sem esse arquivo na pasta ou acima dela, a memória de projeto fica desligada.
- **Git worktrees:** ficam em `<repo>/.worktrees/<branch>`, sem mexer na sua área de trabalho. `run_task` aceita `cwd` (por exemplo, o caminho do worktree) para o subagente trabalhar isolado de verdade, e as mensagens seguintes a ele continuam lá. `exit_worktree` recusa remover o worktree atual, um com tarefa em background rodando nele e um que tenha outro worktree dentro.
- **Tarefas em background:** quando um comando ou subagente em background termina sozinho, o agente é avisado automaticamente para continuar o trabalho (na CLI, o aviso vira um novo turno; com o turno em andamento, entra no próximo passo). Se o agente precisa do resultado para seguir, ele espera com `manage_background_task` (`wait`), sem gastar passos; uma mensagem sua encerra a espera. No `siliconflower run` e no `ask` do MCP, o que ainda roda quando a resposta sai é encerrado, e o `run` avisa no stderr. Na CLI, `/tasks` lista as tarefas e sessões de subagente da sessão (id, tipo, status, tempo decorrido e comando/descrição), `/tasks <id>` mostra o detalhe (comando, cwd, descrição e últimas linhas de saída disponíveis) e `/tasks stop <id>` ou `/tasks stop all` encerra pelos mesmos caminhos de `manage_background_task` (`BackgroundTasks.kill`/`killAll`, com a árvore de processos inteira via `src/shell.ts`), sem interferir no aviso automático de tarefa concluída.

### Mídia e anexos

`read_media`, `-a/--attach` e `attachments` do `ask` (servidor MCP) aceitam até 4 arquivos por pedido, de até 7 MB cada (a Alibaba limita o Base64 a 10 MB), conforme o modelo:

- **Imagem** (JPEG, PNG, GIF, WebP, BMP): todos, menos os modelos só de texto (`glm-5.2`, `glm-5.3`, `qwen3.7-max`, `deepseek-v4-pro` e `deepseek-v4-flash-0731`). Neles, qualquer mídia é recusada com a sugestão de um modelo com visão.
- **Vídeo** (MP4, MOV, AVI, WMV): `qwen4-*`, `qwen3.8-*`, `qwen3.7-plus`, `qwen3.6-flash`, `glm-5.4` e `auto`.
- **Áudio**: não é enviado a nenhum modelo; o arquivo é recusado com um aviso.
- **PDF**: não é suportado pela API.

Um pedido que o provedor recuse por causa do arquivo (400/413/415/422) passa por `rejectMedia`, que troca o anexo por uma nota e repete o pedido; as conversas salvas guardam só o caminho.

Como cada modelo é tratado em detalhe: [ARCHITECTURE.md](ARCHITECTURE.md#provedores-e-raciocínio).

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
  - se a resposta foi cortada (a conexão caiu ou a saída atingiu o limite), `ok` é `false`, `error` diz o motivo e `text` traz a parte que chegou;
  - um erro antes da resposta (opção desconhecida, configuração ausente, anexo que não existe) também sai em JSON, com `ok: false` e o motivo em `error`; sem configuração, o assistente não abre.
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
| `ask` | Manda uma tarefa ou pergunta e espera a resposta final. Argumentos: `message`; opcionais `cwd` (pasta do projeto, padrão: a pasta onde o cliente iniciou o servidor), `conversation_id` ou `continue` (continuar uma conversa), `attachments` (até 4 imagens ou vídeos, conforme o modelo; áudio e PDF não são suportados), `mode`, `model`, `reasoning` e os limites `max_steps`, `max_tokens` e `max_minutes`. A resposta termina com o `conversation_id`, para continuar depois; se parou num limite ou num loop, diz o motivo (`stopped=...`) e que a resposta é um resumo parcial. |
| `list_conversations` | Lista as conversas salvas de um projeto, com o id de cada uma. |
| `read_conversation` | Mostra as últimas mensagens de uma conversa salva. |

- Cada `ask` roda dentro de `cwd`, com a configuração, as skills, os servidores MCP e a memória daquele projeto; as conexões MCP ficam quentes no processo do servidor e são reaproveitadas entre os `ask` do mesmo projeto. As conversas são as mesmas da CLI interativa: o que o Claude pediu aparece em `/conversations`, e você pode continuar dali.
- Enquanto trabalha, cada ferramenta que o agente usa chega ao cliente como notificação de progresso.
- Cancelar a chamada no cliente (Esc no Claude Code) encerra o agente e tudo o que ele iniciou, inclusive comandos em segundo plano. O mesmo vale quando o cliente fecha.
- Não há ninguém para responder perguntas: o agente as põe na resposta final, e o cliente responde com um novo `ask` no mesmo `conversation_id`.
- As opções globais valem como padrão para todos os pedidos: `siliconflower mcp --mode plano` deixa o agente só analisar, a menos que o pedido escolha outro modo. A chave de `--api-key` chega a cada pedido pelo ambiente, não pela linha de comando.
- `--bypass-permissions` ou `SILICONFLOWER_BYPASS_PERMISSIONS=1` desliga as regras de permissão em todos os pedidos; com `0` na variável, elas valem mesmo que a configuração salva as desligue.

> [!CAUTION]
> O cliente ganha o mesmo poder do agente na pasta que escolher, sem confirmação a cada comando. Veja [SECURITY.md](../SECURITY.md#servidor-mcp-siliconflower-mcp).

---

## Diagnóstico

Na CLI interativa, use `/doctor` (ou `/doctor --fix` para corrigir o que der). Ele confere a configuração, faz um pedido mínimo ao provedor (chave, endereço e modelo), mostra como estão os servidores MCP, roda um comando no shell e olha a pasta de dados, o git, os hooks, as conversas salvas e os erros recentes do log. Cada item aparece como certo (✓), aviso (!) ou problema (✕), e os dois últimos trazem o jeito de resolver.

- O `--fix` resolve sozinho o que dá para resolver sem apagar nada: renomeia conversas danificadas para `*.jsonl.danificada` e fecha a pasta de dados para outros usuários (`chmod 700`).
- Rode `/doctor` de novo depois de mexer em algo.
- Para testar só a conexão com o provedor fora da CLI, use `siliconflower doctor` ou o assistente de configuração (`siliconflower config`).

No terminal, `siliconflower doctor` faz as mesmas verificações (com `--fix` e `--offline`, que pula o provedor, a atualização e os servidores MCP) e sai com código `1` quando algo impede o agente de funcionar. A verificação `Atualização` usa o cache de 24 h (ou a API do GitHub quando vence) e é só aviso, nunca falha; `--json` inclui `version.current` e `version.latest`. `--projects <pastas>` confere outras pastas no lugar da atual.

O log fica em `~/.siliconflower/logs/siliconflower.log` (`siliconflower logs --level error`).

## Problemas comuns

- **Copiar ou colar não funciona no Linux:** instale o `xclip`. Para copiar sem ele, segure `Shift` e use o mouse do terminal.
- **A tela abre diferente, sem ocupar o terminal todo:** é a anterior, que entra quando a nova não pode rodar. `siliconflower logs --level error` diz o motivo.
- **O certificado do servidor não é confiável:** acontece em redes que inspecionam HTTPS (comum em empresas). Peça o certificado raiz à equipe de rede e aponte `NODE_EXTRA_CA_CERTS` para o arquivo `.pem` antes de abrir o siliconflower.
- **Proxy:** `HTTP_PROXY`, `HTTPS_PROXY` e `NO_PROXY` valem para todos os pedidos, no formato `http://servidor:porta` (sem `http://` também serve). Com um endereço inválido o programa abre, mas os pedidos falham.
- **HTTP 401:** confira a chave no `config.json` e em `SILICONFLOWER_API_KEY`.
- **HTTP 404:** confira o endereço base (termina em `/apps/anthropic`) e o nome exato do modelo.
- **`config.json` com erro:** a CLI mostra o problema e não mexe no arquivo, para não perder hooks e servidores MCP. Corrija-o num editor ou apague-o para configurar do zero.
- **Hooks pararam depois de atualizar:** `<projeto>/.siliconflower/hooks.json` não roda mais, porque um repositório clonado poderia executar comandos assim. Mova o arquivo para `~/.siliconflower/workspaces/<workspace-id>/hooks.json`; `show_hooks` mostra o caminho exato.
- **MCP não conecta:** a CLI mostra o aviso e as ferramentas nativas continuam. `programa não encontrado` no aviso quer dizer que o agente não acha o `command` (comum com `npx` do nvm, já que os comandos rodam sem carregar `.bashrc`/`.zshrc`): use o caminho completo, por exemplo `"command": "/home/você/.nvm/versions/node/<versão>/bin/node"` com o script do servidor em `args`, ou acerte o `PATH`.
- **Alias ou função do shell não funciona em `execute_command` :** os comandos rodam com `$SHELL -c`, sem carregar `.bashrc`/`.zshrc` (no Windows, no PowerShell sem o `$PROFILE`). Use caminhos completos.
- **Memória de outro projeto, ou nenhuma:** a memória de projeto só existe dentro de uma pasta com `SILICONFLOWER.md`/`AGENTS.md`. Confira com `siliconflower show` (linha `Project`).
- **Comando em background parou ao fechar:** sair da CLI (ou terminar o `run`) encerra as tarefas em background da sessão. O que deve continuar precisa ser iniciado fora do agente (`systemd`, `tmux`, `nohup`; no Windows, o Agendador de Tarefas).
- **Resposta ou arquivo cortado:** o limite de saída segue o catálogo (32768 por padrão; 393216 em DeepSeek V4; 262144 no qwen4 com raciocínio e 131072 sem; 131072 em Qwen3.8/3.7/3.6 e GLM; 16384 se o modelo recusar o valor). O modelo é avisado e pode escrever em partes; num texto cortado, envie `continue`. Se o modelo gastar o limite inteiro pensando, sem escrever nada, o passo é repetido uma vez com menos pensamento (esforço `low`, ou o pensamento desligado quando o modelo permite); se acontecer de novo, baixe o raciocínio (`/reasoning`) ou divida o pedido.
- **A conexão caiu no meio da resposta (`ECONNRESET`):** o passo é repetido até duas vezes, e a interface mostra "a conexão caiu; repetindo". Nenhuma ferramenta roda em dobro, porque elas só executam depois que a resposta termina.
- **O agente não para de chamar ferramentas:** não há limite fixo de passos por mensagem, para tarefas longas irem até o fim. A mesma chamada com o mesmo resultado, ou o mesmo erro de uma ferramenta com argumentos diferentes, leva um aviso ao modelo na 3ª vez, uma instrução para mudar de abordagem na 5ª e para a resposta na 8ª (na CLI, pergunta antes); buscas seguidas sem resultado também são avisadas. Além disso, os [limites por resposta](#limites-por-resposta) fazem a interface perguntar se deve continuar. A qualquer momento, `Esc` encerra a resposta: o que as ferramentas já fizeram fica no histórico.
- **`siliconflower: command not found`:** abra um novo terminal e confira se `~/.local/bin` está no `PATH`.
