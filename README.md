<div align="center">

# Siliconflower

**Um agente de IA na linha de comando para Linux e Windows (x86_64).**<br>
Tela cheia em Rust, com MCP, controle de raciocínio, subagentes e os modelos da Alibaba Cloud (Qwen, DeepSeek e GLM).

[![Versão](https://img.shields.io/badge/version-0.27.1-e879a9.svg)](https://github.com/1155dosilicon/siliconflower/releases/latest)
[![Plataforma](https://img.shields.io/badge/platform-Linux%20%7C%20Windows%20x86__64-0078D6.svg)](docs/PLATAFORMAS.md)
[![MCP](https://img.shields.io/badge/MCP-cliente%20e%20servidor-8A63D2.svg)](#-junto-com-o-claude-code)
[![Licença](https://img.shields.io/badge/license-No--OpenAI_1.0-green.svg)](LICENSE)

[**Baixar**](https://github.com/1155dosilicon/siliconflower/releases/latest) · [Guia de uso](docs/GUIA.md) · [Segurança](SECURITY.md) · [Novidades](CHANGELOG.md)

<br>

<img src="assets/preview.png" alt="Tela do Siliconflower no terminal: logo, pedido do usuário, ferramentas usadas com o diff colorido da edição, resposta com código e tabela, caixa de digitação e barra de status" width="820">

</div>

---

## ✨ Recursos

- 💻 **Tela cheia que não pisca**: redimensiona sem deixar resto, rola e copia com o mouse, cola imagem e mostra Markdown, código e diff coloridos. `/` lista os comandos e `@` os arquivos.
- 🔌 **Feito para a Alibaba Cloud**: Qwen, DeepSeek e GLM pelo Qwen Cloud, Token Plan ou API do Model Studio, com raciocínio, cache, imagem e vídeo nos modelos que os aceitam. `/model` troca na hora.
- 🛠️ **34 ferramentas nativas**: arquivos, busca, shell, web, mapa do repositório, memória por projeto e Git worktrees. As de leitura rodam em paralelo.
- 🧠 **Inteligência de código**: depois de cada edição, o agente recebe os erros novos do LSP (TypeScript, Rust, C/C++, Python e Go) e não sobrescreve um arquivo que mudou por fora.
- 🤖 **Subagentes e tarefas em background**: pesquisa, plano, verificação e código em paralelo, com aviso quando terminam.
- 🧩 **Extensível**: servidores MCP (stdio, HTTP e SSE, inclusive o `.mcp.json` do projeto), hooks, e skills, agentes e comandos `/` próprios em arquivos Markdown.
- 🛡️ **Permissões e volta atrás**: regras `allow`/`ask`/`deny` por ferramenta, comando, caminho e MCP; `/diff` mostra o que mudou e `/undo` desfaz o último turno.
- ♻️ **Conversas longas**: o histórico é resumido perto do limite de contexto, e você ajusta o rumo no meio da resposta.
- 💵 **Custo em dinheiro**: `/cost` mostra tokens e custo, com os preços que você puser no `config.json`.
- 🤝 **Junto com o Claude Code**: `siliconflower mcp` vira um servidor MCP, e o Claude delega tarefas ou pede uma segunda opinião.
- 📦 **Um arquivo só**: não precisa de Node.js nem de Rust instalados.

Os detalhes de cada um estão no [Guia de uso](docs/GUIA.md).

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

### Binário pronto (Windows x86_64)

No PowerShell:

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

Para atualizar um binário já instalado, rode `siliconflower upgrade` (ou `siliconflower upgrade --check` para só ver se há versão nova): ele baixa o asset e o `SHA256SUMS` do mesmo release, confere o SHA-256 e troca o binário de forma atômica (o anterior fica ao lado, com `.old` no fim do nome). Quem roda pelo código-fonte atualiza com `git pull && npm ci && npm run build && npm run install:bin`.

### A partir do código-fonte

Requer o [Node.js](https://nodejs.org) 24 ou mais novo e, para o `npm run build`, o [Rust](https://rustup.rs), que compila a tela (`SILICONFLOWER_SEM_TELA=1 npm run build` gera sem ela):

```bash
git clone https://github.com/1155dosilicon/siliconflower.git
cd siliconflower
npm ci
npm run build            # gera dist/siliconflower (.exe no Windows)
npm run install:bin      # copia para ~/.local/bin/siliconflower; no Windows, instala com scripts/install.ps1
npm start                # roda sem compilar, com a tela anterior
```

---

## 👋 Primeiros passos

1. Entre na pasta do seu projeto e rode `siliconflower`. Na primeira vez, o assistente pede **endereço da Alibaba, chave e modelo**.
2. Digite o pedido e tecle `Enter`.
3. Quer regras e memória persistente no projeto? Rode `siliconflower init` para criar `SILICONFLOWER.md` (ou `--agents` para `AGENTS.md`).

| Ação | Como |
| :--- | :--- |
| Enviar / quebrar linha | `Enter` / `Ctrl+J` ou `Alt+Enter` (no Windows Terminal, só `Ctrl+J`) |
| Rolar / copiar / colar | rodinha ou `PgUp`/`PgDn` / arrastar o mouse / `Ctrl+V`, também com imagem (no Linux, precisa do `xclip`; no Windows Terminal, imagem é `Alt+V`) |
| Ver as teclas / o painel | `/ajuda` / `/painel` (plano, tarefas e o que está ligado) |
| Ajustar o rumo durante a resposta | digite e tecle `Enter` |
| Cancelar resposta em andamento | `Esc` ou `Ctrl+C` |
| Alternar modo (`PROG`, `SISTEMA`, `PLANO`) | `Shift+Tab` ou `/mode` (abre a lista) |
| Escolher o raciocínio | `Ctrl+T` ou `/reasoning` (abre a lista de níveis do modelo) |
| Autocompletar arquivo ou comando | digite `@` ou `/` e use `Tab` (aceita) / `↑` `↓` (escolhe) / `Esc` (fecha) |
| Trocar o modelo / o agente | `/model` (abre a lista) ou `/model <id>` / `/agent [nome\|off]` |
| Comandos próprios / custo | `/commands`, `/<nome> [argumentos]` / `/cost` |
| Desfazer o último turno / ver o diff | `/undo` / `/diff` |
| Conversas salvas | `/resume` (abre a lista) ou `/resume <n\|id>`, `/conversations`, `/new`, `/compact` |
| Diagnóstico e MCP | `/doctor`, `/mcp` (status, `reconnect`, `on`/`off`, `resources`, `prompts`, `/mcp:<servidor>:<prompt>`), `/skills`, `/logs` |
| Permissões e hooks | `/permissions` (listar; `allow\|ask\|deny <regra>`, `remove <regra>`, `reset`, `bypass [on\|off\|save]`), `--bypass-permissions` e `/hooks` |
| Tarefas em background | `/tasks` (lista comandos e subagentes), `/tasks <id>` (detalhe e últimas linhas) e `/tasks stop <id\|all>` |
| Pausar a tela (só no Linux) | `Ctrl+Z`; `fg` no shell volta |
| Limpar tela / sair | `Ctrl+L` (`/clear`) / `Ctrl+D` (`/sair`) |

---

## ⌨️ Comandos

```bash
siliconflower                # abre a tela na pasta atual (-c/--continue, --resume <id>, --tela-antiga)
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

`SILICONFLOWER_API_KEY`, `SILICONFLOWER_BASE_URL` e `SILICONFLOWER_MODEL` substituem esses campos sem gravar nada (o arquivo ainda precisa existir).

Os campos opcionais (`modelProfiles`, `permissions`, `hooks`, `mcpServers`, `prices` e os limites por resposta) estão no [Guia de uso](docs/GUIA.md#configuração).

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
> O agente não tem sandbox: roda comandos em `$SHELL` (no Windows, no PowerShell) com os seus privilégios. Leia o [SECURITY.md](SECURITY.md) antes de dar acesso à sua máquina.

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
| [PLATAFORMAS.md](docs/PLATAFORMAS.md) | requisitos de plataforma (Linux e Windows x86_64) |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | referência técnica: fluxo de uma mensagem, provedores, ferramentas |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) | como contribuir com o código, para pessoas e agentes de IA |
| [CHANGELOG.md](CHANGELOG.md) | o que mudou em cada versão |

## 📄 Licença

[No-OpenAI Source-Available License 1.0](LICENSE): licença de protesto, *source-available*, sem direitos para a OpenAI nem para uso com os modelos dela ([sobre](https://github.com/1155dosilicon/no-openai-license)). Versões publicadas antes desta mudança continuam sob a licença anterior.
