# Plataformas suportadas

O Siliconflower suporta **Linux e Windows em x86_64**, como programa de terminal num binário só. macOS e ARM não são suportados: o build (`build.ts`) recusa outras plataformas.

## Requisitos no Linux

| Item | Requisito |
| :--- | :--- |
| Arquitetura | `x86_64` (sem ARM nem 32 bits) |
| CPU | SSE4.2 (Intel 2008 / AMD 2011 em diante) |
| glibc | 2.28+ (Debian 10, Ubuntu 18.10, RHEL 8 em diante) |
| Kernel | 4.18+ |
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

Para compilar: Node.js 24 ou mais novo e Rust. O binário pronto não precisa de nenhum dos dois.

## Requisitos no Windows

| Item | Requisito |
| :--- | :--- |
| Versão | Windows 10 1809 ou mais novo, `x86_64` |
| Shell | Windows PowerShell 5.1, que já vem no sistema |
| Terminal | Windows Terminal (recomendado) ou o console comum |

`git`, `rg` e os servidores de linguagem são opcionais, como no Linux. Copiar e colar não precisam de programa. Para compilar: Node.js 24 ou mais novo e Rust (`msvc` ou `gnullvm`).

## O que muda no Windows

| | Linux | Windows |
| :--- | :--- | :--- |
| Comandos e hooks | `$SHELL -c` | `powershell.exe -NoProfile -NonInteractive`, com UTF-8 e o código de saída do último comando |
| Encerrar um comando e o que ele abriu | grupo de processos, `SIGTERM` e `SIGKILL` | Job Object (`src/windows-job.ts`); sem ele, `taskkill /T /F` |
| O que um comando deixa aberto (`programa &`, `Start-Process`) | continua depois que o siliconflower sai | fecha junto com ele: abra por fora o que deve continuar |
| Abrir a tela | `execve`: o processo vira a tela | o processo espera a tela e sai com o código dela |
| `config.json` e pasta de dados | permissões `0600` e `0700` | as da pasta do usuário: não há bits de permissão a conferir |
| Pastas do sistema bloqueadas às ferramentas de arquivo | `/etc`, `/root`, `/boot`, `/proc` | também `C:\Windows\System32` e `SysWOW64` |
| Administrador | `sudo` recusado, com orientação de usar `pkexec` | `sudo` (o do Windows 11) também recusado: o modelo mostra o comando para você rodar em um PowerShell de administrador. `Start-Process -Verb RunAs` e `winget install` seguem só as suas `permissions` |
| `Ctrl+Z` | pausa a tela (`fg` volta), se ela foi aberta por um shell | não existe |
| Skills embutidas | `unix-backup`, `unix-system` | `windows-backup`, `windows-privacy` |

O `-ExecutionPolicy Bypass` com que os comandos rodam vale só para aquele processo: sem ele, o `npm` e o `npx`, que são scripts, não abrem numa instalação padrão do Windows.

## Convenções de sistema no Linux

- **Execução de comandos (`src/shell.ts`)**: `$SHELL -c` não interativo e sem login (não carrega `.bashrc`/`.zshrc`/`.profile`). Cada comando roda em grupo de processos próprio (`detached: true`); em timeout ou cancelamento, `killProcessTree` envia `SIGTERM` ao grupo (`-pid`) e `SIGKILL` após 2 s.
- **Permissões (`src/config.ts`, `src/doctor.ts`)**: `config.json` é gravado atomicamente com permissão `0600` (seguindo links simbólicos); `siliconflower doctor --fix` aplica `0700` à pasta de dados (`~/.siliconflower`).
- **Sinais**: `SIGINT`, `SIGTERM` e `SIGHUP` encerram a CLI, o `run` e o servidor MCP limpando hooks, conexões MCP e tarefas em background.
- **Build e instalação**: `npm run build` gera `dist/siliconflower` (uma cópia do Node que rodou o build, com o programa dentro); `npm run install:bin` (via `scripts/install.sh`) copia para `~/.local/bin/siliconflower`.
