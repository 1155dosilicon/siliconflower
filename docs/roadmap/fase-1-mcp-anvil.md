# Especificação Técnica — Fase 1: MCP e `anvil-unix` de 1ª Classe

> Segundo PR do plano final ([roadmap](./README.md)) — executável imediatamente após a Fase 0 (CLI rollback) ou em paralelo.
> Objetivo: resolver todos os gargalos imediatos que hoje fazem servidores MCP ricos como o `anvil-unix` funcionarem mal ou pela metade no Siliconflower, mantendo mudanças cirúrgicas, retrocompatíveis e com CI verde em Linux e Windows.

---

## 1. Alterações por arquivo

### 1.1 `src/types.ts`
- Expandir `McpServerConfig`:
  ```ts
  export interface McpServerConfig {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
    /** Streamable HTTP endpoint, e.g. https://exemplo.com/mcp. */
    url?: string;
    headers?: Record<string, string>;
    /** Timeout por chamada de ferramenta em ms (padrão: 300_000; mínimo 5_000, máximo 1_800_000). */
    timeoutMs?: number;
    /** Permite desativar um servidor sem apagá-lo do config.json. Padrão: true. */
    enabled?: boolean;
  }
  ```
- Expandir `McpTool`:
  ```ts
  export interface McpToolAnnotations {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  }

  export interface McpTool {
    server: string;
    name: string;
    originalName?: string;
    description?: string;
    inputSchema: Record<string, unknown>;
    annotations?: McpToolAnnotations;
  }
  ```

### 1.2 `src/mcp.ts`
1. **Timeout padrão + por servidor**:
   - Subir `MCP_CALL_TIMEOUT_MS` padrão de `120_000` para `300_000` (5 min — cobre `rust_cargo` e `cc_build` de 180 s com folga) e respeitar `server.config.timeoutMs` com clamp `[5_000, 1_800_000]`.
   - Ignorar servidores com `cfg.enabled === false` em `connectAll()`.
2. **`stderr: "pipe"` e `cwd` no `StdioClientTransport`**:
   - Passar `stderr: "pipe"` e `cwd: cfg.cwd` ao `StdioClientTransport`.
   - Ler `transport.stderr` em um buffer circular pequeno (últimas 30 linhas / 4 KB) por servidor e registrar no `logger.ts` (`[MCP:${name} stderr] ...`).
   - Em falha de `connect()`, incluir o tail do `stderr` (redigido) na mensagem de erro.
   - Expor `serverLogs(name)` para o comando `/mcp` da CLI.
3. **Capturar `instructions` no handshake**:
   - Após `client.connect(transport)`, ler `client.getInstructions?.()` e armazenar `instructions?: string` em `ConnectedServer`.
   - Expor `serverInstructions(): { server: string; instructions: string }[]` no `McpManager` (truncando cada servidor a 4.000 chars para não inflar o prompt).
4. **Preservar `annotations` no `listTools()`**:
   - Mapear `t.annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`) em `McpTool.annotations`.
5. **Suporte a `progressToken`, `resetTimeoutOnProgress`, `structuredContent` e mídia no `callTool()`**:
   - Assinatura estendida:
     ```ts
     callTool(
       name: string,
       args: Record<string, unknown>,
       opts?: { signal?: AbortSignal; onProgress?: (progress: { progress: number; total?: number; message?: string }) => void }
     ): Promise<ToolResult>
     ```
   - Passar `resetTimeoutOnProgress: true` e `onprogress` nas opções do `s.client.callTool(...)` do SDK `@modelcontextprotocol/sdk`.
   - Se `res.content` vier vazio mas `res.structuredContent !== undefined`, serializar `JSON.stringify(res.structuredContent, null, 2)`.
   - Para blocos `{ type: "image", data, mimeType }` dentro de `res.content`, converter em `MediaAttachment` (respeitando `MAX_MEDIA_BYTES` e tipos suportados de `services/media.ts`) em vez de descartar tudo como texto de omissão; só omitir se exceder o limite ou for formato não suportado.
6. **Melhorar `resolveMcpToolName()`**:
   - Ordem de resolução:
     1. match exato (`t.name === name`);
     2. match sem hash (`withoutHash(t.name) === name`), se único;
     3. match por `originalName` (`t.originalName === name`), **se único** e não colidir com ferramenta nativa — resolve o caso em que o modelo lê `lsp_diagnostics` ou `rust_cargo` nas skills/instructions e chama o nome curto.

### 1.3 `src/tool-policy.ts`
- Permitir ferramentas MCP marcadas com `readOnlyHint === true` no modo `plano`:
  ```ts
  export function isToolAllowedInMode(
    mode: Mode,
    name: string,
    args: Record<string, unknown> = {},
    tool?: Pick<McpTool, "server" | "annotations">
  ): boolean
  ```
- Quando `mode === "plano"`:
  - se `tool && tool.server !== "builtin" && tool.server !== "skill"`, permitir **somente se** `tool.annotations?.readOnlyHint === true` e `tool.annotations?.destructiveHint !== true`.
- Atualizar `hasReadOnlyUse(name, tool)` com a mesma regra para filtrar schemas enviados no modo `plano` e nos subagentes `research`/`plan`.
- Atualizar `SECURITY.md` e `docs/ARCHITECTURE.md` documentando essa garantia.

### 1.4 `src/modes.ts`
- Adicionar parâmetro opcional `mcpInstructions?: { server: string; instructions: string }[]` em `contextSections()`, `buildSystemPrompt()` e `buildSubagentPrompt()`.
- Renderizar seção `# Servidores MCP conectados` com instruções delimitadas (`<instrucoes_mcp server="anvil">...</instrucoes_mcp>`), logo antes de `# Ambiente` (preservando o prefixo estável para prompt cache).
- Ajustar `TOOL_RULES` em `src/modes.ts:34-37`:
  - *"Quando houver servidores MCP conectados (ex.: ferramentas LSP, build, teste ou debug), prefira-os às buscas por regex ou comandos manuais de shell conforme as instruções do servidor."*
- Ajustar texto de `MODE_FOCUS.plano` para refletir que apenas ferramentas MCP de escrita/execução ficam bloqueadas (leitura/LSP permitidas).

### 1.5 `src/session.ts`
- Passar `this.mcp?.serverInstructions()` ao `buildSystemPrompt(...)`.
- Em `allTools()`: no modo `plano`, filtrar para só incluir ferramentas com `hasReadOnlyUse(t.name, t)`.
- Em `executeTool()`:
  - resolver `mcpTool` antes da checagem de `isToolAllowedInMode(mode, name, args, mcpTool)`;
  - passar `mcp: this.mcp` e `reasoning: this.state.reasoning` no `ToolContext` de `runBuiltin(...)`;
  - passar `onProgress` ao `this.mcp.callTool(...)` atualizando `this.patch({ status: ... })` com a mensagem de progresso (exibida ao vivo na CLI).

### 1.6 `src/services/subagent.ts` e `src/tools.ts`
- Estender `ToolContext`, `SubagentOptions` e `SubagentSession` com `mcp?: McpManager | null` e `reasoning?: ReasoningLevel`.
- Em `subagentTools(role, mcp)`:
  - incluir `mcp?.allTools() ?? []`;
  - se `READ_ONLY_ROLES.has(role)`, filtrar por `hasReadOnlyUse(t.name, t)`.
- Em `runSubagentExecution()`:
  - passar `mcp?.serverInstructions()` para `buildSubagentSystemPrompt()`;
  - despachar chamadas MCP via `mcp.callTool(...)` (respeitando `preTool`/`postTool` hooks);
  - substituir `reasoning: "none"` hardcoded (`src/services/subagent.ts:237`) por política por papel (`research` -> `"low"` se suportado ou herdar; `plan`/`coder`/`verification`/`general` -> herdar `opts.reasoning ?? opts.config.reasoning`).
- Atualizar descrição da ferramenta `run_task` em `src/tools.ts:385` (remover *"nem usa MCP"*).

### 1.7 `src/turn-limits.ts`
- Criar helper `isPendingAsyncResult(result: string): boolean`:
  - detecta respostas típicas de LSP indexando (`"indexing": true`, `"complete": false`, `"status": "indexing"`).
- Em `LoopGuard.observe()`:
  - quando `isPendingAsyncResult(result)` for verdadeiro, aplicar limiares mais tolerantes (aviso na 6ª, correção na 10ª, parada na 15ª) com mensagem específica para indexação em andamento.

---

## 2. Plano de testes (obrigatório antes de fechar a Fase 1)

- **`tests/mcp.test.ts`**:
  - captura de `instructions` no handshake e truncamento por servidor;
  - preservação de `annotations` (`readOnlyHint`, `destructiveHint`);
  - `resolveMcpToolName` com `originalName` único vs ambíguo vs colisão com builtin;
  - `callTool` com `structuredContent` sem `content`, bloco `image` convertido em `media`, `timeoutMs` customizado e `onProgress`;
  - captura de `stderr` no erro de conexão e respeito a `enabled: false`.
- **`tests/tool-policy.test.ts`**:
  - modo `plano` permite MCP com `readOnlyHint: true`, bloqueia MCP sem annotations ou com `destructiveHint: true`.
- **`tests/subagent.test.ts`**:
  - subagente `research` enxerga MCP `readOnlyHint: true` e bloqueia mutantes;
  - subagente `coder`/`verification` consegue executar MCP;
  - subagente herda/aplica `reasoning` em vez de travar em `"none"`.
- **`tests/turn-limits.test.ts`**:
  - `LoopGuard` tolera `indexing: true` / `complete: false` sem falso positivo na 3ª chamada.
- **`tests/docs-sync.test.ts` + `CHANGELOG.md` + `docs/ARCHITECTURE.md` + `SECURITY.md`**.

---

## 3. Verificação final da Fase 1

```bash
bun run typecheck
bun test
bun run build
```
