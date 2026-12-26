import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSocketServer, type AddressInfo, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

/** Options for Node to run a TypeScript file, from whatever folder the program is started in. */
export const TS = ["--import", import.meta.resolve("tsx")];

/** The same, inside the text of a shell or `.cmd` line. */
export const TS_LINE = `--import "${TS[1]}"`;

/** A path as an `import` accepts it: on Windows, `C:\...` is not a valid one. */
export const importPath = (...parts: string[]) => pathToFileURL(join(...parts)).href;

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

interface ServeOptions {
  fetch(req: Request): Response | Promise<Response>;
}

export interface TestServer {
  port: number;
  url: URL;
  stop(force?: boolean): Promise<void>;
}

async function listening(server: Server): Promise<number> {
  await new Promise<void>((done, fail) => server.once("error", fail).listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

/** A local HTTP server that answers with the `Request` and `Response` of the web. */
export async function serve(options: ServeOptions): Promise<TestServer> {
  const server = createServer((req, res) => void answer(options, req, res));
  const port = await listening(server);
  return {
    port,
    url: new URL(`http://127.0.0.1:${port}/`),
    stop: (force) =>
      new Promise((done) => {
        server.close(() => done());
        if (force) server.closeAllConnections();
      }),
  };
}

async function answer(options: ServeOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  try {
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    // To a proxy, the whole address comes in place of the path.
    const request = new Request(new URL(req.url!, `http://${req.headers.host}`), {
      method: req.method,
      headers: Object.entries(req.headers).flatMap(([name, value]): [string, string][] => [value ?? []].flat().map((v) => [name, v])),
      signal: gone.signal,
      ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: "half" } : {}),
    } as RequestInit);
    const response = await options.fetch(request);
    const headers: string[] = [];
    response.headers.forEach((value, name) => headers.push(name, value));
    res.writeHead(response.status, headers);
    if (!response.body) return void res.end();
    res.flushHeaders();
    const reader = response.body.getReader();
    gone.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}));
    for (let part = await reader.read(); !part.done; part = await reader.read()) res.write(part.value);
    res.end();
  } catch {
    // Cut in the middle, as a server that fails does.
    if (res.headersSent) res.destroy();
    else res.writeHead(500).end();
  }
}

/** A local TCP server, for answers no HTTP server would give. */
export async function listen(onData: (socket: Socket) => void): Promise<{ port: number; stop(): void }> {
  const sockets = new Set<Socket>();
  const server = createSocketServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket)).on("error", () => {}).on("data", () => onData(socket));
  });
  return {
    port: await listening(server),
    stop: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/** Runs a program to the end. */
export function runSync([file, ...args]: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): { exitCode: number | null; stdout: Buffer; stderr: Buffer } {
  const { status, stdout, stderr } = spawnSync(file!, args, options);
  return { exitCode: status, stdout, stderr };
}

/** Starts a program. `exited` gives its code when it ends, and `text` all it wrote to stdout. */
export function start([file, ...args]: string[], options: SpawnOptions = {}) {
  const child = spawn(file!, args, { stdio: ["ignore", "pipe", "ignore"], ...options });
  const chunks: Buffer[] = [];
  child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
  const exited = new Promise<number | null>((done, fail) => child.once("error", fail).once("exit", (code) => done(code)));
  const closed = new Promise<void>((done) => child.once("close", () => done()));
  return {
    pid: child.pid!,
    exited,
    kill: (signal?: NodeJS.Signals) => child.kill(signal),
    text: () => closed.then(() => Buffer.concat(chunks).toString("utf8")),
    firstOutput: async () => {
      while (!chunks.length) await sleep(20);
      return Buffer.concat(chunks).toString("utf8");
    },
  };
}
