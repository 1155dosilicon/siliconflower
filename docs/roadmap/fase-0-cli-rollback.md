# Especificação Técnica — Fase 0: Rollback para CLI Interativa (Estilo `preview.png`)

> Primeiro PR do plano final ([roadmap](./README.md)).
> Objetivo: remover `desktop/` e `src/gui/` (~3.875 linhas + Electron + empacotadores) e recolocar uma **CLI interativa de primeira classe no visual exato do `preview.png`**, feita em **ANSI puro (sem Ink/React)** sobre o `AgentSession` atual.

---

## 1. Por que ANSI puro em vez de ressuscitar Ink/React (`v0.7.0`)

Na `v0.7.0`, a interface usava `react` + `ink` + `ink-text-input` + `chalk` + `@xterm/headless` + shim de `react-devtools-core` no `build.ts`. Trazer React/Ink de volta reintroduziria:
- problemas de bundling no `bun build --compile`;
- bugs de re-renderização e resize no Windows PowerShell/conhost;
- dependência pesada para desenhar algo que é essencialmente um **stream contínuo + linha de entrada + barra de status**.

Com **ANSI puro** (`src/cli/`):
- **Zero dependências novas** (nem `chalk`, nem `react`, nem `ink`);
- **Scrollback nativo 100% preservado** (seleção/cópia com mouse, tmux, SSH, Linux, Windows Terminal e PowerShell);
- **Mesma identidade visual do `preview.png`**:
  - banner `SILICONFLOWER` em magenta (restaurando `src/ascii.ts` do `v0.7.0`, responsivo para wide/stacked/compact);
  - `voce>` (ciano negrito) e `ia>` (verde negrito);
  - Markdown colorido no terminal (títulos em azul, código inline/caminhos em amarelo, negrito, listas com marcadores, blocos de código com borda/destaque, citações, tabelas simples);
  - `thinking:` em cinza itálico discreto (colapsável/configurável);
  - cartões compactos de ferramenta (`🔨 read_file src/mcp.ts` → `✓` / `✗ erro`);
  - área de prompt no rodapé com divisórias `───`, `> digite para a LLM...` e status bar colorida:
    `Model: ...  Reasoning: ...  Mode: ...  Tools: ...  Skills: ...  Tokens: ...`

---

## 2. Arquitetura da nova CLI (`src/cli/`)

Toda a lógica de conversa continua 100% em `src/session.ts` (`AgentSession`). A CLI é apenas um front end fino:

### 2.1 `src/ascii.ts` (restaurado do `v0.7.0`)
- Exporta `renderLogo(columns)` retornando `{ art, color }` com variantes `WIDE` (~100 cols), `STACKED` (~51 cols) e `COMPACT` (`SILICONFLOWER`).

### 2.2 `src/cli/ansi.ts`
- Helpers leves de escape ANSI com respeito a `NO_COLOR` e `isTTY`:
  - cores (`magenta`, `cyan`, `green`, `blue`, `yellow`, `red`, `gray`, `dim`, `bold`, `italic`, `reset`);
  - controle de linha (`clearLine`, `cursorUp`, `hideCursor`, `showCursor`, largura segura de string sem contar códigos ANSI).

### 2.3 `src/cli/markdown.ts`
- Renderizador de Markdown para ANSI (streaming-friendly por bloco/linha):
  - cabeçalhos `#`/`##`/`###` em azul negrito;
  - listas `-`/`*`/`1.` com bullet `•` colorido;
  - inline: `**negrito**`, `` `código` `` em amarelo, `_itálico_`, links `[texto](url)`;
  - blocos ```` ```lang ```` com barra de linguagem discreta e destaque básico;
  - linhas horizontais `---` em cinza.

### 2.4 `src/cli/prompt.ts`
- Entrada interativa em modo `raw` (com fallback limpo para `readline` se não for TTY):
  - desenha as divisórias `───`, a linha `> ` com placeholder dim (`digite para a LLM...`) e a barra de status abaixo;
  - histórico de comandos com ↑/↓, navegação ←/→, Home/End, Ctrl+A/E/U/W, colagem multi-linha (`bracketed paste` ou `Shift+Enter`/`Alt+Enter`);
  - atalhos dedicados no prompt vazio:
    - `Shift+Tab` → cicla `Mode` (`PROG` / `SISTEMA` / `PLANO`);
    - `Ctrl+T` → cicla `Reasoning`;
    - `Ctrl+C` (vazio, 2x ou `Ctrl+D`) → sai limpo; durante turno → chama `session.cancel()`;
    - `Esc` durante turno → chama `session.cancel()`.
  - limpeza limpa das linhas da caixa de prompt antes de imprimir a mensagem enviada (`voce>`) para manter o histórico no terminal limpo sem lixo visual.

### 2.5 `src/cli/commands.ts`
- Slash commands locais (executados sem gastar tokens):
  - `/help` — mostra atalhos e comandos;
  - `/mode [prog|sistema|plano]` — alterna modo;
  - `/reasoning [none|low|medium|high|max|ultra]` — alterna pensamento;
  - `/new` — inicia conversa limpa;
  - `/conversations` / `/resume [id|número]` — lista e reabre conversas salvas do projeto;
  - `/mcp` — mostra servidores MCP conectados, número de ferramentas e falhas (`session.mcpStatus()`);
  - `/skills` — lista skills carregadas;
  - `/doctor [--fix]` — roda `runDoctor` usando a sessão atual (sem subir MCPs em dobro);
  - `/logs [n]` — mostra últimas linhas do log;
  - `/clear` — limpa a tela e redesenha o cabeçalho;
  - `/exit` / `/quit` — encerra sessão limpando hooks, MCP e background tasks.

### 2.6 `src/cli/index.ts` (`startCli`)
- Orquestra o ciclo de vida:
  1. Cria `ConversationStore(join(getWorkspaceDataDir(process.cwd()), "sessions"))` e `AgentSession(config, overrides, { store, interactive: true })`;
  2. Imprime o banner `SILICONFLOWER` + info do projeto (`cwd`, projeto ativo, status MCP);
  3. Carrega conversas (com `--continue` / `--resume <id>` opcionais no comando raiz) e chama `await session.start()`;
  4. Assina `session.onStreamEvent(...)` para imprimir streaming de texto/markdown, indicador de `thinking`, linhas `🔨` de tool calls/results, avisos de `retry` e erros;
  5. Assina `session.subscribe(...)` para responder `state.question` (`ask_question` e `confirmContinue`) inline no terminal (aceitando número da opção ou texto livre);
  6. Loop principal de entrada até `/exit`, `Ctrl+D` ou sinal (`SIGINT`/`SIGTERM`/`SIGHUP`/`SIGBREAK`), garantindo `await Promise.allSettled([session.close(), killAllBackgroundTasks()])` antes de sair.

---

## 3. O que remover e limpar no rollback

### 3.1 Diretórios e arquivos a remover
- `desktop/` (inteiro)
- `src/gui/` (inteiro: `index.ts`, `managed.ts`, `server.ts`, `text-assets.d.ts`, `client/`)
- `scripts/install-appimage.sh`
- `tests/gui.test.ts`
- `tests/desktop.test.ts`
- `tests/install-appimage.test.ts`

### 3.2 Arquivos a atualizar
- **`src/index.tsx`**:
  - comando raiz (`siliconflower`) abre `startCli(...)` (com opções `--continue`, `--resume <id>`, além das globais `-m/--model`, `-r/--reasoning`, `--mode`, `--base-url`, `--api-key`); se não for TTY, exibe ajuda orientando usar `siliconflower run`;
  - remover subcomando `gui`;
  - atualizar mensagens de `config` e `ConfigRequiredError` (tirar menções ao app desktop/`gui`).
- **`src/modes.ts` e `src/session.ts`**:
  - texto do modo `plano` volta a orientar `/mode programação` ou `Shift+Tab` (em vez de "seletor Modo da interface").
- **`src/doctor.ts`**:
  - remover `CONFIG_HINT` mencionando "Arquivo > Configurações no app"; apontar para `siliconflower config`.
- **`package.json`**:
  - remover scripts `desktop`, `typecheck:desktop`, `desktop:dist`, `desktop:install`;
  - atualizar `description` (foco CLI Windows e Linux).
- **`build.ts`**:
  - se quiser manter o ícone no `.exe` do Windows, mover `desktop/resources/icon.ico` para `assets/icon.ico` antes de apagar `desktop/` e atualizar `winIcon` em `build.ts:116`.
- **`scripts/release.ts`**:
  - remover `"desktop/package.json"` de `paths` (`line 72`) e `"desktop/src"` do `git diff --stat` (`line 82`).
- **`.github/workflows/ci.yml`**:
  - remover etapas `Install desktop` e `Typecheck desktop`.
- **`.github/workflows/release.yml`**:
  - simplificar para compilar e publicar os binários standalone `siliconflower-linux-x64` e `siliconflower-windows-x64.exe` (sem `desktop` / AppImage / `.deb` / NSIS).
- **`tests/version.test.ts`**:
  - remover import e assert de `desktop/package.json`.
- **`tests/release.test.ts`** (conferir se cita `desktop/package.json` e ajustar).
- **Documentação**:
  - `README.md` (incluir screenshot `assets/preview.png`, atualizar comandos sem `gui`, instalação de binário único);
  - `AGENTS.md`, `docs/ARCHITECTURE.md`, `docs/GUIA.md`, `docs/PLATAFORMAS.md`, `SECURITY.md`, `CHANGELOG.md` (`[Unreleased]` com entrada de breaking change removendo GUI/Desktop e restaurando a CLI interativa).

---

## 4. Plano de testes e verificação da Fase 0

- **`tests/cli.test.ts`** [novo]:
  - `renderLogo` em 120, 60 e 30 colunas;
  - renderização Markdown ANSI (títulos, negrito, código, listas, blocos de código, `NO_COLOR`);
  - barra de status formatada com modelo, reasoning, mode, tools, skills, tokens;
  - despacho de slash commands (`/mode`, `/reasoning`, `/new`, `/mcp`, `/help`, `/exit`);
  - integração com `AgentSession` usando `stream` mockado (turno completo, `ask_question`, cancelamento).
- Verificação final obrigatória:
  ```bash
  bun run typecheck
  bun test
  bun run build
  ```
