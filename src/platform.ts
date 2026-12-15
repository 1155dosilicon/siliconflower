export function isLinux(): boolean {
  return process.platform === "linux";
}

/** Default shell used to run commands and hooks. */
export function getDefaultShell(): string {
  return process.env.SHELL || "/bin/bash";
}

/** Human-readable shell label for prompts and tool descriptions. */
export function getShellLabel(): string {
  return "o shell do sistema (bash/sh)";
}

/** OS label for the agent persona. */
export function getOsLabel(): string {
  return "Linux (shell do usuário, Bun/Node)";
}
