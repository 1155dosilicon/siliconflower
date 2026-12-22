import { access } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isPathBlocked } from "../fs-util.js";
import { editDistance } from "../mcp.js";
import { listWorkspaceFiles } from "./file-list.js";

const MAX_HINTS = 3;
/** The hint is a courtesy: a huge directory must not delay the error. */
const LISTING_TIMEOUT_MS = 2_000;

/** How many path segments match, counting from the end (`conf/a.ini` × `app/conf/a.ini` = 2). */
function commonTail(a: string, b: string): number {
  const left = a.toLowerCase().split(sep === "\\" ? /[\\/]/ : "/").reverse();
  const right = b.toLowerCase().split("/").reverse();
  let count = 0;
  while (count < left.length && count < right.length && left[count] === right[count]) count++;
  return count;
}

/** Project paths (relative) most similar to the missing one: same name first, then typos. */
export function similarPaths(missing: string, candidates: readonly string[]): string[] {
  const name = basename(missing).toLowerCase();
  const maxTypos = Math.min(2, Math.floor(name.length / 4));
  const close = candidates
    .map((path) => ({ path, tail: commonTail(missing, path), typos: editDistance(name, basename(path).toLowerCase()) }))
    .filter(({ typos }) => typos <= maxTypos);
  const sameName = close.filter(({ typos }) => typos === 0);
  return (sameName.length ? sameName : close)
    .sort((a, b) => b.tail - a.tail || a.typos - b.typos || a.path.length - b.path.length)
    .slice(0, MAX_HINTS)
    .map(({ path }) => path);
}

function parentDirs(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    for (let dir = dirname(file); dir !== "." && !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
  }
  return [...dirs];
}

/**
 * Extra line for a "not found" error: where a file with that name really is. Only ENOENT on the
 * bare error made some models give up with the file one folder below. Empty when the path exists.
 */
export async function missingPathHint(
  path: string,
  cwd: string,
  opts: { directory?: boolean; signal?: AbortSignal } = {}
): Promise<string> {
  try {
    await access(path);
    return "";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return "";
  }
  const timeout = AbortSignal.timeout(LISTING_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const files = await listWorkspaceFiles(cwd, { signal }).catch(() => []);
  const similar = similarPaths(path, opts.directory ? parentDirs(files) : files).filter(
    (candidate) => !isPathBlocked(resolve(join(cwd, candidate)))
  );
  return similar.length
    ? `Caminhos parecidos em ${cwd}: ${similar.join(", ")}`
    : "Antes de concluir que não existe, procure com search_files (ex.: pattern '**/nome*').";
}
