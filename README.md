<div align="center">

<img src="desktop/resources/icon.png" alt="" width="96">

# Siliconflower

**Um agente de IA que programa com você no Windows e no Linux.**<br>
App de desktop ou interface no navegador, com o modelo que você escolher.

[![Versão](https://img.shields.io/badge/version-0.18.1-e879a9.svg)](https://github.com/1155dosilicon/siliconflower/releases/latest)
[![Plataforma](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-0078D6.svg)](docs/PLATAFORMAS.md)
[![MCP](https://img.shields.io/badge/MCP-cliente%20e%20servidor-8A63D2.svg)](#-junto-com-o-claude-code)
[![Licença](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

[**Baixar**](https://github.com/1155dosilicon/siliconflower/releases/latest) · [Guia de uso](docs/GUIA.md) · [Segurança](SECURITY.md) · [Novidades](CHANGELOG.md)

<br>

<img src="docs/img/conversa.png" alt="Janela do Siliconflower: conversas à esquerda, a pergunta “Como posso ajudar?” no centro e a caixa de mensagem com os seletores de modo e de pensamento" width="860">

</div>

---

## ✨ Recursos

- 🪟 **App de desktop**: uma janela por projeto, conversas salvas e configuração sem terminal. Prefere o navegador? `siliconflower gui`.
- 🔌 **O modelo que você quiser**: DeepSeek, SiliconFlow, OpenRouter, OpenAI, Xiaomi MiMo ou qualquer API compatível com a da OpenAI, com o nível de raciocínio escolhido na tela.
- 🛠️ **30 ferramentas nativas**: arquivos, busca, shell, web, RepoMap, memória por projeto e Git worktrees.
- 🤖 **Subagentes e tarefas em background**: pesquisa, plano, verificação e código em paralelo.
- 🧩 **MCP, hooks e skills**: servidores MCP por stdio ou HTTP, comandos disparados por eventos e instruções em Markdown carregadas sob demanda.
- 🤝 **Junto com o Claude Code**: `siliconflower mcp` vira um servidor MCP, e o Claude delega tarefas ou pede uma segunda opinião a outro modelo.
- 📦 **Binário único**, feito com o Bun: não precisa de Node.js instalado.

---

## 🚀 Instalação

| Sistema | Baixe na [última versão](https://github.com/1155dosilicon/siliconflower/releases/latest) |
| :--- | :--- |
| **Windows 10 ou 11** (x64) | `Siliconflower-Setup-<versão>.exe`. Não pede administrador; se o SmartScreen avisar, clique em **Mais informações** > **Executar assim mesmo**. |
| **Linux** (x86_64) | O `.deb` (`sudo apt install ./Siliconflower-<versão>-amd64.deb`) ou o AppImage com `install-appimage.sh`. [Os três jeitos e os requisitos](docs/GUIA.md#linux). |

O app já traz o agente: não precisa de Bun nem de Node.

> [!WARNING]
> No Linux, **não instale o pacote `fuse`** (`apt install fuse`): no Ubuntu 24.04 e no elementary OS 8 ele remove o `fuse3` e parte da área de trabalho. O `.deb` e o `install-appimage.sh` não precisam dele. [Como desfazer](docs/GUIA.md#linux).

<details>
<summary><b>Sem o app</b>: agente avulso ou código-fonte</summary>

<br>

**Agente avulso:** baixe `siliconflower-portatil-windows-x64.exe` ou `siliconflower-portatil-linux-x64`, renomeie para `siliconflower.exe` ou `siliconflower` e coloque numa pasta do `PATH`. Dentro da pasta do projeto, rode `siliconflower gui`.

**Código-fonte** (requer [Bun >= 1.3](https://bun.sh)):

```bash
git clone https://github.com/1155dosilicon/siliconflower.git
cd siliconflower
bun install
bun run start -- gui     # abre a interface (assistente de configuração na 1ª vez)
bun run build            # gera dist/siliconflower (dist/siliconflower.exe no Windows)
```

Mais detalhes no [Guia de uso](docs/GUIA.md#a-partir-do-código-fonte).

</details>

---

## 👋 Primeiros passos

1. Abra o app. Na primeira vez, ele pede **provedor, chave e modelo**.
2. Clique em **Abrir pasta...** e escolha o projeto: é nela que o agente trabalha.
3. Escreva o pedido e tecle `Enter`. Cada ferramenta que o agente usa aparece num cartão, com argumentos e resultado.

<p align="center">
  <img src="docs/img/tela-inicial.png" alt="Tela inicial do app: Abrir pasta, projetos recentes, Configurações e Diagnóstico" width="600">
</p>

Quer que o agente siga suas regras e lembre do projeto? Ponha um `SILICONFLOWER.md` ou `AGENTS.md` na raiz: ele traz suas instruções e liga a memória do projeto, guardada fora do repositório.

| Ação | Como |
| :--- | :--- |
| Enviar / quebrar linha | `Enter` / `Shift+Enter` |
| Parar a resposta | `Esc` ou **Parar** |
| Modo | `ultracódigo` (programação), `sistema` ou `plano`, que só lê: não edita nem roda comandos |
| Pensamento | de `none` a `ultra` |
| Anexar imagem | 📎, colar ou arrastar |
| Abrir outra pasta / Configurações | `Ctrl+O` / `Ctrl+,` |

---

## ⌨️ Comandos

```bash
siliconflower gui            # interface no navegador, na pasta atual (--port <n>, --no-open, --resume-latest)
siliconflower run "pedido"   # roda o agente sem janela e imprime a resposta
siliconflower mcp            # servidor MCP para o Claude Code e outros clientes
siliconflower config         # assistente de configuração
siliconflower show           # configuração (chave mascarada), projeto ativo e pasta de dados
siliconflower doctor         # o diagnóstico 🩺 no terminal (--fix, --offline)
siliconflower init           # cria SILICONFLOWER.md aqui (--agents cria AGENTS.md)
siliconflower ensure         # cria a configuração se não existir
siliconflower skills list    # lista as skills; `skills sync` copia os exemplos
siliconflower logs -n 100 --level error --search timeout   # --clear apaga o log
```

O `run` usa as mesmas ferramentas, skills e memória do app, e a conversa aparece no app depois:

```bash
siliconflower run -c "agora rode os testes de novo"            # continua a última conversa
cat erro.log | siliconflower run --stdin "explique este erro"  # junta o que veio pelo pipe
siliconflower run --json -q "quantos testes existem?"          # uma linha de JSON, para scripts
```

Todas as opções: [Guia de uso](docs/GUIA.md#no-terminal-siliconflower-run).

---

## 🤝 Junto com o Claude Code

Uma linha, uma vez só, para todos os projetos:

```bash
claude mcp add --scope user siliconflower -- siliconflower mcp
```

O Claude Code (ou o Claude Desktop, o Cursor e outros clientes MCP) ganha as ferramentas `ask`, `list_conversations` e `read_conversation`: pode delegar uma tarefa ao siliconflower, pedir uma segunda opinião com outro modelo ou pôr os dois para trabalhar em paralelo. As conversas aparecem no app, e `Esc` no cliente encerra o agente.

O cliente ganha o mesmo poder do agente, sem confirmação a cada comando: veja o [SECURITY.md](SECURITY.md#servidor-mcp-siliconflower-mcp). Configuração em JSON e detalhes: [Guia de uso](docs/GUIA.md#servidor-mcp-siliconflower-mcp).

---

## ⚙️ Configuração

O app grava tudo em `~/.siliconflower/config.json` (**Arquivo > Configurações** ou `siliconflower config`). O mínimo:

```json
{
  "baseURL": "https://api.siliconflow.com/v1",
  "apiKey": "sk-...",
  "model": "deepseek-ai/DeepSeek-V4-Pro",
  "reasoning": "high"
}
```

`SILICONFLOWER_API_KEY`, `SILICONFLOWER_BASE_URL` e `SILICONFLOWER_MODEL` substituem esses campos sem gravar nada. Contexto, limites por resposta, servidores MCP, hooks e skills estão no [Guia de uso](docs/GUIA.md#configuração).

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

> [!CAUTION]
> O agente não tem sandbox: roda comandos (PowerShell no Windows, `$SHELL` no Linux) com os seus privilégios. Leia o [SECURITY.md](SECURITY.md) antes de dar acesso ao seu computador.

---

## 🩺 Algo deu errado?

Clique em **🩺 Diagnóstico** na tela inicial do app (no navegador, no botão 🩺 do topo) ou rode `siliconflower doctor`. Ele confere a configuração, o provedor, os servidores MCP, o shell, o git e os erros recentes do log, e diz como resolver cada problema.

O log fica em `~/.siliconflower/logs/siliconflower.log`. Erros comuns (401, 404, MCP que não conecta, resposta cortada...) estão em [Problemas comuns](docs/GUIA.md#problemas-comuns).

---

## 📚 Documentação

| | |
| :--- | :--- |
| [Guia de uso](docs/GUIA.md) | instalação, interface, configuração, terminal e MCP em detalhe |
| [SECURITY.md](SECURITY.md) | o que o agente pode fazer e as proteções embutidas |
| [PLATAFORMAS.md](docs/PLATAFORMAS.md) | o que muda entre Windows e Linux |
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | referência técnica: fluxo de uma mensagem, provedores, ferramentas |
| [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) | como contribuir com o código, para pessoas e agentes de IA |
| [CHANGELOG.md](CHANGELOG.md) | o que mudou em cada versão |

## 📄 Licença

**MIT** ([LICENSE](LICENSE)). A interface embute a fonte [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono), sob a SIL Open Font License 1.1 ([OFL.txt](src/gui/client/fonts/OFL.txt)).
