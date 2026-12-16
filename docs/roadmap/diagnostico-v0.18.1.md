# Diagnóstico Estrutural do Siliconflower (vs OpenCode, Claude Code, Codex e AGY)

> Auditoria baseada no estado atual do código (`v0.18.1`) em `/home/eli/ia/siliconflower`.

---

## 1. Resposta direta e honesta

### "Ele é só um terminal com comandos que qualquer script Python faria?"
**Não.** Um script Python com loop de `tool_calls` quebra no primeiro uso real pesado. O Siliconflower já resolve problemas de engenharia que muitos agentes open-source negligenciam:

- **Resiliência de provedor e streaming** (`src/llm.ts`, `src/reasoning.ts`): retry com `Retry-After`, reconexão de queda de stream no meio do passo, fallback automático de `max_tokens`/`max_completion_tokens`/`reasoning_effort`, preservação de `reasoning_content` para DeepSeek e Xiaomi MiMo, recuperação de resposta que gastou todo o limite pensando e prevenção de estouro de contexto.
- **Controle de custo e estabilidade de turno** (`src/turn-limits.ts`, `src/context.ts`): `TurnBudget` ponderado por `prefill` vs `cacheHit`, `LoopGuard` contra repetições/erros em ciclo, truncamento de saídas grandes salvando o completo em `~/.siliconflower/outputs/`, compactação protegendo os resultados ainda não vistos do passo atual.
- **Execução de shell cross-platform correta** (`src/shell.ts`, `src/platform.ts`): UTF-8 no PowerShell sem carregar `$PROFILE`, encerramento de árvore inteira de processos (`taskkill /T` no Windows, process groups em Unix) sem deixar órfãos.
- **Segurança acima da média para um agente local** (`SECURITY.md`, `src/gui/server.ts`, `desktop/src/main.ts`): loopback com token de 256 bits trocado por cookie `HttpOnly`/`SameSite=Strict`, validação de `Host`/`Origin`, CSP estrita, zero `innerHTML`, redação de segredos (`knownSecrets`), Electron com `sandbox` + `contextIsolation` + fuses, bloqueio de `hooks.json` vindo de repositório clonado.
- **Persistência limpa** (`src/services/conversations.ts`): gravação atômica por conversa, controle de revisão (`rev`) para duas janelas não sobrescreverem uma à outra, histórico sempre fechado em turnos completos.

### "Então por que ele parece fraco / travado perto do OpenCode, Claude Code, Codex e AGY?"
Porque **~75% do esforço dos últimos meses foi em infraestrutura defensiva, empacotamento desktop e compatibilidade de provedor**, enquanto **a camada que realmente define a inteligência, fluidez e produtividade de um coding agent** ficou parada num estágio inicial.

O diagnóstico não é "só arquitetura" nem "só integração" — são **os dois**:
- **Arquiteturalmente**, o núcleo foi desenhado como *"1 processo = 1 sessão = 1 pasta, 1 loop sequencial de Chat Completions, permissões binárias e compactação por corte de texto"*. Isso cria tetos reais para paralelismo, subagentes, worktrees, multi-sessão, undo/snapshot, multi-provider e UX de desenvolvedor.
- **Em integrações**, o cliente MCP implementou apenas o mínimo (`connect` + `listTools` + `callTool`), não existe integração LSP/diagnósticos pós-edição, a busca é JS puro sem `ripgrep`/`.gitignore` e as skills não seguem o padrão moderno do ecossistema.

---

## 2. Comparativo direto: Siliconflower vs OpenCode vs Claude Code / Codex / AGY

| Dimensão | Siliconflower (`0.18.1`) | OpenCode | Claude Code / Codex / AGY |
| :--- | :--- | :--- | :--- |
| **Topologia do núcleo** | 1 processo por projeto; estado global em singletons (`todo`, `background-tasks`, `subagent`, `process.cwd()`) | Arquitetura Client/Server com instâncias/sessões isoladas por diretório e storage estruturado | Sessões isoladas com sub-sessões, worktrees reais e orquestração multi-agente |
| **Provedores LLM** | Só OpenAI Chat Completions + heurísticas por hostname/nome (`reasoning.ts`); janela default 90K | Multi-provider nativo (Anthropic, OpenAI, Google, Bedrock, locais) + catálogo de modelos/custos/janelas | Adapters nativos (Anthropic prompt cache, Responses API, Gemini nativo) + roteamento por modelo |
| **Execução de tools** | 100% sequencial (`for ... await` em `llm.ts:933`) | Paralela para chamadas independentes | Paralela para leituras/LSP/buscas; serializada onde há escrita |
| **Compactação de contexto** | Corte de strings (120–300 chars) + descarte bruto de mensagens antigas (`context.ts`) | Sumarização semântica via LLM (preserva decisões, estado e plano) | Sumarização semântica estruturada + recuperação sob demanda |
| **MCP (cliente)** | `stdio` + Streamable HTTP básico; sem `instructions`, `annotations`, `roots`, `resources`, `prompts`, `progress`, `list_changed`, `stderr` pipe ou lazy-load; timeout fixo 120 s | MCP completo (local/remoto, OAuth, escopo projeto/global, toggle/controle por agente, `instructions`, permissões) | MCP completo + lazy/deferred tool loading (`ToolSearch` / `call_mcp_tool`), `resources`, `progress`, `roots` |
| **LSP e inteligência de código** | Regex linha a linha em JS (`repomap.ts`: só TS/JS/Py/Go/Rust — **sem C/C++**); zero diagnóstico pós-edição | Cliente LSP nativo embutido multi-linguagem + diagnósticos injetados automaticamente após editar | LSP nativo ou bridge MCP de primeira classe + feedback de diagnósticos no loop de edição |
| **Busca no repositório** | `readdir` + `readFile` em JS (`grep.ts`); ignora `.gitignore`; sem linhas de contexto `-A/-B/-C` | `ripgrep` (`rg`) respeitando `.gitignore`, muito mais rápido e completo | `ripgrep` (`rg`) + glob otimizado + filtros de tipo/contexto |
| **Subagentes** | Sem MCP, `reasoning: "none"` hardcoded (`subagent.ts:237`), polling manual em background | Subagentes/agentes customizáveis com modelo, prompt, ferramentas e permissões próprias | Subagentes com MCP, modelo configurável, workspace/worktree isolado e wakeup reativo |
| **Permissões e Hooks** | Tudo-ou-nada (`plano` bloqueia até `lsp_hover`; `programação` libera tudo); hooks nunca bloqueiam | Regras granulares `allow` / `ask` / `deny` por tool, comando, caminho e MCP | Regras granulares + aprovação por sessão/padrão + hooks bloqueantes/modificadores |
| **Undo / Checkpoints** | Não existe (`editLastMessage` apaga a mensagem mas não desfaz arquivos editados) | Snapshots Git/shadow automáticos por passo (`/undo`, `/redo`, `/diff`) | Checkpoints/revert de arquivos + diff inline |
| **Interface / Fluxo Dev** | GUI web/Electron minimalista (TUI removida em 0.8.0); sem diff viewer, sem `@arquivo`, sem `/comandos`, sem trocar modelo/MCP sem reiniciar | TUI rápida + Web/Desktop; `@arquivo`, `/comandos`, diff viewer, troca instantânea de modelo/agente/MCP | TUI/IDE rica com diffs, slash commands, steering no meio do turno, streaming de comandos |

---

## 3. Os 7 Gargalos Arquiteturais (onde o desenho atual limita o projeto)

### A1. Estado global de processo acoplado a `process.cwd()`
- **Onde está:** `src/todo.ts` (`let currentTodos`), `src/services/background-tasks.ts` (`const backgroundTasks = new Map()`), `src/services/subagent.ts` (`activeSubagentSessions`), `src/tools.ts` (`toAbs` usa `process.cwd()`).
- **Consequência direta:**
  - `siliconflower mcp` (`src/mcp-server.ts:226`) é obrigado a dar `spawn("siliconflower run --json")` a cada `ask`, pagando cold-start e reconectando **todos** os servidores MCP (como `anvil-unix`, `clangd`, `rust-analyzer`) toda vez.
  - `enter_worktree` não consegue dar um `cwd` isolado para uma sessão ou subagente: depende de o modelo lembrar de passar o caminho completo em cada tool.
  - Impossível rodar múltiplas sessões paralelas (ou subagentes isolados) compartilhando o mesmo servidor e os mesmos servidores MCP quentes.

### A2. Loop de execução estritamente sequencial e bloqueante
- **Onde está:** `src/llm.ts:933-970` (`for (const [index, call] of pendingCalls.entries()) { ... await executeTool(...) }`) e `src/session.ts:502` (`if (... || this.state.streaming ...) return;`).
- **Consequência direta:**
  - Mesmo quando o modelo emite 5 leituras (`read_file`, `grep_content`, `lsp_hover`, `lsp_references`) num único turno, elas rodam em série. Com o `anvil-unix`, que já paraleliza chamadas LSP somente-leitura internamente, esse ganho é completamente desperdiçado.
  - O usuário não consegue enviar correção de rota (*steering*) ou enfileirar a próxima instrução enquanto o agente trabalha — só cancelar tudo.
  - Tarefas/subagentes em background não acordam a sessão ao terminar; o modelo precisa gastar turnos fazendo polling em `manage_background_task`.

### A3. Acoplamento ao Chat Completions da OpenAI + falta de catálogo de modelos
- **Onde está:** `src/llm.ts:419`, `src/reasoning.ts`, `src/context.ts:53`.
- **Consequência direta:**
  - Sem suporte nativo à **Anthropic Messages API** (perde prompt caching explícito, thinking blocks nativos e melhores modelos de código sem passar por tradutores de gateway).
  - Sem suporte à **OpenAI Responses API** (cada vez mais necessária para modelos novos da OpenAI/Codex).
  - Janela de contexto chuta **90K** para qualquer modelo que não tenha `deepseek` + `v4|flash` no nome (`src/context.ts:71`), desperdiçando janelas de 200K–1M de Claude, Gemini, GPT-5 e Qwen — ou compactando cedo demais e destruindo o cache de prefixo.
  - Sem roteamento **multi-modelo por papel**: não dá para usar modelo principal forte no chat e modelo rápido/barato para subagentes `research` ou sumarização de contexto.
  - **Bug silencioso de qualidade:** em `src/services/subagent.ts:237`, todos os subagentes rodam com `reasoning: "none"` fixo — até `plan`, `coder` e `verification` perdem capacidade de raciocínio!

### A4. Compactação por truncamento de string em vez de sumarização semântica
- **Onde está:** `src/context.ts:351-463`.
- **Consequência direta:**
  - `compressHistory()` apenas corta resultados antigos para 120–300 caracteres e remove mensagens do início com um aviso genérico.
  - Em tarefas reais de refatoração ou debugging longo (30–80 passos), o agente esquece contratos, causas-raiz já investigadas e arquivos alterados, passando a andar em círculos ou refazer trabalho — justamente onde OpenCode e Claude Code brilham usando sumarização estruturada por LLM.

### A5. Política de segurança "tudo ou nada" e hooks sem poder de controle
- **Onde está:** `src/tool-policy.ts:30-42`, `src/core/hooks.ts:126-169`, `src/tools.ts:1103-1147`.
- **Consequência direta:**
  - Modo `plano` bloqueia qualquer MCP (mesmo `lsp_*` somente-leitura).
  - Modos `programação` e `sistema` dão cheque em branco para `execute_command`, `delete_path` e qualquer MCP destrutivo sem confirmação real em código (só pedindo educadamente no prompt do sistema).
  - Hooks `preTool` e `onCommand` não podem bloquear uma ação (retornando código de saída != 0 ou decisão JSON) nem injetar contexto de volta no modelo — apenas logam erro e deixam a ferramenta rodar.

### A6. Falta de snapshots/undo e rastreamento de alterações no workspace
- **Onde está:** `src/session.ts:510-537`, `src/tools.ts:223-334`, `src/services/smart-edit.ts`.
- **Consequência direta:**
  - Editar a última mensagem descarta a conversa mas deixa os arquivos sujos no disco.
  - `edit_file` / `write_file` / `apply_patch` não verificam se o arquivo foi lido antes ou modificado externamente desde a última leitura (stale-file protection), nem devolvem o diff aplicado.
  - Não existe um `/undo` seguro por turno (como o snapshot Git/shadow do OpenCode), o que tira a confiança do usuário ao deixar o agente editar vários arquivos.

### A7. Camada de interface (GUI/CLI) sem as primitivas essenciais de um coding agent
- **Onde está:** `src/index.tsx:32`, `src/gui/server.ts`, `src/gui/client/app.js`.
- **Consequência direta:**
  - Sem TUI interativa para quem vive no terminal (público principal do OpenCode).
  - Na GUI atual: sem visualizador de diffs por edição, sem `@arquivo` para injetar contexto rápido, sem `/comandos` (`/compact`, `/diff`, `/undo`, `/mcp`, `/model`), sem streaming de stdout/stderr durante `execute_command`, sem painel de MCP/ferramentas e sem troca de modelo/config em runtime (hoje exige reiniciar o processo inteiro do projeto em `desktop/src/main.ts:199`).

---

## 4. Os 5 Gargalos de Integração (ecossistema MCP, LSP, buscas e skills)

### I1. Cliente MCP incompleto — especialmente penalizando o `anvil-unix`
1. **`client.getInstructions()` ignorado** (`src/mcp.ts:126-161`): descarta o manual compacto que servidores como o `anvil-unix` entregam no handshake.
2. **`tool.annotations` ignoradas** (`src/mcp.ts:143-149`): sem `readOnlyHint`/`destructiveHint`, não dá para distinguir `lsp_hover` de `run_program` ou `lsp_rename`.
3. **Subagentes isolados do MCP** (`src/services/subagent.ts:111-122`): `research`, `verification`, `plan` e `coder` não recebem `McpManager`.
4. **Timeout fixo de 120 s e zero `notifications/progress`** (`src/mcp.ts:22`, `src/mcp.ts:210-214`): quebra `rust_cargo` e `cc_build` (padrão 180 s no `anvil-unix`), não envia `progressToken` nem usa `resetTimeoutOnProgress: true`.
5. **Faltam primitivas da spec MCP** (`src/mcp.ts:128-131`): `roots` (`roots/list`), `resources` (`anvil://skills/*`), `prompts`, `notifications/tools/list_changed`, `structuredContent` e encaminhamento de mídia (`image`/`audio`) para `ToolResult.media`.
6. **`stderr` de servidores stdio perdido** (`src/mcp.ts:119-123`): falta `stderr: "pipe"` para gravar diagnóstico no log e mostrar na UI quando um servidor falha.
7. **Tool bloat + nomes com hash + atrito no `LoopGuard`**:
   - Todos os schemas MCP vão inteiros em toda requisição (`src/llm.ts:421`), corroendo o orçamento de 90K;
   - `mcp_<server>_<tool>_<hash8>` confunde o modelo frente às docs/skills que usam o nome curto (`lsp_diagnostics`);
   - `LoopGuard` (`src/turn-limits.ts:181-277`) marca como loop repetir `lsp_diagnostics` enquanto `rust-analyzer`/`clangd` retorna `indexing`/`complete: false`.
8. **Configuração só global**: sem `.mcp.json` por projeto (com aprovação explícita), sem `timeout`/`cwd`/`enabled`/`disabledTools` por servidor, sem `${ENV_VAR}`, sem OAuth/SSE e sem restart/toggle em runtime.

### I2. Ausência de LSP nativo e de diagnósticos automáticos pós-edição
- Hoje, editar um arquivo com `edit_file`/`write_file`/`apply_patch` retorna apenas `"Editado: caminho"`.
- Em agentes de ponta, cada edição dispara uma checagem leve de diagnósticos (LSP nativo ou ponte para `lsp_diagnostics` do MCP quando presente) e **anexa os erros novos direto na resposta da edição**, corrigindo erros de tipo/sintaxe em 1 passo em vez de 4–6 passos.
- Além disso, `src/services/repomap.ts:20` nem inclui `.c`, `.h`, `.cc`, `.cpp`, `.hpp` e depende de regex simples que não entende métodos, templates, macros nem referências semânticas.

### I3. Busca em arquivo lenta e cega ao `.gitignore`
- `src/grep.ts` lê arquivo por arquivo em JS puro, usando apenas uma lista fixa `IGNORED_SOURCE_DIRS` e ignorando `.gitignore` (em projetos C++/Rust/CMake com `build-san/`, `target/`, artefatos gerados, etc., ou polui resultados ou fica lento).
- Falta backend `ripgrep` (`rg`) com fallback para a implementação atual em JS, mais opções de linhas de contexto (`-A/-B/-C`), `filesOnly` e `caseSensitive`.

### I4. Skills fora do padrão multi-agente atual
- `src/skills.ts:143-194` lê apenas arquivos planos `~/.siliconflower/skills/*.md`, extraindo só o primeiro `# Título`.
- Não suporta:
  - diretórios `<nome>/SKILL.md` com frontmatter YAML (`name`, `description`) — padrão usado hoje por Antigravity, Claude Code, Codex e OpenCode;
  - skills locais do projeto (`.agents/skills/`, `.siliconflower/skills/`);
  - skills expostas via MCP Resources (`anvil://skills/*`).

### I5. Extensibilidade travada em 3 modos fixos
- `programação`, `sistema` e `plano` são hardcoded em `src/modes.ts`.
- O OpenCode permite definir agentes/modos em Markdown/JSON (cada um com prompt, modelo, temperatura/reasoning, lista de tools e política de permissão) — o que resolve tanto o caso de uso "Dev C++/Rust com Anvil" quanto "Revisor read-only" sem precisar mexer no código-fonte.

---

## 5. Veredito: o que preservar vs o que evoluir

**NÃO reescreva o Siliconflower do zero.** Os fundamentos difíceis de acertar — segurança da GUI/Electron, `shell.ts` cross-platform, redação de segredos, `TurnBudget`, `ConversationStore` atômico e suíte de testes — já estão prontos e muito bem feitos.

O que separa o Siliconflower de ser uma alternativa real ao OpenCode hoje são **6 mudanças estruturais organizadas em fases incrementais**, descritas no plano em [roadmap](./README.md).
