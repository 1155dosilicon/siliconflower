<div align="center">

# Siliconflower

**Um agente de IA na linha de comando para Linux (x86_64).**<br>
CLI interativa em ANSI puro, com MCP, controle de raciocínio, subagentes e o modelo que você escolher.

[![Versão](https://img.shields.io/badge/version-0.23.0-e879a9.svg)](https://github.com/1155dosilicon/siliconflower/releases/latest)
[![Plataforma](https://img.shields.io/badge/platform-Linux%20x86__64-0078D6.svg)](docs/PLATAFORMAS.md)
[![MCP](https://img.shields.io/badge/MCP-cliente%20e%20servidor-8A63D2.svg)](#-junto-com-o-claude-code)
[![Licença](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

[**Baixar**](https://github.com/1155dosilicon/siliconflower/releases/latest) · [Guia de uso](docs/GUIA.md) · [Segurança](SECURITY.md) · [Novidades](CHANGELOG.md)

<br>

<img src="assets/preview.png" alt="CLI interativa do Siliconflower no terminal: banner ASCII em magenta, histórico de conversa com Markdown colorido, prompt com divisórias e barra de status" width="820">

</div>

---

## ✨ Recursos

- 💻 **Tela cheia que não pisca**: feita em Rust, redimensiona sem deixar resto, com rolagem e cópia pelo mouse, colagem de imagem, Markdown e código coloridos, `/painel` e comandos `/`. A anterior, de fluxo contínuo, segue em `--tela-antiga` por mais uma versão.
- 🎨 **Acabamento de terminal**: autocomplete de `@arquivo` e `/comando` no prompt (`Tab` aceita, `↑`/`↓` escolhem), saída de `execute_command` e progresso MCP aparecendo em tempo real abaixo do cartão da ferramenta, diff colorido com numeração de linhas (inclusive em `write_file`), **agentes customizáveis** em `~/.siliconflower/agents/*.md` ou `.siliconflower/agents/*.md` (`/agent <nome>`, e delegáveis por `run_task` com `agent`) e **comandos `/` próprios** em `~/.siliconflower/commands/*.md` ou `.siliconflower/commands/*.md` (`/commands`, `$ARGUMENTS`).
- ⚡ **Motor moderno**: leituras de arquivo e ferramentas MCP somente leitura rodam em paralelo, compactação semântica por LLM perto do limite de contexto (`/compact`), ajustes digitados durante a resposta (steering) e aviso automático quando uma tarefa em background termina.
- 🔌 **Feito para a Alibaba Cloud**: Qwen, DeepSeek e GLM pelo Qwen Cloud, Token Plan ou API do Model Studio (endereços `aliyuncs.com`, o único provedor suportado), com raciocínio e cache completos, imagem e vídeo nos modelos que os aceitam, limites de cada modelo medidos na API, perfis (`main`/`subagent`/`compaction`) e troca em tempo real com `/model`.
- 🛠️ **34 ferramentas nativas**: arquivos, busca, shell (`$SHELL -c`), web, RepoMap, memória por projeto e Git worktrees.
- 🤖 **Subagentes e tarefas em background**: pesquisa, plano, verificação e código em paralelo.
- 🧠 **Inteligência de código**: diagnósticos LSP automáticos depois de cada edição (via `lsp_diagnostics` do MCP conectado ou cliente LSP nativo com `typescript-language-server`, `rust-analyzer`, `clangd`, `pyright`/`basedpyright` e `gopls`), edição segura com stale check e mini-diff colorido, `grep_content` via ripgrep respeitando `.gitignore` e `repo_map` com C/C++.
- 🧩 **MCP, hooks e skills**: servidores MCP por stdio, HTTP ou SSE (inclusive `.mcp.json` do projeto com aprovação e carregamento sob demanda) com cliente completo (`elicitation`, `sampling`, `completion` e `logging`), comandos disparados por eventos (`preTool`/`onCommand`/`onPromptSubmit` podem bloquear a ação; `onCompact`/`onTurnEnd` acompanham o turno) e skills em `~/.siliconflower/skills/*.md`, `skills/<nome>/SKILL.md` e `.agents/skills/<nome>/SKILL.md` com YAML frontmatter (`name`/`description`).
- 🛡️ **Permissões e snapshots**: regras `allow`/`ask`/`deny` por ferramenta, comando, caminho e MCP, com prompt inline (`[S]im / [N]ão / [E]sta sessão / [P]rojeto`); `/diff` mostra o diff acumulado e `/undo` desfaz os arquivos e o histórico do último turno com snapshots Git isolados.
- 💵 **Custo em dinheiro**: `/cost` (e `run --json`) mostra tokens de entrada/cache/saída e o custo do turno e da sessão a partir de `prices` no `config.json` (sem consultar a rede).
- 🤝 **Junto com o Claude Code**: `siliconflower mcp` vira um servidor MCP, e o Claude delega tarefas ou pede uma segunda opinião a outro modelo.
- 📦 **Binário único Linux x86_64**, feito com o Bun: não precisa de Node.js instalado.

---

## 🚀 Instalação

### Binário pronto (Linux x86_64)

Baixe `siliconflower-linux-x64` e `SHA256SUMS` da [última versão](https://github.com/1155dosilicon/siliconflower/releases/latest), confira o checksum, dê permissão de execução e coloque no seu `PATH`:

```bash
base=https://github.com/1155dosilicon/siliconflower/releases/latest/download
curl -fLO "$base/siliconflower-linux-x64" -fLO "$base/SHA256SUMS"
sha256sum -c SHA256SUMS --ignore-missing
chmod +x siliconflower-linux-x64
mv siliconflower-linux-x64 ~/.local/bin/siliconflower
```

Para atualizar um binário já instalado, rode `siliconflower upgrade` (ou `siliconflower upgrade --check` para só ver se há versão nova): ele baixa o asset e o `SHA256SUMS` do mesmo release, confere o SHA-256 e troca o binário de forma atômica (o anterior fica em `siliconflower.old`). Rodando pelo código-fonte (`bun start`), ele recusa e pede `git pull && bun run install:bin`.

### A partir do código-fonte

Requer [Bun >= 1.3](https://bun.sh) e, para o `bun run build`, o [Rust >= 1.88](https://rustup.rs), que compila a tela (`SILICONFLOWER_SEM_TELA=1 bun run build` gera sem ela):

```bash
git clone https://github.com/1155dosilicon/siliconflower.git
cd siliconflower
bun install
bun start                # abre a CLI interativa (assistente de configuração na 1ª vez)
bun run build            # gera dist/siliconflower
npm run install:bin      # copia para ~/.local/bin/siliconflower
```

---

## 👋 Primeiros passos

1. Entre na pasta do seu projeto e rode `siliconflower`. Na primeira vez, o assistente pede **provedor, chave e modelo**.
2. Digite o pedido e tecle `Enter`.
3. Quer regras e memória persistente no projeto? Rode `siliconflower init` para criar `SILICONFLOWER.md` (ou `--agents` para `AGENTS.md`).

| Ação | Como |
| :--- | :--- |
| Enviar / quebrar linha | `Enter` / `Alt+Enter` (ou colar multi-linha) |
| Ajustar o rumo durante a resposta | digite e tecle `Enter` |
| Cancelar resposta em andamento | `Esc` ou `Ctrl+C` |
| Alternar modo (`PROG`, `SISTEMA`, `PLANO`) | `Shift+Tab` ou `/mode` |
| Alternar raciocínio | `Ctrl+T` ou `/reasoning` |
| Autocompletar arquivo ou comando | digite `@` ou `/` e use `Tab` (aceita) / `↑` `↓` (escolhe) / `Esc` (fecha) |
| Trocar o modelo / o agente | `/model [id]` / `/agent [nome\|off]` |
| Comandos próprios / custo | `/commands`, `/<nome> [argumentos]` / `/cost` |
| Desfazer o último turno / ver o diff | `/undo` / `/diff` |
| Conversas salvas | `/conversations`, `/resume <n|id>`, `/new`, `/compact` |
| Diagnóstico e MCP | `/doctor`, `/mcp` (status, `reconnect`, `on`/`off`, `resources`, `prompts`, `/mcp:<servidor>:<prompt>`), `/skills`, `/logs` |
| Permissões e hooks | `/permissions` (listar; `allow\|ask\|deny <regra>`, `remove <regra>`, `reset`, `bypass [on\|off\|save]`), `--bypass-permissions` e `/hooks` (hooks efetivos por evento e origem, incluindo `onPromptSubmit`, `onCompact` e `onTurnEnd`) |
| Tarefas em background | `/tasks` (lista comandos e subagentes), `/tasks <id>` (detalhe e últimas linhas) e `/tasks stop <id\|all>` |
| Limpar tela / sair | `Ctrl+L` (`/clear`) / `Ctrl+D` (`/exit`) |

---

## ⌨️ Comandos

```bash
siliconflower                # abre a CLI interativa na pasta atual (-c/--continue, --resume <id>)
siliconflower run "pedido"   # roda um turno sem interface interativa e imprime a resposta
siliconflower mcp            # servidor MCP para o Claude Code e outros clientes
siliconflower config         # assistente de configuração
siliconflower show           # configuração (chave mascarada), projeto ativo e pasta de dados
siliconflower doctor         # diagnóstico do ambiente (--fix, --offline, --json)
siliconflower upgrade        # baixa a última release, confere o SHA-256 e troca o binário (--check, --yes)
siliconflower init           # cria SILICONFLOWER.md aqui (--agents cria AGENTS.md)
siliconflower ensure         # cria a configuração se não existir
siliconflower skills list    # lista as skills; `skills sync` copia os exemplos
siliconflower sync           # atalho para `skills sync`
siliconflower logs -n 100 --level error --search timeout   # --clear apaga o log
```

O `run` usa as mesmas ferramentas, skills, conversas e memória da CLI interativa:

```bash
siliconflower run -c "agora rode os testes de novo"            # continua a última conversa
cat erro.log | siliconflower run --stdin "explique este erro"  # junta o que veio pelo pipe
siliconflower run --json -q "quantos testes existem?"          # uma linha de JSON, para scripts
```

---

## 🤝 Junto com o Claude Code

Uma linha, uma vez só, para todos os projetos:

```bash
claude mcp add --scope user siliconflower -- siliconflower mcp
```

O Claude Code (ou outros clientes MCP) ganha as ferramentas `ask`, `list_conversations` e `read_conversation`: pode delegar uma tarefa ao siliconflower, pedir uma segunda opinião com outro modelo ou trabalhar em paralelo.

O cliente ganha o mesmo poder do agente, sem confirmação a cada comando: veja o [SECURITY.md](SECURITY.md#servidor-mcp-siliconflower-mcp).

---

## ⚙️ Configuração

Salva em `~/.siliconflower/config.json` (permissão `0600`) via `siliconflower config`:

```json
{
  "baseURL": "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  "apiKey": "sk-...",
  "model": "qwen4-max",
  "reasoning": "high"
}
```

`SILICONFLOWER_API_KEY`, `SILICONFLOWER_BASE_URL` e `SILICONFLOWER_MODEL` substituem esses campos sem gravar nada.

Campos opcionais além desses (e dos detalhados no [Guia de uso](docs/GUIA.md)): `modelProfiles`, `permissions`, `hooks` (incluindo `onPromptSubmit`, `onCompact` e `onTurnEnd`), `mcpServers` (com `"sampling": false` por servidor se quiser desligar `sampling`) e `prices` para o `/cost`.

> **Só Alibaba Cloud.** São suportados Qwen Cloud, Token Plan e a API do Model Studio (`aliyuncs.com`). Outros provedores não são testados nem suportados desde a 0.23.0: para eles, fique na [0.22.x](https://github.com/1155dosilicon/siliconflower/releases).

---

## 🛠️ Ferramentas nativas

| | |
| :--- | :--- |
| 📁 **Arquivos** | `read_file`, `read_media`, `write_file`, `edit_file`, `apply_patch`, `list_directory`, `create_directory`, `move_path`, `delete_path`, `file_info` |
| 🔍 **Busca** | `search_files`, `grep_content`, `repo_map`, `find_symbol` |
| 💻 **Execução** | `execute_command`, `read_logs`, `ask_question`, `todowrite`, `read_skill` |
| 🤖 **Subagentes** | `run_task`, `send_subagent_message`, `manage_background_task` |
| 🧠 **Memória e worktrees** | `memory`, `enter_worktree`, `exit_worktree`, `list_worktrees` |
| 🌐 **Artefatos e web** | `artifact`, `web_fetch`, `web_search`, `show_hooks` |
| 🧩 **MCP sob demanda** | `mcp_list_resources`, `mcp_read_resource`, `mcp_describe_tool`, `mcp_activate_tool` |

> [!CAUTION]
> O agente não tem sandbox: roda comandos em `$SHELL` com os seus privilégios. Leia o [SECURITY.md](SECURITY.md) antes de dar acesso à sua máquina.

---

## 🩺 Algo deu errado?

Rode `siliconflower doctor` (ou `/doctor` dentro da CLI). Ele confere configuração, provedor, atualização, servidores MCP, shell, git, permissões da pasta de dados e erros recentes do log.

O log fica em `~/.siliconflower/logs/siliconflower.log`.

---

## 📚 Documentação

| | |
| :--- | :--- |
| [Guia de uso](docs/GUIA.md) | instalação, CLI, configuração, `run` e MCP em detalhe |
| [SECURITY.md](SECURITY.md) | o que o agente pode fazer e as proteções embutidas |
| [PLATAFORMAS.md](docs/PLATAFORMAS.md) | requisitos de plataforma (Linux x86_64) |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | referência técnica: fluxo de uma mensagem, provedores, ferramentas |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) | como contribuir com o código, para pessoas e agentes de IA |
| [CHANGELOG.md](CHANGELOG.md) | o que mudou em cada versão |

## 📄 Licença

**MIT** ([LICENSE](LICENSE)).
