# Plataforma suportada

O Siliconflower suporta exclusivamente **Linux em x86_64**, como programa de terminal num binário só. Windows, macOS e ARM não são suportados: o build (`build.ts`) recusa outras plataformas.

## Requisitos no Linux

| Item | Requisito |
| :--- | :--- |
| Arquitetura | `x86_64` (sem ARM nem 32 bits) |
| CPU | SSE4.2 (Intel 2008 / AMD 2011 em diante) |
| glibc | 2.17+ |
| Kernel | 3.10+ (5.6+ recomendado pelo Bun) |
| Shell | `$SHELL` (ou `/bin/bash`) aceitando `-c` |
| Terminal | com cores e UTF-8 |

Opcionais, cada um para uma coisa:

| Programa | Para quê | Sem ele |
| :--- | :--- | :--- |
| `xclip` | copiar e colar na tela (X11) | `Shift` + mouse copia pelo terminal |
| `git` | `/undo`, `/diff` e worktrees | esses comandos avisam |
| `rg` (ripgrep) | buscas mais rápidas | busca própria, mais lenta |
| `pkexec` | comandos de administrador | o agente não os executa |
| `typescript-language-server`, `rust-analyzer`, `clangd`, `pyright`/`basedpyright`, `gopls` | erros novos depois de cada edição | a edição funciona, sem o aviso |

Para compilar: Bun >= 1.3 e Rust >= 1.88.

## Convenções de sistema

- **Execução de comandos (`src/shell.ts`)**: `$SHELL -c` não interativo e sem login (não carrega `.bashrc`/`.zshrc`/`.profile`). Cada comando roda em grupo de processos próprio (`detached: true`); em timeout ou cancelamento, `killProcessTree` envia `SIGTERM` ao grupo (`-pid`) e `SIGKILL` após 2 s.
- **Permissões (`src/config.ts`, `src/doctor.ts`)**: `config.json` é gravado atomicamente com permissão `0600` (seguindo links simbólicos); `siliconflower doctor --fix` aplica `0700` à pasta de dados (`~/.siliconflower`).
- **Sinais**: `SIGINT`, `SIGTERM` e `SIGHUP` encerram a CLI, o `run` e o servidor MCP limpando hooks, conexões MCP e tarefas em background.
- **Build e instalação**: `bun run build` gera `dist/siliconflower` (`bun-linux-x64`); `npm run install:bin` (via `scripts/install.sh`) copia para `~/.local/bin/siliconflower`.
