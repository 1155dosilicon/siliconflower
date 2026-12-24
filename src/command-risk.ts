/**
 * Shell commands that need care before running: administrator access and global installs. It is
 * a convenience for the default permission, not a sandbox (a script can hide anything).
 */

import { isWindows } from "./platform.js";
import { hasRootProcess } from "./shell.js";

/** Where a command name may appear: start, after an operator, inside `sh -c "..."` or a wrapper. */
const COMMAND_START =
  "(?:^|[\\n;&|(`{!]|-l?c\\s*[\"']|\\b(?:then|do|else|if|while|time|exec|command(?!\\s+-[vV])|nohup|env|xargs|setsid|nice)\\s+(?:-\\S+\\s+)*)" +
  "\\s*(?:[A-Za-z_]\\w*=\\S*\\s+)*(?:timeout\\s+\\S+\\s+)?(?:/usr/bin/|/bin/)?";

const startsWith = (names: string): RegExp => new RegExp(`${COMMAND_START}(?:${names})(?=\\s|$)`);

const TERMINAL_ELEVATION = startsWith("sudo|doas|su");
const PKEXEC = startsWith("pkexec");
const INSTALLS = [
  startsWith("(?:pip3?|python3? -m pip|uv pip|pipx|uv tool|cargo|gem|go|flatpak|snap) install"),
  startsWith("(?:apt|apt-get|dnf|zypper)(?: -\\S+)* install|pacman -S\\S*"),
  startsWith("(?:npm|pnpm|bun)(?= [^\\n;&|]*(?:-g|--global)(?:\\s|$)) (?:[^\\n;&|]* )?(?:install|i|add)|yarn global add"),
  /\b(?:curl|wget)\b[^\n;&]*\|\s*(?:\S*\/)?(?:ba|z|da)?sh\b/,
];
/** PowerShell's `curl | sh`, in either order: `irm url | iex`, `iex (irm url)`. */
const POWERSHELL_INSTALL =
  /^(?=[\s\S]*\b(?:iwr|irm|invoke-webrequest|invoke-restmethod|curl|wget|downloadstring)\b)[\s\S]*\b(?:iex|invoke-expression)\b/i;
/** Elsewhere `iex` is the console of Elixir, unless the command opens PowerShell. */
const OPENS_POWERSHELL = /\b(?:pwsh|powershell)\b/i;

/** siliconflower's own config (keys and permission rules) or a run of it without permissions. */
const OWN_SETTINGS = /\.siliconflower\b[^\n]*\bconfig\.json|\bsiliconflower\b[^\n;&|]*--bypass-permissions/i;

/** `sudo`, `doas` and `su` ask for the password in a terminal, which the model's commands do not have. */
export function usesTerminalElevation(command: string): boolean {
  return TERMINAL_ELEVATION.test(command);
}

/** `pkexec` asks for the password in a window of the desktop (polkit). */
export function usesPkexec(command: string): boolean {
  return PKEXEC.test(command);
}

/** Why the command asks before running when no permission rule matches; undefined when it runs. */
export function commandRisk(command: string, windows = isWindows()): string | undefined {
  if (usesPkexec(command)) return "roda como administrador (a senha é pedida em uma janela)";
  // On Windows the same program may be written with its extension: `npm.cmd`, `pip.exe`.
  const plain = command.replace(/\.(?:cmd|exe)(?=[\s"']|$)/gi, "");
  const powershell = windows || OPENS_POWERSHELL.test(command);
  if (INSTALLS.some((pattern) => pattern.test(plain)) || (powershell && POWERSHELL_INSTALL.test(plain))) return "instala programas fora do projeto";
  if (OWN_SETTINGS.test(command)) return "mexe na configuração do próprio siliconflower (chaves e permissões)";
  return undefined;
}

/** Answer to a refused `sudo`, so the next call gets it right. */
export function elevationAdvice(env: NodeJS.ProcessEnv = process.env, windows = isWindows()): string {
  if (windows) {
    return "sudo não é executado por aqui: no Windows, um comando de administrador precisa da confirmação do usuário na janela do sistema (UAC). Mostre o comando para ele mesmo rodar em um PowerShell aberto como administrador.";
  }
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return "sudo, su e doas não funcionam aqui: não há terminal para digitar a senha, e sem interface gráfica o pkexec também não tem onde pedi-la. Mostre o comando ao usuário para ele mesmo rodar.";
  }
  return "sudo, su e doas não funcionam aqui: não há terminal para digitar a senha. Se a tarefa precisa mesmo de administrador, use pkexec com o caminho absoluto dos arquivos (ele roda em /root e sem as variáveis do usuário) e junte tudo em uma chamada, para pedir a senha uma vez só: pkexec sh -c 'comando1 && comando2'.";
}

/** Meaning of pkexec's own exit codes, which look like ordinary command failures. */
export function pkexecFailureNote(command: string, exitCode: number | null): string | undefined {
  if (!usesPkexec(command)) return undefined;
  if (exitCode === 126) return "O usuário fechou a janela da senha: não repita o comando sem falar com ele.";
  if (exitCode === 127) return "O pkexec não obteve autorização (o usuário fechou a janela da senha, errou a senha ou não há agente gráfico) ou o comando não existe. Não repita o comando sem falar com ele.";
  return undefined;
}

/** What is left of a `pkexec` command that was stopped: root processes cannot be killed by the user. */
export function pkexecStoppedNote(command: string, res: { timedOut: boolean; aborted: boolean; rootLeft: boolean }): string | undefined {
  if (!usesPkexec(command) || !(res.timedOut || res.aborted)) return undefined;
  if (res.rootLeft) return "O comando continua rodando como administrador: só o root consegue encerrá-lo. Confira antes de repetir.";
  if (res.aborted) return undefined;
  return "Nada ficou rodando como administrador: provavelmente a senha não foi digitada a tempo. Não repita o comando sem falar com o usuário.";
}

/** Once the password is accepted the command may take long (a big install), and nobody but root could stop it. */
export const PKEXEC_RUN_TIMEOUT_MS = 30 * 60_000;

/** `extend` of a shell command: its limit covers typing the password, then PKEXEC_RUN_TIMEOUT_MS applies. */
export function pkexecExtension(command: string): { timeout: number; when: (pgid: number) => boolean } | undefined {
  return usesPkexec(command) ? { timeout: PKEXEC_RUN_TIMEOUT_MS, when: hasRootProcess } : undefined;
}
