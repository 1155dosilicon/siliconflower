import { spawnSync } from "node:child_process";

export const isWin = process.platform === "win32";

/** Windows: ids of the processes with a command line that matches. (Linux tests ask `pgrep`.) */
export function processIds(pattern: RegExp): number[] {
  const list = 'Get-CimInstance Win32_Process | Where-Object ProcessId -ne $PID | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }';
  const out = spawnSync("powershell.exe", ["-NoProfile", "-Command", list], { encoding: "utf8", windowsHide: true }).stdout;
  return out.split(/\r?\n/).filter((line) => pattern.test(line)).map((line) => parseInt(line, 10));
}
