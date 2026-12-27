import { describe, expect, test, afterAll, afterEach, vi } from "vitest";
import { TS, importPath, listen, runSync, serve, sleep, start } from "./helpers/node.js";
import { writeFile, readFile, rm, readdir, mkdir, utimes } from "node:fs/promises";
import { lstatSync, statSync, appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { hasRootProcess, runProgram, runShell, withoutSecrets } from "../src/shell.js";
import { githubLimitHint, htmlToMarkdown, isPrivateAddress, webFetch } from "../src/services/web.js";
import { buildOpenAIMessages, enrichError, isConnectionDrop, isContextOverflow as isContextOverflowTest, keepsReasoning, NOT_RUN_AFTER_CANCEL, streamChat, summarizeHistory } from "../src/llm.js";
import { McpManager, qualifyMcpToolName, resolveMcpToolName, toolNotFoundMessage } from "../src/mcp.js";
import { AgentSession } from "../src/session.js";
import { SessionContext } from "../src/session-context.js";
import { ConversationStore, newRevision } from "../src/services/conversations.js";
import { askAfterSteps, configSecrets, DEFAULT_ASK_AFTER_STEPS, knownSecrets, normalize, redactKnownSecrets } from "../src/config.js";
import { runTurn } from "../src/run.js";
import { getGlobalDataDir, isPathBlocked, withFileLock } from "../src/fs-util.js";
import { createArtifact, readArtifact, listArtifacts, deleteArtifact, getArtifactsDir } from "../src/services/artifact.js";
import { SnapshotManager } from "../src/services/snapshot.js";
import { splitHistoryForCompaction } from "../src/context.js";
import { smartEditFile } from "../src/services/smart-edit.js";
import { runBuiltin } from "../src/tools.js";
import { extractSymbols, generateRepoMap } from "../src/services/repomap.js";
import { GREP_MAX_MATCHES, hasRipgrep, searchContent } from "../src/grep.js";
import { getBackgroundTask, killAllBackgroundTasks, startBackgroundCommand } from "../src/services/background-tasks.js";
import type { AppConfig, ChatMessage, McpTool, StreamEvent } from "../src/types.js";
import { EventEmitter } from "node:events";
import { REPEAT_STOP_AT, TurnBudget } from "../src/turn-limits.js";
import { computePromptLayout, readPrompt, visualRowCount, type PromptEvent, type PromptOptions } from "../src/cli/prompt.js";
import { createStyler, clipCells, formatUnifiedDiff, stripAnsi, stripControls, visibleLength, wrapItems, wrappedLength } from "../src/cli/ansi.js";
import { handleSlashCommand } from "../src/cli/commands.js";
import { splitCommand } from "../src/command-split.js";
import { commandRisk, elevationAdvice, pkexecFailureNote, usesTerminalElevation } from "../src/command-risk.js";
import { evaluateToolPermission } from "../src/tool-policy.js";
import { isTextOnlyModel } from "../src/reasoning.js";
import { loadMedia, mediaKindsFor, mediaTransportFor, userContent } from "../src/services/media.js";
import { setupFailureReason } from "../src/providers/errors.js";
import { similarPaths } from "../src/services/path-hint.js";
import { LiveRegion, tailLines } from "../src/cli/index.js";
import { renderMarkdown, StreamingMarkdownRenderer } from "../src/cli/markdown.js";
import { isWin, processIds } from "./helpers/processes.js";
import { startFakeProvider, type FakeProvider, type FakeScript } from "./helpers/fake-provider.js";
import { fakeMcp } from "./helpers/fake-mcp.js";
import { PTY_AVAILABLE, ptyTestName, startPty, type PtyProcess } from "./helpers/pty.js";

const tmp = join(tmpdir(), `sf_regressions_${Date.now()}`);

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
});


describe("shell runner", () => {
  test("returns UTF-8 output (accents are not corrupted)", async () => {
    const res = await runShell(isWin ? `echo 'ação ç "aspas"'` : `printf '%s\\n' 'ação ç "aspas"'`);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('ação ç "aspas"');
  });

  test("returns stderr as plain text and the real exit code", async () => {
    const res = await runShell(isWin ? "Write-Error 'falhou é'; exit 3" : `echo 'falhou é' >&2; exit 3`);
    expect(res.exitCode).toBe(3);
    expect(res.stderr).toContain("falhou é");
    // What the runner itself adds to the command never shows.
    for (const own of ["CLIXML", "OutputEncoding", "SfOk"]) expect(res.stderr).not.toContain(own);
  });

  test("timeout kills the command", async () => {
    const started = Date.now();
    const res = await runShell("sleep 20", { timeout: 1000 });
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15000);
  });

  test.skipIf(!isWin)("PowerShell: a chain is split where PowerShell splits it", () => {
    expect(splitCommand("a 'x;y' `; b; C:\\; c | d")).toEqual({ parts: ["a 'x;y' `; b", "C:\\", "c", "d"], opaque: false });
  });

  test("PowerShell: nothing hides a second command from the rules", () => {
    const seen = (command: string) => {
      const { parts, opaque } = splitCommand(command, true);
      return opaque || parts.some((part) => part.startsWith("Remove-Item"));
    };
    const hidden = [
      'echo "a\u201d; Remove-Item x #"', "echo 'a\u2019; Remove-Item x #'", 'echo \u201ca" ; Remove-Item x #"',
      "echo a #\rRemove-Item x", 'echo --% "\nRemove-Item x\n#"', 'echo a\u00a0# "\nRemove-Item x\n#"', "echo a\ufeff#; Remove-Item x",
      'echo "$' + '{x"}"; Remove-Item x #"', "echo $" + '{a`}"}; Remove-Item x #"',
      "$y = Remove-Item x", "[void]$y = Remove-Item x", ". Remove-Item x", "& Remove-Item x", "if (1) { return Remove-Item x }",
    ];
    for (const command of hidden) expect([command, seen(command)]).toEqual([command, true]);
    // An allow rule for the command alone does not cover what surrounds it.
    expect(splitCommand("$y = git status", true)).toEqual({ parts: ["$y = git status", "git status"], opaque: false });
    expect(splitCommand("echo \u201ca;b\u201d # c; d\r\ne", true)).toEqual({ parts: ["echo \u201ca;b\u201d", "e"], opaque: false });
  });

  test.skipIf(!isWin)("a program in the folder of the project does not run in place of the installed one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-plantado-"));
    const guard = process.env.NoDefaultCurrentDirectoryInExePath; // some terminals set it, and it would hide the failure
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    try {
      for (const name of ["git", "nao-instalado"]) writeFileSync(join(dir, name + ".cmd"), '@echo x>"%~dp0rodou.txt"\r\n');
      expect((await runProgram("git", ["--version"], { cwd: dir })).stdout).toContain("git version");
      expect((await runProgram("nao-instalado", [], { cwd: dir })).exitCode).not.toBe(0);
      await new SnapshotManager(dir).capture();
      await runBuiltin("list_worktrees", {}, { cwd: dir });
      expect(existsSync(join(dir, "rodou.txt"))).toBe(false);
    } finally {
      if (guard !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = guard;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!isWin)("PowerShell: the exit code is the one of the last command", async () => {
    const codes = await Promise.all(["cmd /c exit 5", "Get-Item nao-existe", "cmd /c exit 5; echo ok", "if (", "echo ok"].map(async (c) => (await runShell(c)).exitCode));
    expect(codes).toEqual([5, 1, 0, 1, 0]);
  });

  test.skipIf(!isWin)("PowerShell: quotes, here-strings, variables and .cmd programs pass through", async () => {
    const run = async (command: string) => (await runShell(command)).stdout.replace(/\r\n/g, "\n").trim();
    expect(await run(`$x = "a 'b' \`"c\`""; $x; "‘f’"`)).toBe(`a 'b' "c"\n‘f’`);
    expect(await run(`@'\numa 'linha'\n"outra" $x\n'@`)).toBe(`uma 'linha'\n"outra" $x`);
    expect(await run("npm --version")).toMatch(/^\d+\.\d+/);
  });

  test("timeout kills child processes too (no orphans)", async () => {
    if (isWin) {
      const marker = 290_000 + (Date.now() % 100_000);
      const res = await runShell(`powershell -NoProfile -Command "sleep ${marker}"`, { timeout: 4_000 });
      expect(res.timedOut).toBe(true);
      expect(processIds(new RegExp(`sleep ${marker}`))).toEqual([]);
      return;
    }
    const marker = `29.${Date.now() % 100000}`; // unique sleep argument to find the child in ps
    // The subshell keeps the pipes open, so the runner only returns once the whole group dies.
    const started = Date.now();
    const res = await runShell(`sleep ${marker} & wait`, { timeout: 800 });
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10000);
    const ps = await runShell(`ps -eo args | grep -v grep | grep -c "sleep ${marker}" || true`);
    expect(ps.stdout.trim()).toBe("0");
  });
});

describe("a response cut off at the output limit", () => {
  const sse = (chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  const chunk = (delta: unknown, finish_reason: string | null = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason }],
  });

  async function run(responses: Response[]) {
    const requests: { messages: { role: string; content?: string; tool_calls?: { function: { arguments: string } }[] }[] }[] = [];
    const server = await serve({
      fetch: async (req) => {
        requests.push((await req.json()) as (typeof requests)[number]);
        return responses[requests.length - 1]!;
      },
    });
    const executed: string[] = [];
    const events: { type: string; text?: string; content?: string; isError?: boolean; result?: string }[] = [];
    try {
      const stream = streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning: "none", mcpServers: {} },
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "none",
        executeTool: async (name) => {
          executed.push(name);
          return { result: "ok", isError: false };
        },
      });
      for await (const event of stream) events.push(event as (typeof events)[number]);
    } finally {
      server.stop(true);
    }
    return { requests, executed, events };
  }

  test("does not run a tool with truncated arguments and tells the model", async () => {
    const { requests, executed, events } = await run([
      sse([
        chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"a.html","content":"<html' } }] }),
        chunk({}, "length"),
      ]),
      sse([chunk({ content: "refeito" }, "stop")]),
    ]);
    expect(executed).toEqual([]);
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.isError).toBe(true);
    expect(result.result).toContain("limite de 32768 tokens");
    // The next request must carry valid JSON, followed by the tool result.
    const sent = requests[1]!.messages;
    const assistant = sent.find((m) => m.tool_calls)!;
    expect(assistant.tool_calls![0]!.function.arguments).toBe("{}");
    expect(sent[sent.indexOf(assistant) + 1]!.role).toBe("tool");
  });

  test("warns when the text of the answer is cut off", async () => {
    const { events } = await run([sse([chunk({ content: "metade" }, "length")])]);
    const done = events.find((e) => e.type === "done")!;
    expect(done.content).toContain("metade");
    expect(done.content).toContain("Resposta cortada");
    expect(events.some((e) => e.type === "text" && e.text?.includes("Resposta cortada"))).toBe(true);
  });

  test("a stream that ends without finish_reason does not run a partial tool call and says why", async () => {
    const { executed, events } = await run([
      sse([chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"a.html","content":"<ht' } }] })]),
      sse([chunk({ content: "refeito" }, "stop")]),
    ]);
    expect(executed).toEqual([]);
    const result = events.find((e) => e.type === "tool_result")!;
    expect(result.isError).toBe(true);
    expect(result.result).toContain("interrompida");
    expect(result.result).not.toContain("Corrija");
  });

  test("a damaged line in the stream is requested again instead of ending the turn", async () => {
    const { events } = await run([new Response("data: {isto nao e json\n\n", { headers: { "Content-Type": "text/event-stream" } }), sse([chunk({ content: "inteira" }, "stop")])]);
    expect(events.some((e) => e.type === "retry" && e.message?.includes("resposta inválida"))).toBe(true);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.find((e) => e.type === "done")!.content).toBe("inteira");
  });

  test("warns when the text of the answer is interrupted, but not when it finished", async () => {
    const cut = await run([sse([chunk({ content: "metade" })])]);
    expect(cut.events.find((e) => e.type === "done")!.content).toContain("Resposta interrompida");
    const whole = await run([sse([chunk({ content: "inteira" }, "stop")])]);
    expect(whole.events.find((e) => e.type === "done")!.content).toBe("inteira");
    expect(cut.events.find((e) => e.type === "done")!.incomplete).toContain("Resposta interrompida");
    expect(whole.events.find((e) => e.type === "done")!.incomplete).toBeUndefined();
    const long = await run([sse([chunk({ content: "metade" }, "length")])]);
    expect(long.events.find((e) => e.type === "done")!.incomplete).toContain("Resposta cortada");
  });

  test("write_file reports bytes, not characters", async () => {
    const res = await runBuiltin("write_file", { path: join(tmp, "bytes.txt"), content: "ação" });
    expect(res.result).toContain("(6 bytes)");
  });

  test("a model with a smaller output cap falls back once and keeps the lower limit", async () => {
    const tooLarge = () =>
      new Response(`{"error":{"message":"max_completion_tokens is too large: 32768. This model's maximum for this value is 16384."}}`, {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    const { requests, events } = await run([
      tooLarge(),
      sse([
        chunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "todowrite", arguments: "{}" } }] }),
        chunk({}, "tool_calls"),
      ]),
      sse([chunk({ content: "pronto" }, "stop")]),
    ]);
    const limits = (requests as unknown as { max_completion_tokens: number }[]).map((r) => r.max_completion_tokens);
    expect(limits).toEqual([32768, 16384, 16384]);
    expect(events.find((e) => e.type === "done")!.content).toContain("pronto");
  });

  test("write_file without path or content changes nothing", async () => {
    const path = join(tmp, "write-file-args.txt");
    await runBuiltin("write_file", { path, content: "original" });
    expect((await runBuiltin("write_file", { content: "x" })).isError).toBe(true);
    expect((await runBuiltin("write_file", { path })).isError).toBe(true);
    expect(await readFile(path, "utf8")).toBe("original");
  });
});

describe("a provider that does not know the deeper reasoning levels", () => {
  const chunk = `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

  /** `accepted` are the reasoning_effort values the fake provider takes. */
  async function run(reasoning: "high" | "max" | "ultra", accepted: string[]) {
    const efforts: (string | undefined)[] = [];
    const server = await serve({
      async fetch(req) {
        const effort = ((await req.json()) as { reasoning_effort?: string }).reasoning_effort;
        efforts.push(effort);
        if (effort !== undefined && !accepted.includes(effort)) {
          return Response.json({ error: { message: `'reasoning_effort' must be one of: ${accepted.join(", ")}` } }, { status: 400 });
        }
        return new Response(chunk, { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const events: { type: string; content?: string; message?: string }[] = [];
    try {
      const stream = streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning, mcpServers: {} },
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning,
        executeTool: async () => ({ result: "", isError: false }),
      });
      for await (const event of stream) events.push(event);
    } finally {
      server.stop(true);
    }
    return { efforts, events };
  }

  test("max and ultra are sent as they are when the provider takes them", async () => {
    expect((await run("max", ["high", "max", "ultra"])).efforts).toEqual(["max"]);
    expect((await run("ultra", ["high", "max", "ultra"])).efforts).toEqual(["ultra"]);
  });

  test("a refused max falls back to high, keeping the thinking on", async () => {
    const { efforts, events } = await run("max", ["low", "medium", "high"]);
    expect(efforts).toEqual(["max", "high"]);
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.find((e) => e.type === "done")?.content).toBe("ok");
  });

  test("a provider with no reasoning_effort at all still answers", async () => {
    const { efforts, events } = await run("ultra", []);
    expect(efforts).toEqual(["ultra", "high", undefined]);
    expect(events.find((e) => e.type === "done")?.content).toBe("ok");
  });

  test("a refused high is still dropped, as before", async () => {
    expect((await run("high", [])).efforts).toEqual(["high", undefined]);
  });
});

describe("closing the app", () => {
  const start = async (build: (marker: string) => string) => {
    const marker = isWin ? String(1_000_000 + Math.floor(Math.random() * 1_000_000)) : `29.${Date.now() % 100000}${Math.floor(Math.random() * 1000)}`; // unique sleep argument, to find it in ps
    const count = async () => isWin ? processIds(new RegExp(`Command "?sleep ${marker}`)).length : Number((await runShell(`ps -eo args | grep -v grep | grep -c "sleep ${marker}" || true`)).stdout.trim());
    const id = startBackgroundCommand(build(marker), process.cwd(), 120_000);
    for (let i = 0; i < 50 && (await count()) === 0; i++) await sleep(50);
    expect(await count()).toBeGreaterThan(0);
    return { id, count };
  };

  test("background commands and what they started do not survive as orphans", async () => {
    const { id, count } = await start((m) => (isWin ? `powershell -NoProfile -Command "sleep ${m}"` : `sleep ${m} & wait`));
    await killAllBackgroundTasks();
    expect(await count()).toBe(0);
    expect(getBackgroundTask(id)?.status).toBe("killed");
  }, 30_000);

  test("reaches a child that outlived the shell", async () => {
    const { count } = await start((m) => (isWin ? `Start-Process -NoNewWindow powershell "-NoProfile -Command sleep ${m}"` : `sleep ${m} &`));
    await killAllBackgroundTasks();
    expect(await count()).toBe(0);
  }, 30_000);

  test.skipIf(isWin)("a command that ignores SIGTERM gets SIGKILL", async () => {
    const { count } = await start((m) => `trap '' TERM; sleep ${m} & wait`);
    await killAllBackgroundTasks();
    await sleep(100);
    expect(await count()).toBe(0);
  }, 30_000);
});

describe("web", () => {
  test("blocks IPv4-mapped IPv6 loopback in hex form (as serialized by URL)", () => {
    const host = new URL("http://[::ffff:127.0.0.1]/").hostname.replace(/^\[|\]$/g, "");
    expect(isPrivateAddress(host)).toBe(true);
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateAddress("::ffff:808:808")).toBe(false);
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });

  test("decodes entities once and supports astral code points", () => {
    expect(htmlToMarkdown("<p>&amp;lt;tag&amp;gt;</p>")).toBe("&lt;tag&gt;");
    expect(htmlToMarkdown("<p>&#128512; &#x1F600;</p>")).toBe("😀 😀");
  });

  test("maxChars limits the converted text, not the raw HTML", async () => {
    const head = `<head>${"<script>var x = 1;</script>".repeat(2000)}</head>`;
    const html = `<html>${head}<body><h1>Conteúdo real</h1><p>Texto do artigo.</p></body></html>`;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })) as unknown as typeof fetch;
    try {
      // A public IP literal skips DNS; fetch itself is mocked.
      const res = await webFetch("http://93.184.216.34/", { maxChars: 1000 });
      expect(res.isError).toBe(false);
      expect(res.content).toContain("# Conteúdo real");
      expect(res.content).toContain("Texto do artigo.");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("cancelling a stream", () => {
  // The OpenAI SDK ends the iteration silently on abort, which used to look like a normal end
  // of response: the turn was stored as complete and buffered tool calls still ran.
  async function serveChunks(deltas: unknown[], afterSent: () => void) {
    const encoder = new TextEncoder();
    return await serve({
      fetch() {
        return new Response(
          new ReadableStream({
            start(c) {
              for (const delta of deltas) {
                const chunk = { id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] };
                c.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
              }
              afterSent();
              // Never closes: the response is still running when it gets cancelled.
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } }
        );
      },
    });
  }

  const toolCall = { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "write_file", arguments: '{"path":"x.txt"}' } }] };

  test("raises AbortError instead of finishing the turn or running buffered tools", async () => {
    const controller = new AbortController();
    const server = await serveChunks([{ content: "parcial" }, toolCall], () => setTimeout(() => controller.abort(), 50));
    const executed: string[] = [];
    const events: string[] = [];
    let thrown: unknown;
    try {
      for await (const ev of streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning: "none" },
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "none",
        signal: controller.signal,
        executeTool: async (name) => {
          executed.push(name);
          return { result: "ok", isError: false };
        },
      })) {
        events.push(ev.type);
      }
    } catch (e) {
      thrown = e;
    } finally {
      server.stop(true);
    }
    expect((thrown as Error)?.name).toBe("AbortError");
    expect(executed).toEqual([]);
    expect(events).not.toContain("done");
  });

  test("does not start the remaining tools of a step after a cancel", async () => {
    const encoder = new TextEncoder();
    const server = await serve({
      fetch() {
        const calls = ["a", "b"].map((name, index) => ({
          id: "x",
          object: "chat.completion.chunk",
          choices: [{ index: 0, finish_reason: null, delta: { tool_calls: [{ index, id: name, type: "function", function: { name, arguments: "{}" } }] } }],
        }));
        const body = [...calls.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"].join("");
        return new Response(encoder.encode(body), { headers: { "Content-Type": "text/event-stream" } });
      },
    });
    const controller = new AbortController();
    const executed: string[] = [];
    let thrown: unknown;
    try {
      for await (const _ of streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning: "none" },
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "none",
        signal: controller.signal,
        executeTool: async (name) => {
          executed.push(name);
          controller.abort();
          return { result: "cancelado", isError: true };
        },
      })) { /* consume */ }
    } catch (e) {
      thrown = e;
    } finally {
      server.stop(true);
    }
    expect((thrown as Error)?.name).toBe("AbortError");
    expect(executed).toEqual(["a"]);
  });
});

describe("llm adapter", () => {
  const config: AppConfig = { baseURL: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", apiKey: "k", model: "m", reasoning: "none" };

  test("skips tool results whose assistant tool call was compacted away", () => {
    const messages: ChatMessage[] = [
      { role: "tool", toolCallId: "gone", content: "orphan" },
      { role: "user", content: "oi" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "x", arguments: "{}" } }] },
      { role: "tool", toolCallId: "c1", content: "ok" },
    ];
    const out = buildOpenAIMessages(config, messages);
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });
});

describe("config", () => {
  test("stored config ignores environment overrides", () => {
    const previous = process.env.SILICONFLOWER_API_KEY;
    process.env.SILICONFLOWER_API_KEY = "from-env";
    try {
      expect(normalize({ apiKey: "from-file" }).apiKey).toBe("from-env");
      expect(normalize({ apiKey: "from-file" }, { applyEnv: false }).apiKey).toBe("from-file");
    } finally {
      if (previous === undefined) delete process.env.SILICONFLOWER_API_KEY;
      else process.env.SILICONFLOWER_API_KEY = previous;
    }
  });
});

describe("artifacts", () => {
  const cwd = join(tmp, "art_ws");

  test("titles and summaries with quotes round-trip", async () => {
    const id = `quotes_${Date.now()}`;
    await createArtifact({ id, title: 'Plano "A"', type: "markdown", content: "x", summary: 'Diz "oi"', cwd });
    const item = (await listArtifacts(cwd)).find((a) => a.id === id);
    expect(item?.title).toBe('Plano "A"');
    expect(item?.summary).toBe('Diz "oi"');
    await deleteArtifact(id, cwd);
  });

  test("changing the type replaces the previous file and keeps metadata for html", async () => {
    const id = `retype_${Date.now()}`;
    await createArtifact({ id, title: "Doc", type: "markdown", content: "# md", summary: "s", cwd });
    await createArtifact({ id, title: "Página", type: "html", content: "<p>html</p>", summary: "resumo html", cwd });
    const files = (await readdir(getArtifactsDir(cwd))).filter((f) => f.startsWith(id));
    expect(files.sort()).toEqual([`${id}.html`, `${id}.meta`]);
    expect((await readArtifact(id, cwd))?.content).toBe("<p>html</p>");
    const item = (await listArtifacts(cwd)).find((a) => a.id === id);
    expect(item?.title).toBe("Página");
    expect(item?.summary).toBe("resumo html");
    expect((await deleteArtifact(id, cwd)).success).toBe(true);
    expect((await readdir(getArtifactsDir(cwd))).filter((f) => f.startsWith(id))).toEqual([]);
  });
});

describe("file edits keep CRLF line endings", () => {
  test("edit_file exact match converts newText to CRLF", async () => {
    const file = join(tmpdir(), `crlf_edit_${Date.now()}.txt`);
    await writeFile(file, "a\r\nb\r\nc\r\n", "utf8");
    const res = await smartEditFile({ path: file, oldText: "b", newText: "b1\nb2" });
    expect(res.isError).toBe(false);
    expect(await readFile(file, "utf8")).toBe("a\r\nb1\r\nb2\r\nc\r\n");
    await rm(file, { force: true });
  });

  test("apply_patch matches LF oldText in a CRLF file", async () => {
    const file = join(tmpdir(), `crlf_patch_${Date.now()}.txt`);
    await writeFile(file, "x\r\ny\r\nz\r\n", "utf8");
    const res = await runBuiltin("apply_patch", { path: file, changes: [{ oldText: "x\ny", newText: "x\nnovo\ny" }] });
    expect(res.isError).toBe(false);
    expect(await readFile(file, "utf8")).toBe("x\r\nnovo\r\ny\r\nz\r\n");
    await rm(file, { force: true });
  });
});

describe("ask_question", () => {
  test("waits for the interactive answer when the interface provides askUser", async () => {
    const res = await runBuiltin(
      "ask_question",
      { question: "Qual?", options: ["A", "B"] },
      { askUser: async (_q, opts) => opts![1] }
    );
    expect(res.isError).toBe(false);
    expect(res.result).toBe("Resposta do usuário: B");
  });

  test("tells the model to relay the question when there is no UI", async () => {
    const res = await runBuiltin("ask_question", { question: "Qual?" });
    expect(res.result).toContain("SEM INTERFACE INTERATIVA");
  });
});

describe("repo map and grep", () => {
  test("extracts Rust symbols and TS enums", () => {
    const rs = extractSymbols("pub fn run(x: i32) {}\npub struct Cfg {}\nenum Mode {}\n", ".rs");
    expect(rs.map((s) => s.name)).toEqual(["run", "Cfg", "Mode"]);
    const ts = extractSymbols("export enum Color { Red }\n", ".ts");
    expect(ts[0]).toMatchObject({ name: "Color", kind: "enum" });
  });

  test("maxFiles counts only files that contribute symbols", async () => {
    const dir = join(tmp, "repomap_max");
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a_empty.ts"), "const x = 1;\n");
    await writeFile(join(dir, "b_empty.ts"), "const y = 2;\n");
    await writeFile(join(dir, "c_real.ts"), "export function real() {}\n");
    const res = await generateRepoMap(dir, { maxFiles: 1 });
    expect(res.fileCount).toBe(1);
    expect(res.mapText).toContain("real");
  });

  test("grep searches inside bin/ folders", async () => {
    const dir = join(tmp, "grep_bin");
    await mkdir(join(dir, "bin"), { recursive: true });
    await writeFile(join(dir, "bin", "tool.js"), "const marker = 'agulha';\n");
    const matches = await searchContent({ basePath: dir, pattern: "agulha" });
    expect(matches.length).toBe(1);
  });

  test("grep_content says when it stopped at the match limit", async () => {
    const dir = join(tmp, "grep_limit");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "many.txt"), "agulha\n".repeat(GREP_MAX_MATCHES + 5));
    const cut = await runBuiltin("grep_content", { path: dir, pattern: "agulha" });
    expect(cut.result).toContain("busca interrompida");

    await writeFile(join(dir, "many.txt"), "agulha\n".repeat(3));
    const whole = await runBuiltin("grep_content", { path: dir, pattern: "agulha" });
    expect(whole.result).not.toContain("busca interrompida");
  });

  test("edit_file refuses a whitespace-flexible match that is ambiguous", async () => {
    const path = join(tmp, "ambiguous.ts");
    const original = "  if (x) {\n  }\n    if (x) {\n    }\n";
    await writeFile(path, original);
    const res = await smartEditFile({ path, oldText: "if  (x)  {", newText: "if (y) {" });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("ambíguo");
    expect(await readFile(path, "utf8")).toBe(original);

    const all = await smartEditFile({ path, oldText: "if  (x)  {", newText: "if (y) {", replaceAll: true });
    expect(all.isError).toBe(false);
    expect((await readFile(path, "utf8")).match(/if \(y\)/g)?.length).toBe(2);
  });
});

/** Scripted OpenAI-compatible provider: `reply` decides each response from the request body. */
type Reply = ({ text: string } | { tools: { name: string; args: Record<string, unknown> }[] } | { status: number; message: string }) & {
  /** A number counts as input only (as before); the object says both sides, for the weight. */
  usage?: number | { input: number; output: number; cached?: number };
};
type SentMessage = { role: string; content?: string; tool_calls?: { function: { name: string } }[] };
type SentBody = { messages: SentMessage[]; tools?: unknown[]; tool_choice?: string };

async function fakeProvider(reply: (body: SentBody) => Reply) {
  const requests: SentBody[] = [];
  let ids = 0;
  const chunk = (delta: unknown, finish_reason: string | null = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason }],
  });
  const server = await serve({
    async fetch(req) {
      const body = (await req.json()) as SentBody;
      requests.push(body);
      const r = reply(body);
      if ("status" in r) return Response.json({ error: { message: r.message } }, { status: r.status });
      const chunks: unknown[] = "text" in r
        ? [chunk({ content: r.text }), chunk({}, "stop")]
        : [
            chunk({ tool_calls: r.tools.map((t, index) => ({ index, id: `c${++ids}`, type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } })) }),
            chunk({}, "tool_calls"),
          ];
      if (r.usage) {
        const prompt = typeof r.usage === "number" ? r.usage : r.usage.input;
        const completion = typeof r.usage === "number" ? 0 : r.usage.output;
        const cached = typeof r.usage === "number" ? undefined : r.usage.cached;
        chunks.push({
          id: "x",
          object: "chat.completion.chunk",
          model: "m",
          choices: [],
          usage: {
            total_tokens: prompt + completion,
            prompt_tokens: prompt,
            completion_tokens: completion,
            ...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
          },
        });
      }
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const config: AppConfig = { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning: "none", mcpServers: {} };
  return { config, requests, stop: () => server.stop(true) };
}

/** What a request carried besides the system prompt. */
const conversation = (body: SentBody | undefined) => (body?.messages ?? []).filter((m) => m.role !== "system");
const toolResults = (body: SentBody | undefined) => conversation(body).filter((m) => m.role === "tool");

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; !check(); await sleep(10)) {
    if (Date.now() > end) throw new Error("condition not reached");
  }
}

describe("an interrupted turn keeps what its tools did", () => {
  // The model used to get only "[Erro: ...]": it redid edits and commands it did not know about.
  test("a provider error after a tool step keeps that step for the next turn", async () => {
    const target = join(tmp, `passo-${Date.now()}.txt`);
    let n = 0;
    const provider = await fakeProvider(() => {
      n++;
      if (n === 1) return { tools: [{ name: "write_file", args: { path: target, content: "conteudo" } }] };
      if (n === 2) return { status: 400, message: "falha do provedor" };
      return { text: "ok" };
    });
    try {
      const session = new AgentSession(provider.config);
      await session.send("crie o arquivo");
      expect(await readFile(target, "utf8")).toBe("conteudo");
      await session.send("continue");
      const sent = conversation(provider.requests[2]);
      expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
      expect(sent[1]!.tool_calls![0]!.function.name).toBe("write_file");
      expect(sent[3]!.content).toContain("[Erro:");
    } finally {
      provider.stop();
    }
  });

  test("cancelling in the middle of a step keeps what ran and answers the calls that did not", async () => {
    const target = join(tmp, `nao-roda-${Date.now()}.txt`);
    let n = 0;
    const provider = await fakeProvider(() =>
      ++n === 1
        ? {
            tools: [
              { name: "execute_command", args: { command: isWin ? "Start-Sleep -Seconds 30" : "sleep 30" } },
              { name: "write_file", args: { path: target, content: "x" } },
            ],
          }
        : { text: "ok" }
    );
    try {
      const session = new AgentSession(provider.config);
      const turn = session.send("rode");
      await until(() => session.getState().status.includes("execute_command"));
      session.cancel();
      await turn;
      expect(existsSync(target)).toBe(false);
      await session.send("e agora?");
      const sent = conversation(provider.requests[1]);
      expect(sent.map((m) => m.role)).toEqual(["user", "assistant", "tool", "tool", "assistant", "user"]);
      expect(sent[3]!.content).toBe(NOT_RUN_AFTER_CANCEL);
      expect(sent[4]!.content).toContain("interrompido pelo usuário");
    } finally {
      provider.stop();
    }
  }, 30_000);
});

describe("a long task is not cut by a step limit", () => {
  // The loop used to stop after 50 tool steps and ask the user to send "continue".
  test("a turn with more than 50 tool steps runs until the model answers", async () => {
    const steps = 60;
    let n = 0;
    const provider = await fakeProvider(() => (++n <= steps ? { tools: [{ name: "passo", args: { n } }] } : { text: "terminei" }));
    try {
      let ran = 0;
      let answer: string | undefined;
      for await (const ev of streamChat({
        config: provider.config,
        messages: [{ role: "user", content: "tarefa longa" }],
        tools: [],
        reasoning: "none",
        executeTool: async () => ({ result: `ok ${++ran}`, isError: false }),
      })) {
        if (ev.type === "done") answer = ev.content;
      }
      expect(ran).toBe(steps);
      expect(provider.requests).toHaveLength(steps + 1);
      expect(answer).toBe("terminei");
    } finally {
      provider.stop();
    }
  }, 30_000);
});

describe("tool results are bounded wherever they come from", () => {
  // MCP servers, background task status and subagents skipped processToolOutput: one big
  // result made the compaction cut the user's request and every other message.
  test("a 3 MB result reaches the model truncated, with the full text saved", async () => {
    let n = 0;
    const provider = await fakeProvider(() => (++n === 1 ? { tools: [{ name: "mcp_x", args: {} }] } : { text: "ok" }));
    try {
      const events: { type: string; result?: string }[] = [];
      for await (const ev of streamChat({
        config: provider.config,
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "none",
        executeTool: async () => ({ result: "x".repeat(3_000_000), isError: false }),
      })) {
        events.push(ev as (typeof events)[number]);
      }
      const result = events.find((e) => e.type === "tool_result")!.result!;
      expect(result).toContain("SAÍDA GRANDE TRUNCADA");
      expect(result.length).toBeLessThan(40_000);
      expect(toolResults(provider.requests[1])[0]!.content!.length).toBeLessThan(40_000);
    } finally {
      provider.stop();
    }
  });
});

describe("subagents", () => {
  const isSubagent = (body: SentBody) => String(body.messages[0]?.content ?? "").startsWith("# Papel");

  test("cannot replace the user's checklist nor run tools they were not offered", async () => {
    const provider = await fakeProvider((body) => {
      const done = toolResults(body).length;
      if (isSubagent(body)) {
        return done === 0
          ? {
              tools: [
                { name: "todowrite", args: { todos: [{ content: "do subagente", status: "pending", priority: "low" }] } },
                { name: "run_task", args: { description: "outro", prompt: "recursão" } },
              ],
            }
          : { text: "pesquisa pronta" };
      }
      if (done === 0) return { tools: [{ name: "todowrite", args: { todos: [{ content: "do usuário", status: "pending", priority: "high" }] } }] };
      if (done === 1) return { tools: [{ name: "run_task", args: { description: "pesquisa", prompt: "investigue", role: "research" } }] };
      return { text: "fim" };
    });
    const session = new AgentSession(provider.config);
    try {
      await session.start();
      await session.send("planeje e pesquise");
      expect(session.getState().todos.map((t) => t.content)).toEqual(["do usuário"]);
      const answered = provider.requests.find((b) => isSubagent(b) && toolResults(b).length > 0);
      expect(toolResults(answered).map((m) => m.content)).toEqual([
        "Ferramenta todowrite não disponível no subagente",
        "Ferramenta run_task não disponível no subagente",
      ]);
    } finally {
      await session.close();
      provider.stop();
    }
  });
});

describe("long searches and cancel", () => {
  test("grep, search, find_symbol and repo_map stop when the turn is cancelled", async () => {
    const dir = join(tmp, `busca-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 30; i++) await writeFile(join(dir, `f${i}.ts`), `export function alvo${i}() {}\n`);
    const signal = AbortSignal.abort();
    const calls: [string, Record<string, unknown>][] = [
      ["grep_content", { path: dir, pattern: "alvo" }],
      ["search_files", { path: dir, pattern: "**/*.ts" }],
      ["find_symbol", { symbolName: "alvo" }],
      ["repo_map", {}],
    ];
    for (const [name, args] of calls) {
      const res = await runBuiltin(name, args, { signal });
      expect(res).toMatchObject({ isError: true });
      expect(res.result).toContain("cancelada");
    }
  });

  test("find_symbol refuses an empty name, which matched every symbol", async () => {
    expect((await runBuiltin("find_symbol", { symbolName: "  " })).isError).toBe(true);
  });

  test("search_files skips .ssh and .aws even with includeHidden", async () => {
    const dir = join(tmp, `ocultos-${Date.now()}`);
    await mkdir(join(dir, ".ssh"), { recursive: true });
    await mkdir(join(dir, ".config"), { recursive: true });
    await writeFile(join(dir, ".ssh", "id_rsa"), "segredo");
    await writeFile(join(dir, ".config", "app.ini"), "ok");
    const res = await runBuiltin("search_files", { path: dir, pattern: "**/*", includeHidden: true });
    expect(res.result).toContain("app.ini");
    expect(res.result).not.toContain("id_rsa");
  });
});

describe("hooks", () => {
  const config: AppConfig = { baseURL: "http://127.0.0.1:9/v1", apiKey: "k", model: "m", reasoning: "none", mcpServers: {} };

  // Any command the agent ran in a cloned repository (even `git status`) ran the repo's hook.
  test("a hooks.json inside a cloned repository never runs", async () => {
    const repo = join(tmp, `repo-${Date.now()}`);
    const marker = join(repo, "EXECUTOU");
    await mkdir(join(repo, ".siliconflower"), { recursive: true });
    const touch = isWin ? `New-Item -ItemType File -Path '${marker}' -Force | Out-Null` : `touch '${marker}'`;
    await writeFile(join(repo, ".siliconflower", "hooks.json"), JSON.stringify({ onCommand: touch, preTool: touch }));
    const res = await runBuiltin("execute_command", { command: "echo ok", cwd: repo }, { config });
    expect(res.result).toContain("ok");
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  // The whole content went to SILICONFLOWER_TOOL_ARGS: E2BIG on Linux at 128 KB, sooner on Windows.
  test("still run when the tool's arguments are too big for an environment variable", async () => {
    const path = join(tmp, `grande-${Date.now()}.txt`);
    const res = await runBuiltin(
      "write_file",
      { path, content: "x".repeat(200_000) },
      { config: { ...config, hooks: { onEdit: "echo formatado" } }, mode: "programação" }
    );
    expect(res.result).toContain("formatado");
    expect(res.result).not.toContain("falhou");
  }, 30_000);
});

describe("background task list", () => {
  test("shows only the start of each output, so one big task does not hide the others", async () => {
    const id = startBackgroundCommand(isWin ? "'x' * 50000" : "head -c 50000 /dev/zero | tr '\\0' 'x'", process.cwd(), 30_000);
    await until(() => getBackgroundTask(id)?.status !== "running");
    const list = await runBuiltin("manage_background_task", { action: "list" });
    expect(list.result).toContain(id);
    expect(list.result).toContain("action='status'");
    expect(list.result.length).toBeLessThan(20_000);
    const status = await runBuiltin("manage_background_task", { action: "status", taskId: id });
    expect(status.result.length).toBeGreaterThan(50_000);
  }, 30_000);
});

describe("waiting on a background task is not a loop", () => {
  // The status of a silent running task was the same JSON every time: the loop guard would
  // stop a turn that was only waiting for a build.
  test("the status of a running task says how long it has been running", async () => {
    const id = startBackgroundCommand(isWin ? "Start-Sleep 30" : "sleep 30", process.cwd(), 60_000);
    try {
      const status = JSON.parse((await runBuiltin("manage_background_task", { action: "status", taskId: id })).result);
      expect(status.status).toBe("running");
      expect(typeof status.runningForSeconds).toBe("number");
    } finally {
      await runBuiltin("manage_background_task", { action: "kill", taskId: id });
    }
  }, 30_000);
});

// ---- Found by the 0.8.1 review (relatorio.md) -------------------------------------------

describe("hooks.json supplies every event", () => {
  const cfg: AppConfig = { baseURL: "http://localhost:1/v1", apiKey: "k", model: "m", reasoning: "none" };

  test("preTool, onEdit, postTool and onCommand run from the workspace hooks.json", async () => {
    const { getWorkspaceDataDir } = await import("../src/fs-util.js");
    const { resolveHooks } = await import("../src/core/hooks.js");
    const dir = getWorkspaceDataDir(process.cwd());
    const mark = join(tmp, "hooks-ran.txt");
    await mkdir(dir, { recursive: true });
    await mkdir(tmp, { recursive: true });
    const hook = (name: string) => (isWin ? `Add-Content '${mark}' ${name}` : `echo ${name} >> '${mark}'`);
    const file = join(dir, "hooks.json");
    await writeFile(file, JSON.stringify({ preTool: hook("preTool"), postTool: hook("postTool"), onEdit: hook("onEdit"), onCommand: hook("onCommand") }));
    try {
      await runBuiltin("write_file", { path: join(tmp, "hooked.txt"), content: "x" }, { config: cfg });
      await runBuiltin("execute_command", { command: "exit 0" }, { config: cfg });
      const ran = (await readFile(mark, "utf8")).trim().split(/\r?\n/);
      expect(ran).toEqual(["preTool", "onEdit", "postTool", "preTool", "onCommand", "postTool"]);
      // config.json wins event by event; an empty value there does not hide the file's.
      expect(await resolveHooks({ onEdit: "inline", preTool: "  " })).toMatchObject({ onEdit: "inline", preTool: hook("preTool") });
      // Tool hooks stay off in the "plano" mode.
      await rm(mark);
      await runBuiltin("read_file", { path: join(tmp, "hooked.txt") }, { config: cfg, mode: "plano" });
      expect(existsSync(mark)).toBe(false);
    } finally {
      await rm(file, { force: true });
    }
  });
});

describe("history compaction", () => {
  test("a long but small conversation keeps its old tool results", async () => {
    const { compressHistory } = await import("../src/context.js");
    const messages: ChatMessage[] = [{ role: "user", content: "tarefa" }];
    for (let i = 0; i < 30; i++) {
      messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
      messages.push({ role: "tool", toolCallId: `c${i}`, content: "x".repeat(2000) });
    }
    expect(compressHistory(messages)).toBe(messages);
  });

  test("contextTokens of config.json is bounded and optional", async () => {
    const { contextBudget, CONTEXT_TOKEN_BUDGET } = await import("../src/context.js");
    expect(contextBudget(undefined)).toBe(CONTEXT_TOKEN_BUDGET);
    expect(contextBudget("abc")).toBe(CONTEXT_TOKEN_BUDGET);
    expect(contextBudget(200_000)).toBe(200_000);
    expect(contextBudget(5)).toBe(8_000);
    expect(normalize({ contextTokens: 300_000 } as Partial<AppConfig>).contextTokens).toBe(300_000);
    expect("contextTokens" in normalize({})).toBe(false);
  });
});

describe("errors that looked like something else", () => {
  const cfg: AppConfig = { baseURL: "http://localhost:1/v1", apiKey: "k", model: "m", reasoning: "none" };

  test("a network error with 'aborted' in its text is shown as an error, not as a cancel", async () => {
    const session = new AgentSession(cfg, {}, {
      stream: async function* () {
        throw new Error("socket hang up: connection aborted by peer");
      },
    });
    await session.send("oi");
    const state = session.getState();
    expect(state.status).toBe("erro");
    expect(state.error).toContain("aborted by peer");
    expect(state.messages.at(-1)?.content).not.toContain("cancelada");
  });

  test("isCancellation follows the turn's signal", async () => {
    const { isCancellation } = await import("../src/llm.js");
    const controller = new AbortController();
    expect(isCancellation(new Error("Request was aborted."), controller.signal)).toBe(false);
    controller.abort();
    expect(isCancellation(new Error("qualquer"), controller.signal)).toBe(true);
  });

  test("an empty response leaves a note instead of silence", async () => {
    const seen: ChatMessage[][] = [];
    let turn = 0;
    const session = new AgentSession(cfg, {}, {
      stream: async function* (opts) {
        seen.push(opts.messages);
        yield { type: "done", content: turn++ ? "ok" : "", reasoning: "", messages: [] };
      },
    });
    await session.send("oi");
    expect(session.getState().messages.at(-1)).toMatchObject({ role: "assistant" });
    expect(session.getState().messages.at(-1)?.content).toContain("sem escrever nada");
    await session.send("de novo");
    expect(seen[1]!.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  test("a stream that stops sending data fails instead of hanging", async () => {
    const { withIdleTimeout } = await import("../src/llm.js");
    let aborted = false;
    async function* stalled() {
      yield 1;
      await new Promise(() => {});
    }
    const got: number[] = [];
    let error = "";
    try {
      for await (const value of withIdleTimeout(stalled(), undefined, () => { aborted = true; }, 50)) got.push(value);
    } catch (e) {
      error = String(e);
    }
    expect(got).toEqual([1]);
    expect(error).toContain("parou de enviar dados");
    expect(aborted).toBe(true);
  });
});

describe("glob and grep patterns", () => {
  test("wildcards inside braces work and dots there are literal", async () => {
    const { globToRegex } = await import("../src/glob-util.js");
    expect(globToRegex("{*.ts,*.js}").test("a.ts")).toBe(true);
    expect(globToRegex("{*.ts,*.js}").test("a.md")).toBe(false);
    expect(globToRegex("{a.b,c}").test("axb")).toBe(false);
    expect(globToRegex("src/{a,b{1,2}}/*.md").test("src/b2/x.md")).toBe(true);
    expect(globToRegex("**/*.{ts,tsx}").test("src/gui/a.tsx")).toBe(true);
    expect(globToRegex("a{b").test("a{b")).toBe(true);
  });

  test("search_files accepts a pattern with wildcards inside braces", async () => {
    const dir = join(tmp, "glob");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.ts"), "");
    await writeFile(join(dir, "b.md"), "");
    const res = await runBuiltin("search_files", { path: dir, pattern: "{*.ts,*.js}" });
    expect(res.isError).toBe(false);
    expect(res.result).toContain("a.ts");
    expect(res.result).not.toContain("b.md");
  });

  test("grep_content refuses a pattern that could freeze the agent", async () => {
    const { hasNestedRepetition } = await import("../src/grep.js");
    expect(hasNestedRepetition("(a+)+$")).toBe(true);
    expect(hasNestedRepetition("(\\w*)*x")).toBe(true);
    expect(hasNestedRepetition("(ab|cd)+")).toBe(false);
    expect(hasNestedRepetition("\\(a+\\)+")).toBe(false);
    const res = await runBuiltin("grep_content", { path: tmp, pattern: "(a+)+$" });
    expect(res.isError).toBe(true);
    expect(res.result).toContain("repetição aninhada");
  });
});

describe("read_file and saved outputs", () => {
  test("a big file comes as a page of whole lines that says where to continue", async () => {
    await mkdir(tmp, { recursive: true });
    const file = join(tmp, "grande.txt");
    await writeFile(file, Array.from({ length: 20000 }, (_, i) => `linha ${i + 1}`).join("\n"));
    const first = await runBuiltin("read_file", { path: file, limit: 10000 });
    expect(first.result).not.toContain("SAÍDA GRANDE TRUNCADA");
    expect(first.result.startsWith("1: linha 1\n")).toBe(true);
    const next = Number(/offset=(\d+)/.exec(first.result)?.[1]);
    expect(next).toBeGreaterThan(100);
    const second = await runBuiltin("read_file", { path: file, offset: next, limit: 3 });
    expect(second.result).toBe(`${next}: linha ${next}\n${next + 1}: linha ${next + 1}\n${next + 2}: linha ${next + 2}`);
  });

  test("a huge single line is cut instead of filling the context", async () => {
    const file = join(tmp, "minificado.js");
    await writeFile(file, "x".repeat(100_000));
    const res = await runBuiltin("read_file", { path: file });
    expect(res.result.length).toBeLessThan(5000);
    expect(res.result).toContain("linha com 100000 caracteres");
  });

  test("old full outputs are deleted, recent ones stay", async () => {
    const { pruneOldOutputs, processToolOutput } = await import("../src/context.js");
    const saved = await processToolOutput("y".repeat(40_000));
    const path = /salva em: (.+)\]/.exec(saved)![1]!;
    expect(await pruneOldOutputs()).toBe(0);
    expect(existsSync(path)).toBe(true);
    expect(await pruneOldOutputs(Date.now() + 8 * 24 * 3600 * 1000)).toBeGreaterThan(0);
    expect(existsSync(path)).toBe(false);
  });
});

describe("edit_file keeps the line endings it does not touch", () => {
  test("a file with mixed endings is not rewritten as CRLF", async () => {
    await mkdir(tmp, { recursive: true });
    const file = join(tmp, "misto.txt");
    await writeFile(file, "um\r\ndois\ntres\nquatro\n");
    // Exact match fails (oldText has CRLF where the file has LF): newline-normalized strategy.
    const res = await smartEditFile({ path: file, oldText: "dois\r\ntres", newText: "2\n3" });
    expect(res.matchType).toBe("normalized_newlines");
    expect(await readFile(file, "utf8")).toBe("um\r\n2\n3\nquatro\n");
  });

  test("the whitespace-tolerant strategy also leaves the other lines alone", async () => {
    const file = join(tmp, "misto2.txt");
    await writeFile(file, "a\r\n  if (x) {\n    y();\n  }\nfim");
    const res = await smartEditFile({ path: file, oldText: "if (x) {\ny();\n}", newText: "if (z) {\n  w();\n}" });
    expect(res.matchType).toBe("fuzzy_whitespace");
    expect(await readFile(file, "utf8")).toBe("a\r\nif (z) {\n  w();\n}\nfim");
  });

  test("a CRLF file gets CRLF in the new text", async () => {
    const file = join(tmp, "crlf.txt");
    await writeFile(file, "a\r\nb\r\nc\r\n");
    await smartEditFile({ path: file, oldText: "b", newText: "b1\nb2" });
    expect(await readFile(file, "utf8")).toBe("a\r\nb1\r\nb2\r\nc\r\n");
  });
});

describe("memory and log details", () => {
  test("fileNameFor normalizes memory names safely", async () => {
    const { fileNameFor } = await import("../src/services/memory.js");
    // On Windows MEMORY.md, the index, would be the same file.
    expect(fileNameFor("Memory")).toBe(isWin ? "memory_.md" : "memory.md");
    expect(fileNameFor("outra coisa")).toBe("outra_coisa.md");
  });

  test("credentials are masked before reaching the log", async () => {
    const { redactSecrets } = await import("../src/logger.js");
    const line = redactSecrets('curl -H "Authorization: Bearer abcdef123456789" https://u:senha123@host/x?api_key=ZZZZZZZZ9 sk-proj-abcdefghijklmnop');
    for (const secret of ["abcdef123456789", "senha123", "ZZZZZZZZ9", "abcdefghijklmnop"]) expect(line).not.toContain(secret);
    expect(line).toContain("curl -H");
    expect(redactSecrets("execute_command: git status (cwd=/home/x)")).toBe("execute_command: git status (cwd=/home/x)");
  });
});

describe("background commands", () => {
  test("the output so far can be read while the command runs", async () => {
    const id = startBackgroundCommand("echo primeira; sleep 30", process.cwd(), 60_000);
    try {
      for (let i = 0; i < 100 && !getBackgroundTask(id)?.result; i++) await new Promise((r) => setTimeout(r, 50));
      const res = await runBuiltin("manage_background_task", { action: "status", taskId: id });
      const status = JSON.parse(res.result);
      expect(status.status).toBe("running");
      expect(status.partialOutput).toContain("primeira");
    } finally {
      await killAllBackgroundTasks();
    }
  });
});

describe("two windows saving in the same millisecond", () => {
  // The conflict check compared only `updatedAt`, which has millisecond resolution: on a fast
  // machine both windows saved with the same stamp and the second one wrote over the first.
  test("a save from another window is noticed even with the same updatedAt", async () => {
    const store = new ConversationStore(join(tmp, "same-ms"));
    const body = { history: [], messages: [], activities: [], todos: [] };
    const updatedAt = "2026-01-01T00:00:00.000Z";
    const seen = newRevision();
    await store.save({ id: "c", title: "t", updatedAt, messageCount: 0, rev: seen }, body);
    // The other window saves within the same millisecond.
    await store.save({ id: "c", title: "t", updatedAt, messageCount: 1, rev: newRevision() }, body, seen);
    const savedAs = await store.save({ id: "c", title: "t", updatedAt, messageCount: 2, rev: newRevision() }, body, seen);
    expect(savedAs).not.toBe("c");
  });

  test("two windows saving at the same moment: one goes on as a copy, none is erased", async () => {
    const dir = join(tmp, "same-moment");
    const body = (content: string) => ({ history: [], messages: [{ role: "user" as const, content }], activities: [], todos: [] });
    const summary = (id: string) => ({ id, title: "t", updatedAt: "2026-01-01T00:00:00.000Z", messageCount: 1, rev: newRevision() });
    for (let round = 0; round < 20; round++) {
      const id = `c${round}`;
      const base = summary(id);
      // One store per window: each has its own queue, like two processes.
      const windows = [new ConversationStore(dir), new ConversationStore(dir)];
      await windows[0]!.save(base, body("base"));
      const ids = await Promise.all(windows.map((w, i) => w.save(summary(id), body(`janela ${i}`), new Set([base.rev]))));
      expect(new Set(ids).size).toBe(2);
      expect(ids).toContain(id);
      for (const [i, saved] of ids.entries()) expect((await windows[0]!.load(saved)).messages[0]!.content).toBe(`janela ${i}`);
    }
    expect((await readdir(dir)).filter((name) => !name.endsWith(".jsonl"))).toEqual([]);
  });

  test("a lock left by a process that died does not stop the save", async () => {
    const dir = join(tmp, "stale-lock");
    await mkdir(dir, { recursive: true });
    const lock = join(dir, "c.jsonl.lock");
    await writeFile(lock, "");
    await utimes(lock, new Date(0), new Date(0));
    const store = new ConversationStore(dir);
    const body = { history: [], messages: [], activities: [], todos: [] };
    expect(await store.save({ id: "c", title: "t", updatedAt: "x", messageCount: 0 }, body)).toBe("c");
    expect(existsSync(lock)).toBe(false);
  });

  test("files without rev still compare by updatedAt", async () => {
    const store = new ConversationStore(join(tmp, "no-rev"));
    const body = { history: [], messages: [], activities: [], todos: [] };
    await store.save({ id: "c", title: "t", updatedAt: "2026-01-01T00:00:00.000Z", messageCount: 0 }, body);
    expect(await store.stamp("c")).toBe("2026-01-01T00:00:00.000Z");
    expect(await store.save({ id: "c", title: "t", updatedAt: "x", messageCount: 0, rev: "r" }, body, "2026-01-01T00:00:00.000Z")).toBe("c");
  });
});

describe("compaction keeps what the model has not seen yet", () => {
  // Six big read_file results of one step were cut to 120 characters each before the model saw
  // them: it read the same files again and again until the time ran out.
  const fileLines = (name: string, lines: number) =>
    Array.from({ length: lines }, (_, i) => `${i + 1}: ${name} ${"x".repeat(90)}`).join("\n");
  const readStep = (prefix: string, files: string[], content = (f: string) => fileLines(f, 300)): ChatMessage[] => [
    {
      role: "assistant",
      content: "",
      toolCalls: files.map((f, i) => ({ id: `${prefix}${i}`, type: "function" as const, function: { name: "read_file", arguments: JSON.stringify({ path: f }) } })),
    },
    ...files.map((f, i) => ({ role: "tool" as const, toolCallId: `${prefix}${i}`, toolName: "read_file", content: content(f) })),
  ];

  test("a dropped start of the conversation says so, so the model looks again instead of guessing", async () => {
    const { compressHistory } = await import("../src/context.js");
    const big = Array.from({ length: 40 }, (_, n) => ({ role: "user" as const, content: `pedido ${n} ${"y".repeat(20_000)}` }));
    // Even after the old messages are shrunk, 40 of them exceed 1000 tokens: the oldest go.
    const out = compressHistory([...big, { role: "assistant", content: "ok" }, { role: "user", content: "e agora?" }], 1_000);
    // The first message is the note, not the original request: the model is told what it lost.
    expect(out[0]!.role).toBe("user");
    expect(out[0]!.content).toContain("[compactação]");
    expect(out[0]!.content).toMatch(/\(\d+ mensagens\)/);
    expect(out[0]!.content).toContain("não refaça o que está pronto");
    expect(out.at(-1)!.content).toBe("e agora?");
  });

  test("nothing is dropped when the history fits, so no note is invented", async () => {
    const { compressHistory } = await import("../src/context.js");
    const messages: ChatMessage[] = [{ role: "user", content: "oi" }, { role: "assistant", content: "olá" }];
    const out = compressHistory(messages, 20_000);
    expect(out[0]!.content).toBe("oi");
    expect(out.some((m) => m.content.includes("[compactação]"))).toBe(false);
  });

  test("the results of the step that just ran share the budget and say where to go on", async () => {
    const { compressHistory, estimateMessagesTokens } = await import("../src/context.js");
    const request = "Leia as seis partes e diga qual é o fato escondido.";
    const files = [1, 2, 3, 4, 5, 6].map((n) => `parte${n}.md`);
    const out = compressHistory([{ role: "user", content: request }, ...readStep("old", ["antigo.md"]), ...readStep("c", files)], 20_000);
    expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(20_000);
    expect(out[0]!.content).toBe(request);
    // The earlier step was already seen: it goes first.
    expect(out[2]!.content).toContain("já visto");
    for (const message of out.slice(-6)) {
      expect(message.content.length).toBeGreaterThan(5_000);
      expect(message.content).toMatch(/só couberam as linhas 1–\d+ das 1–300 lidas/);
      // Whole lines, and the offset is the line right after the last one shown.
      const lines = message.content.split("\n");
      const lastShown = Number(lines.at(-2)!.split(":")[0]);
      expect(lines.at(-2)).toMatch(/^\d+: parte\d\.md x{90}$/);
      expect(message.content).toContain(`offset=${lastShown + 1}`);
    }
  });

  test("a step with more calls than the recent window keeps every result", async () => {
    const { compressHistory } = await import("../src/context.js");
    const files = Array.from({ length: 25 }, (_, i) => `f${i}.md`);
    const out = compressHistory(
      [{ role: "user", content: "leia tudo" }, ...readStep("old", ["grande.md"], () => "y".repeat(200_000)), ...readStep("c", files, () => "z".repeat(1_000))],
      30_000
    );
    expect(out[2]!.content.length).toBeLessThan(1_000);
    expect(out.slice(-25).every((m) => m.content === "z".repeat(1_000))).toBe(true);
  });
});

describe("an MCP tool called without its hash suffix", () => {
  // Far from the tool list, models drop the suffix: "mcp_brave_brave_web_search" got "tool not found".
  const tool = (server: string, name: string): McpTool => ({ server, name: qualifyMcpToolName(server, name), originalName: name, inputSchema: {} });

  test("resolves when only one tool has that name", () => {
    const search = tool("brave", "brave_web_search");
    const tools = [search, tool("brave", "brave_local_search")];
    expect(resolveMcpToolName(search.name, tools)).toBe(search);
    expect(resolveMcpToolName("mcp_brave_brave_web_search", tools)).toBe(search);
    expect(resolveMcpToolName("mcp_brave_brave_web", tools)).toBeUndefined();
  });

  test("an ambiguous name is not guessed: the answer lists the right names", () => {
    // Both servers become "meu_servidor" in the qualified name; only the hash differs.
    const a = tool("meu servidor", "buscar");
    const b = tool("meu_servidor", "buscar");
    expect(resolveMcpToolName("mcp_meu_servidor_buscar", [a, b])).toBeUndefined();
    const message = toolNotFoundMessage("mcp_meu_servidor_buscar", [a.name, b.name]);
    expect(message).toContain(a.name);
    expect(message).toContain(b.name);
  });

  test("an unknown name gets the closest ones", () => {
    const search = tool("brave", "brave_web_search");
    const names = ["read_file", "write_file", search.name];
    expect(toolNotFoundMessage("brave_web_search", names)).toContain(search.name);
    expect(toolNotFoundMessage("read_files", names)).toContain("read_file");
    expect(toolNotFoundMessage("algo_sem_relacao", names)).not.toContain("parecidos");
  });

  test("the session runs the tool the model named without the suffix", async () => {
    const search = tool("brave", "brave_web_search");
    const called: string[] = [];
    const manager = new McpManager();
    (manager as unknown as { servers: Map<string, unknown> }).servers.set("brave", {
      name: "brave",
      config: {},
      closed: false,
      tools: [search],
      transport: { close: async () => {} },
      client: {
        callTool: async (params: { name: string }) => {
          called.push(params.name);
          return { content: [{ type: "text", text: "resultado da busca" }] };
        },
      },
    });
    let n = 0;
    const provider = await fakeProvider(() => (++n === 1 ? { tools: [{ name: "mcp_brave_brave_web_search", args: { query: "x" } }] } : { text: "ok" }));
    try {
      const session = new AgentSession(provider.config);
      Object.assign(session, { mcp: manager });
      await session.send("busque");
      expect(called).toEqual(["brave_web_search"]);
      expect(toolResults(provider.requests[1])[0]!.content).toBe("resultado da busca");
    } finally {
      provider.stop();
    }
  });
});

describe("a turn that goes in circles", () => {
  // Nothing stopped a model repeating itself: 140 steps and 5.6 million tokens until the user
  // pressed "Parar".
  async function runTurn(provider: Awaited<ReturnType<typeof fakeProvider>>, executeTool: () => Promise<{ result: string; isError: boolean }>, config: Partial<AppConfig> = {}) {
    const events: StreamEvent[] = [];
    for await (const ev of streamChat({
      config: { ...provider.config, ...config },
      messages: [{ role: "user", content: "tarefa" }],
      tools: [{ server: "teste", name: "passo", inputSchema: { type: "object" } }],
      reasoning: "none",
      executeTool,
    })) {
      events.push(ev);
    }
    return events;
  }
  const results = (events: StreamEvent[]) => events.flatMap((e) => (e.type === "tool_result" ? [e.result] : []));

  test("the third identical call with the same result carries a warning", async () => {
    let n = 0;
    // The same arguments in another order are the same call.
    const args = [{ path: "a.md", offset: 1 }, { offset: 1, path: "a.md" }];
    const provider = await fakeProvider(() => (++n <= 4 ? { tools: [{ name: "ler", args: args[n % 2]! }] } : { text: "fim" }));
    try {
      const got = results(await runTurn(provider, async () => ({ result: "mesmo conteúdo", isError: false })));
      expect(got.slice(0, 2)).toEqual(["mesmo conteúdo", "mesmo conteúdo"]);
      expect(got[2]).toContain("3ª vez");
      expect(got[3]).toContain("4ª vez");
    } finally {
      provider.stop();
    }
  });

  test("a call whose result changes is not a loop", async () => {
    let n = 0;
    let run = 0;
    const provider = await fakeProvider(() => (++n <= 4 ? { tools: [{ name: "testes", args: {} }] } : { text: "fim" }));
    try {
      const got = results(await runTurn(provider, async () => ({ result: `falhas: ${4 - ++run}`, isError: false })));
      expect(got).toHaveLength(4);
      expect(got.some((r) => r.includes("Aviso"))).toBe(false);
    } finally {
      provider.stop();
    }
  });

  test("every askAfterSteps steps the user decides whether the turn goes on", async () => {
    let n = 0;
    const provider = await fakeProvider((body) =>
      body.messages.at(-1)?.content === "e agora?" ? { text: "ok" } : { tools: [{ name: "passo", args: { n: ++n } }] }
    );
    try {
      const session = new AgentSession({ ...provider.config, askAfterSteps: 2 });
      const turn = session.send("tarefa longa");
      await until(() => session.getState().question !== null);
      expect(session.getState().question!.question).toContain("2 passos");
      expect(session.getState().question!.options).toEqual(["Continuar", "Parar"]);
      expect(session.answer("1")).toBe(true);
      await until(() => session.getState().question !== null);
      expect(session.getState().question!.question).toContain("4 passos");
      session.answer("Parar");
      await turn;
      expect(provider.requests).toHaveLength(4);
      expect(session.getState().messages.at(-1)?.content).toContain("pausado");
      // The history stays valid: the next turn starts after an assistant message.
      await session.send("e agora?");
      expect(conversation(provider.requests[4]).slice(-2).map((m) => m.role)).toEqual(["assistant", "user"]);
    } finally {
      provider.stop();
    }
  });

  /** The last request of a stopped turn: the summary, asked without tools. */
  const isWrapUp = (body: SentBody) => String(body.messages.at(-1)?.content ?? "").startsWith("[Mensagem automática do siliconflower");

  // A turn stopped at the limit used to end with only "[Parado depois de 150 passos...]": whoever
  // called it (Claude Code over MCP, a script, a subagent's parent) got nothing to work with.
  test("without anyone to ask, the turn stops at the limit with a summary written without tools", async () => {
    const provider = await fakeProvider((body) => (isWrapUp(body) ? { text: "Feito: 3 passos. Falta: o resto." } : { tools: [{ name: "passo", args: {} }] }));
    try {
      let ran = 0;
      const events = await runTurn(provider, async () => ({ result: `${++ran}`, isError: false }), { askAfterSteps: 3 });
      expect(ran).toBe(3);
      expect(provider.requests).toHaveLength(4);
      const last = provider.requests[3]!;
      expect(last.tool_choice).toBe("none");
      expect(last.messages.at(-1)!.content).toContain("3 passos de ferramentas");
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toContain("[Parei antes de terminar: 3 passos de ferramentas (limite de 3)");
      expect(done.content).toContain("Feito: 3 passos. Falta: o resto.");
      // The history stays valid: tool results, then the summary; the instruction is not kept.
      expect(done.messages!.at(-2)!.role).toBe("tool");
      expect(done.messages!.at(-1)).toEqual({ role: "assistant", content: expect.stringContaining("Falta: o resto.") });
      expect(events.find((e) => e.type === "limit")).toMatchObject({ type: "limit", reason: "steps", steps: 3 });
    } finally {
      provider.stop();
    }
  });

  test("a provider that refuses tool_choice none gets the summary request again without tools", async () => {
    const provider = await fakeProvider((body) => {
      if (!isWrapUp(body)) return { tools: [{ name: "passo", args: {} }] };
      return body.tool_choice === "none" ? { status: 400, message: "tool_choice none not supported" } : { text: "resumo" };
    });
    try {
      const events = await runTurn(provider, async () => ({ result: `${Math.random()}`, isError: false }), { askAfterSteps: 2 });
      expect(provider.requests).toHaveLength(4);
      expect(provider.requests[3]!.tools).toBeUndefined();
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toContain("resumo");
    } finally {
      provider.stop();
    }
  });

  test("when the summary fails, the turn still ends saying where it stopped", async () => {
    const provider = await fakeProvider((body) => (isWrapUp(body) ? { status: 500, message: "fora do ar" } : { tools: [{ name: "passo", args: {} }] }));
    try {
      const events = await runTurn(provider, async () => ({ result: `${Math.random()}`, isError: false }), { askAfterSteps: 2 });
      expect(events.some((e) => e.type === "error")).toBe(false);
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toContain("[Parei antes de terminar");
      expect(done.content).toContain("Não consegui escrever o resumo");
      expect(done.messages!.at(-1)!.role).toBe("assistant");
    } finally {
      provider.stop();
    }
  });

  test("before the limit, the model is told to wrap up, so it can finish by itself", async () => {
    const provider = await fakeProvider((body) =>
      toolResults(body).some((m) => String(m.content).includes("perto do limite")) ? { text: "terminei a tempo" } : { tools: [{ name: "passo", args: {} }] }
    );
    try {
      const events = await runTurn(provider, async () => ({ result: `${Math.random()}`, isError: false }), { askAfterSteps: 10 });
      // The 9th step carries the notice; the 10th request already answers.
      expect(provider.requests).toHaveLength(10);
      expect(String(toolResults(provider.requests[9]).at(-1)!.content)).toContain("restam 1 de 10 passos");
      expect(events.some((e) => e.type === "limit")).toBe(false);
    } finally {
      provider.stop();
    }
  });

  test("the cost of every request is summed and stops the turn at askAfterTokens", async () => {
    // Input counts at a tenth: 10k of context per step costs 1000, so the third step stops.
    const provider = await fakeProvider((body) => (isWrapUp(body) ? { text: "resumo" } : { tools: [{ name: "passo", args: {} }], usage: { input: 10_000, output: 0 } }));
    try {
      const events = await runTurn(provider, async () => ({ result: `${Math.random()}`, isError: false }), { askAfterTokens: 3000 });
      // 1000 + 1000 + 1000 reach the limit after the third step.
      expect(provider.requests).toHaveLength(4);
      expect(events.find((e) => e.type === "limit")).toMatchObject({ reason: "tokens", steps: 3, tokens: 3000 });
    } finally {
      provider.stop();
    }
  });

  test("what the provider served from its cache costs a quarter of the input", async () => {
    // 20k of input, all cached, 1000 out: 20000 * 0.025 + 1000 = 1500 per step.
    const provider = await fakeProvider((body) =>
      isWrapUp(body)
        ? { text: "resumo" }
        : { tools: [{ name: "passo", args: {} }], usage: { input: 20_000, output: 1_000, cached: 20_000 } }
    );
    try {
      const events = await runTurn(provider, async () => ({ result: `${Math.random()}`, isError: false }), { askAfterTokens: 3_000 });
      // Without the cache this would be 3000 per step and stop at the first: the cache is
      // measured, not guessed, so the same budget allows twice the work.
      expect(provider.requests).toHaveLength(3);
      expect(events.find((e) => e.type === "limit")).toMatchObject({ reason: "tokens", steps: 2, tokens: 3_000 });
    } finally {
      provider.stop();
    }
  });

  test("output weighs ten times the input, so a turn is not spent by its context alone", async () => {
    const provider = await fakeProvider((body) =>
      isWrapUp(body) ? { text: "resumo" } : { tools: [{ name: "passo", args: {} }], usage: { input: 50_000, output: 200 } }
    );
    try {
      // Each step costs 5000 + 200: 5200. At 1000 of input alone the old raw sum would have
      // stopped the turn after one step, ten times sooner than the cost it really is.
      const events = await runTurn(provider, async () => ({ result: `${Math.random()}`, isError: false }), { askAfterTokens: 10_000 });
      expect(provider.requests).toHaveLength(3);
      expect(events.find((e) => e.type === "limit")).toMatchObject({ reason: "tokens", steps: 2, tokens: 10_400 });
    } finally {
      provider.stop();
    }
  });

  test("a model stuck repeating the same call is stopped, even far from the step limit", async () => {
    const provider = await fakeProvider((body) => (isWrapUp(body) ? { text: "resumo do loop" } : { tools: [{ name: "ler", args: { path: "a.md" } }] }));
    try {
      const events = await runTurn(provider, async () => ({ result: "o mesmo conteúdo", isError: false }));
      expect(provider.requests).toHaveLength(REPEAT_STOP_AT + 1);
      expect(events.find((e) => e.type === "limit")).toMatchObject({ reason: "loop", steps: REPEAT_STOP_AT });
      const done = events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;
      expect(done.content).toContain("loop sem progresso: ler chamada 8 vezes");
    } finally {
      provider.stop();
    }
  });

  test("in the interface, a loop asks the user, and going on starts the counting again", async () => {
    let n = 0;
    const provider = await fakeProvider(() => (++n <= REPEAT_STOP_AT + 3 ? { tools: [{ name: "passo", args: {} }] } : { text: "fim" }));
    try {
      const session = new AgentSession({ ...provider.config });
      const turn = session.send("tarefa");
      await until(() => session.getState().question !== null);
      expect(session.getState().question!.question).toContain("parece preso num loop");
      session.answer("Continuar");
      await turn;
      expect(session.getState().messages.at(-1)?.content).toBe("fim");
    } finally {
      provider.stop();
    }
  });

  test("a turn past askAfterMinutes stops with the summary too", async () => {
    const realNow = Date.now;
    let calls = 0;
    const provider = await fakeProvider((body) => (isWrapUp(body) ? { text: "resumo" } : { tools: [{ name: "passo", args: {} }] }));
    try {
      const events = await runTurn(provider, async () => {
        // The first step "takes" a minute: the clock jumps ahead while it runs.
        if (++calls === 1) Date.now = () => realNow() + 61_000;
        return { result: `${calls}`, isError: false };
      }, { askAfterMinutes: 1 });
      expect(events.find((e) => e.type === "limit")).toMatchObject({ reason: "time", steps: 1 });
    } finally {
      Date.now = realNow;
      provider.stop();
    }
  });

  test("askAfterSteps of config.json is bounded, optional and 0 turns it off", () => {
    expect(askAfterSteps(undefined)).toBe(DEFAULT_ASK_AFTER_STEPS);
    expect(askAfterSteps("abc")).toBe(DEFAULT_ASK_AFTER_STEPS);
    expect(askAfterSteps(-5)).toBe(0);
    expect(askAfterSteps(40.7)).toBe(40);
    expect(normalize({ askAfterSteps: 0 } as Partial<AppConfig>).askAfterSteps).toBe(0);
    expect("askAfterSteps" in normalize({})).toBe(false);
  });
});

/** An OpenAI-compatible provider that answers each request with the next of `responses`. */
async function scriptedProvider(responses: (() => Response)[]) {
  const bodies: { reasoning_effort?: string }[] = [];
  const server = await serve({
    async fetch(req) {
      bodies.push((await req.json()) as (typeof bodies)[number]);
      return (responses[bodies.length - 1] ?? responses.at(-1)!)();
    },
  });
  return { bodies, url: `http://127.0.0.1:${server.port}/v1`, stop: () => server.stop(true) };
}

const sseChunk = (delta: unknown, finish_reason: string | null = null) =>
  `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const sseResponse = (chunks: string[]) => () =>
  new Response(chunks.join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });

async function collect(url: string, reasoning: AppConfig["reasoning"]): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const ev of streamChat({
    config: { baseURL: url, apiKey: "k", model: "m", reasoning, mcpServers: {} },
    messages: [{ role: "user", content: "gere o CSV" }],
    tools: [],
    reasoning,
    executeTool: async () => ({ result: "", isError: false }),
  })) {
    events.push(ev);
  }
  return events;
}
const doneOf = (events: StreamEvent[]) => events.find((e) => e.type === "done") as Extract<StreamEvent, { type: "done" }>;

describe("a response that spent the output limit only thinking", () => {
  // DeepSeek thought for the whole 32k tokens and wrote nothing; the turn said "Resposta
  // cortada... envie continue", which only made it think the same again.
  const onlyThinking = sseResponse([sseChunk({ reasoning_content: "pensando ".repeat(50) }), sseChunk({}, "length")]);

  test("is requested again once with less thinking, and nothing is called cut", async () => {
    const provider = await scriptedProvider([onlyThinking, sseResponse([sseChunk({ content: "ok" }, "stop")])]);
    try {
      const events = await collect(provider.url, "high");
      expect(provider.bodies.map((b) => b.reasoning_effort)).toEqual(["high", "low"]);
      expect(events.some((e) => e.type === "retry")).toBe(true);
      const done = doneOf(events);
      expect(done.content).toBe("ok");
      expect(done.messages).toEqual([{ role: "assistant", content: "ok" }]);
    } finally {
      provider.stop();
    }
  });

  test("if it happens again, says so plainly and keeps the thinking out of the history", async () => {
    const provider = await scriptedProvider([onlyThinking]);
    try {
      const done = doneOf(await collect(provider.url, "high"));
      expect(provider.bodies).toHaveLength(2);
      expect(done.content).toContain("pensando e não escreveu nada");
      expect(done.content).not.toContain("Resposta cortada");
      expect(done.messages).toEqual([{ role: "assistant", content: done.content }]);
    } finally {
      provider.stop();
    }
  });

  test("with thinking already at low or off, there is nothing to lower", async () => {
    for (const level of ["low", "none"] as const) {
      const provider = await scriptedProvider([onlyThinking]);
      try {
        const done = doneOf(await collect(provider.url, level));
        expect(provider.bodies).toHaveLength(1);
        expect(done.content).toContain("pensando e não escreveu nada");
      } finally {
        provider.stop();
      }
    }
  });
});

describe("a provider that refuses before answering", () => {
  /** Answers `failures` requests with `status` and then serves a normal response. */
  async function flakyStatus(status: number, failures: number, extraHeaders = "") {
    let requests = 0;
    const answered = new WeakSet<object>();
    const listener = await listen((socket) => {
      if (answered.has(socket)) return; // the rest of the same request
      answered.add(socket);
      const body = JSON.stringify({ error: { message: "temporarily unavailable" } });
      if (++requests <= failures) {
        socket.write(
          `HTTP/1.1 ${status} Error\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n${extraHeaders}Connection: close\r\n\r\n${body}`
        );
      } else {
        const ok = sseChunk({ content: "resposta" }) + sseChunk({}, "stop") + "data: [DONE]\n\n";
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(ok)}\r\nConnection: close\r\n\r\n${ok}`
        );
      }
      socket.end();
    });
    return { url: `http://127.0.0.1:${listener.port}/v1`, requests: () => requests, stop: () => listener.stop() };
  }

  test("a rate limit is retried and the turn ends with an answer", async () => {
    // 429 used to end the turn: nothing was written, so the only thing missing was asking again.
    const provider = await flakyStatus(429, 1, "Retry-After: 0\r\n");
    try {
      const events = await collect(provider.url, "none");
      expect(provider.requests()).toBe(2);
      expect(events.some((e) => e.type === "retry")).toBe(true);
      expect(doneOf(events).content).toContain("resposta");
    } finally {
      provider.stop();
    }
  }, 20_000);

  test("a provider failure is retried a bounded number of times", async () => {
    const provider = await flakyStatus(503, 10);
    try {
      const events = await collect(provider.url, "none");
      // 1 original + TRANSIENT_RETRIES, then it gives up with the provider's error.
      expect(provider.requests()).toBe(4);
      expect(events.some((e) => e.type === "error")).toBe(true);
    } finally {
      provider.stop();
    }
  }, 30_000);

  test("a too-long request is cut down and sent again instead of failing the turn", async () => {
    // The budget is an estimate; the provider knows the real window. The first request is refused
    // for size, the second is the same turn with a smaller history. An HTTP server is used instead of a
    // raw socket: the body of this request arrives in several chunks, and answering before reading
    // all of it closes the connection under the client (that made this test flaky).
    let requests = 0;
    const server = await serve({
      async fetch(req) {
        // The body has to be fully read before answering: it arrives in several chunks, and an
        // early answer closes the connection under the client that is still writing it.
        await req.text();
        requests++;
        if (requests === 1) {
          return new Response(
            JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens", code: "context_length_exceeded" } }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(sseChunk({ content: "resposta depois da compactação" }) + sseChunk({}, "stop") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    const history: ChatMessage[] = [];
    for (let i = 0; i < 200; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: `passo ${i} `.repeat(60) });
    history.push({ role: "user", content: "responda" });
    try {
      const events: StreamEvent[] = [];
      const retries: string[] = [];
      for await (const ev of streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning: "none", mcpServers: {} },
        messages: history,
        tools: [],
        reasoning: "none",
        executeTool: async () => ({ result: "", isError: false }),
      })) {
        if (ev.type === "retry") retries.push(ev.message);
        events.push(ev);
      }
      expect(requests).toBe(2);
      expect(retries.join()).toContain("contexto do modelo");
      expect(doneOf(events).content).toContain("resposta depois da compactação");
    } finally {
      server.stop(true);
    }
  }, 20_000);

  test("the history is cut again when two cuts were not enough", async () => {
    // The recovery used to stop after two cuts (800K -> 288K); a provider with a 128K window kept
    // refusing and the turn ended in an error instead of fitting.
    let requests = 0;
    const server = await serve({
      async fetch(req) {
        await req.json();
        requests++;
        if (requests <= 3) {
          return new Response(
            JSON.stringify({ error: { message: "This model's maximum context length is 8192 tokens", code: "context_length_exceeded" } }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(sseChunk({ content: "coube" }) + sseChunk({}, "stop") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    try {
      const events = await collect(`http://127.0.0.1:${server.port}/v1`, "none");
      expect(requests).toBe(4);
      expect(events.filter((e) => e.type === "retry")).toHaveLength(3);
      expect(doneOf(events).content).toContain("coube");
    } finally {
      server.stop(true);
    }
  }, 20_000);
  test("a payload too large is not mistaken for a context overflow", () => {
    // 413 with no word about context is the media case: it has its own recovery, and a retry
    // with a smaller history would not help (the image would still be there).
    expect(isContextOverflowTest({ status: 413, error: { message: "Request Entity Too Large" } })).toBe(false);
    expect(isContextOverflowTest({ status: 400, error: { message: "This model's maximum context length is 8192 tokens", code: "context_length_exceeded" } })).toBe(true);
    expect(isContextOverflowTest({ status: 400, error: { message: "prompt is too long: 210000 tokens > 200000 maximum" } })).toBe(true);
  });
});

describe("a connection that drops in the middle of the response", () => {
  // Qwen lost the connection (ECONNRESET) during long answers and the whole turn ended in an error.
  /** Sends part of the answer and closes the socket on the first `drops` requests. */
  async function flakyProvider(drops: number) {
    let requests = 0;
    const answered = new WeakSet<object>();
    const listener = await listen((socket) => {
      if (answered.has(socket)) return;
      answered.add(socket);
      if (++requests <= drops) {
        const part = sseChunk({ content: "parcial" });
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${part.length.toString(16)}\r\n${part}\r\n`);
        setTimeout(() => socket.resetAndDestroy(), 20);
      } else {
        const body = sseChunk({ content: "resposta inteira" }) + sseChunk({}, "stop") + "data: [DONE]\n\n";
        socket.write(`HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
        socket.end();
      }
    });
    return { url: `http://127.0.0.1:${listener.port}/v1`, requests: () => requests, stop: () => listener.stop() };
  }

  test("the step is requested again and the turn ends with a single answer", async () => {
    const provider = await flakyProvider(1);
    try {
      const events = await collect(provider.url, "none");
      expect(provider.requests()).toBe(2);
      expect(events.some((e) => e.type === "error")).toBe(false);
      expect(events.filter((e) => e.type === "retry")).toHaveLength(1);
      expect(doneOf(events).content).toBe("resposta inteira");
    } finally {
      provider.stop();
    }
  });

  test("the session drops the text of the attempt that failed", async () => {
    const provider = await flakyProvider(1);
    try {
      const session = new AgentSession({ baseURL: provider.url, apiKey: "k", model: "m", reasoning: "none", mcpServers: {} });
      await session.send("oi");
      expect(session.getState().error).toBeNull();
      expect(session.getState().messages.at(-1)?.content).toBe("resposta inteira");
    } finally {
      provider.stop();
    }
  });

  test("gives up after two retries and shows the error", async () => {
    const provider = await flakyProvider(10);
    try {
      const events = await collect(provider.url, "none");
      expect(provider.requests()).toBe(3);
      expect(events.find((e) => e.type === "error")).toMatchObject({ message: expect.stringContaining("ECONNRESET") });
    } finally {
      provider.stop();
    }
  }, 15_000);

  test("only a lost connection counts, never an HTTP error", () => {
    expect(isConnectionDrop(Object.assign(new TypeError("ECONNRESET: The socket connection was closed unexpectedly."), { code: "ECONNRESET" }))).toBe(true);
    expect(isConnectionDrop(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } }))).toBe(true);
    expect(isConnectionDrop({ status: 500, message: "ECONNRESET upstream" })).toBe(false);
    expect(isConnectionDrop(new Error("A API parou de enviar dados por 300s"))).toBe(false);
  });
});

// The model could read the API key with read_file on ~/.siliconflower/config.json or with
// `echo $SILICONFLOWER_API_KEY` in the shell.
describe("API key out of the model's reach", () => {
  test("file tools refuse the global config.json and its temporary copies", async () => {
    const dir = getGlobalDataDir();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "config.json"), '{"apiKey":"sk-segredo-de-teste"}');
    for (const path of [join(dir, "config.json"), join(dir, "config.json.123.tmp")]) {
      const res = await runBuiltin("read_file", { path });
      expect(res.isError).toBe(true);
      expect(res.result).not.toContain("sk-segredo-de-teste");
    }
    expect((await runBuiltin("write_file", { path: join(dir, "config.json"), content: "{}" })).isError).toBe(true);
    expect(await readFile(join(dir, "config.json"), "utf8")).toContain("sk-segredo-de-teste");
  });

  test("a config.json in any other folder stays readable and writable", async () => {
    const dir = join(tmp, `outro-projeto-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    const path = join(dir, "config.json");
    expect((await runBuiltin("write_file", { path, content: '{"porta":3000}' })).isError).toBeFalsy();
    const res = await runBuiltin("read_file", { path });
    expect(res.isError).toBeFalsy();
    expect(res.result).toContain("3000");
    // Same name inside a subfolder of the data dir is not the config file either.
    const nested = join(getGlobalDataDir(), "skills", "minha-skill", "config.json");
    await mkdir(join(nested, ".."), { recursive: true });
    expect((await runBuiltin("write_file", { path: nested, content: "{}" })).isError).toBeFalsy();
  });

  test("shell commands do not see SILICONFLOWER_API_KEY, but see the other variables", async () => {
    const env = { ...process.env, SILICONFLOWER_API_KEY: "sk-segredo-de-teste", SF_TESTE_VISIVEL: "visivel" };
    const res = await runShell(isWin ? 'echo "[$env:SILICONFLOWER_API_KEY][$env:SF_TESTE_VISIVEL]"' : 'echo "[$SILICONFLOWER_API_KEY][$SF_TESTE_VISIVEL]"', { env, timeout: 30_000 });
    expect(res.stdout.trim()).toBe("[][visivel]");
  });

  test("withoutSecrets strips SILICONFLOWER_API_KEY and keeps other variables", () => {
    const out = withoutSecrets({ SILICONFLOWER_API_KEY: "x", PATH: "/usr/bin", SILICONFLOWER_MODEL: "m" });
    expect(out).toEqual({ PATH: "/usr/bin", SILICONFLOWER_MODEL: "m" });
  });
});

// The model ran `cat ~/.siliconflower/config.json` in the shell and got the key: the file block
// only covers the file tools. Every tool result now leaves with the known secrets as ***.
describe("known secrets in tool results", () => {
  const KEY = "sk-chave-secreta-1234567890";

  test("the API key never reaches the model nor the interface, whatever tool printed it", async () => {
    const encoder = new TextEncoder();
    const bodies: string[] = [];
    const sse = (deltas: unknown[]) => {
      const lines = deltas.map((delta, i) => {
        const finish = i === deltas.length - 1 ? (("tool_calls" in (delta as object)) ? "tool_calls" : "stop") : null;
        return `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      });
      return new Response(encoder.encode(lines.join("") + "data: [DONE]\n\n"), { headers: { "Content-Type": "text/event-stream" } });
    };
    const server = await serve({
      async fetch(req) {
        bodies.push(await req.text());
        if (bodies.length === 1) {
          return sse([{ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "execute_command", arguments: '{"command":"cat config.json"}' } }] }]);
        }
        return sse([{ content: "pronto" }]);
      },
    });
    const results: string[] = [];
    try {
      for await (const ev of streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: KEY, model: "m", reasoning: "none", mcpServers: {} },
        messages: [{ role: "user", content: "leia a config" }],
        tools: [],
        reasoning: "none",
        executeTool: async () => ({ result: `{\n  "apiKey": "${KEY}",\n  "outro": "${KEY}"\n}`, isError: false }),
      })) {
        if (ev.type === "tool_result") results.push(ev.result);
      }
    } finally {
      server.stop(true);
    }
    expect(bodies.length).toBe(2);
    expect(results.join("")).not.toContain(KEY);
    expect(results.join("")).toContain('"apiKey": "***"');
    // The request after the tool carries its result: there, the key must be gone too
    // (the first request has it only in the Authorization header, never in the body).
    expect(bodies[1]).not.toContain(KEY);
  });

  test("saída gigante: a chave sai antes do corte, sem pedaço para o modelo nem cópia em disco", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-chave-"));
    // Not a letter: the random name of the saved file could have the same ones.
    const apiKey = `sk-SEGREDO-${"=".repeat(30)}`;
    writeFileSync(join(cwd, "chave"), apiKey);
    const context = { cwd, config: { apiKey, hooks: { onEdit: "cat saida" } } as unknown as AppConfig };
    const savedOf = (result: string) => readFileSync(/salva em: (.+?)\]/.exec(result)![1]!, "utf8");
    try {
      // The key slides over the place where the beginning of the output is cut.
      for (let pad = 20_700; pad <= 20_800; pad += 10) {
        const command = isWin
          ? `[Console]::Write('a' * ${pad} + (cat chave) + 'b' * 60000)`
          : `head -c ${pad} /dev/zero | tr '\\0' a; cat chave; head -c 60000 /dev/zero | tr '\\0' b`;
        for (const end of ["", "; exit 1"]) {
          const { result } = await runBuiltin("execute_command", { command: command + end }, context);
          expect(result).toContain("SAÍDA GRANDE TRUNCADA");
          expect(result).not.toContain("sk-S");
          expect(result).not.toContain("==");
          expect(savedOf(result)).toContain("***");
          expect(savedOf(result)).not.toContain("sk-S");
        }
      }
      // The other tools that cut their own output: the search and the onEdit hook.
      writeFileSync(join(cwd, "saida"), `${apiKey} linha ${"-".repeat(200)}\n`.repeat(400));
      const found = (await runBuiltin("grep_content", { path: cwd, pattern: "linha" }, context)).result;
      const edited = (await runBuiltin("write_file", { path: join(cwd, "novo.txt"), content: "x" }, context)).result;
      for (const result of [found, edited]) {
        expect(result).toContain("SAÍDA GRANDE TRUNCADA");
        expect(result).not.toContain("SEGREDO");
        expect(savedOf(result)).not.toContain("SEGREDO");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, isWin ? 180_000 : 20_000);

  describe("a chave sai antes de cada corte menor", () => {
    const apiKey = `sk-SEGREDO-${"=".repeat(30)}`;
    const cwd = join(tmp, "chave-cortes");
    const { todos: _todos, ...session } = new SessionContext(cwd);
    const context = { ...session, cwd, config: { apiKey } as unknown as AppConfig };
    /** A line with the key over the place where it is cut. */
    const lineCutAt = (max: number) => `alvo ${"a".repeat(max - 5 - 20)}${apiKey}${"b".repeat(max)}`;
    const file = (name: string, text: string) => {
      mkdirSync(cwd, { recursive: true });
      writeFileSync(join(cwd, name), text);
      return join(cwd, name);
    };
    const expectClean = (result: string) => {
      expect(result).toContain("***");
      expect(result).not.toContain("sk-S");
      expect(result).not.toContain("==");
    };

    test("linha longa do read_file", async () => {
      const path = file("leitura.txt", lineCutAt(4_000));
      const { result } = await runBuiltin("read_file", { path }, context);
      expect(result).toContain("cortada]");
      expectClean(result);
    });

    for (const useRipgrep of [true, false]) {
      test.skipIf(useRipgrep && !hasRipgrep())(`linhas do grep_content, com contexto (${useRipgrep ? "rg" : "JS"})`, async () => {
        const line = lineCutAt(300);
        const dir = join(cwd, "busca");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "a.txt"), [line, `ACHE ${line}`.replace("a".repeat(5), ""), line].join("\n"));
        const redact = (text: string) => redactKnownSecrets(text, [apiKey]);
        const [match] = await searchContent({ basePath: dir, pattern: "ACHE", contextLines: 1, useRipgrep, redact });
        const shown = [match!.before![0]!.content, match!.content, match!.after![0]!.content];
        for (const content of shown) expectClean(content);
        expectClean((await runBuiltin("grep_content", { path: dir, pattern: "ACHE", contextLines: 1 }, context)).result);
      });
    }

    test("trecho atual de uma edição que falhou", async () => {
      const path = file("edicao.txt", `função alvo começo\n${lineCutAt(500)}\nfunção alvo fim\n`);
      const oldText = "função alvo começo\nnão está lá\nfunção alvo fim";
      const edit = await runBuiltin("edit_file", { path, oldText, newText: "x" }, context);
      const patch = await runBuiltin("apply_patch", { path, changes: [{ oldText, newText: "x" }] }, context);
      for (const { result, isError } of [edit, patch]) {
        expect(isError).toBe(true);
        expect(result).toContain("linha cortada");
        expectClean(result);
      }
    });

    test("saída parcial e prévia de uma tarefa em background", async () => {
      mkdirSync(cwd, { recursive: true });
      file("chave", apiKey);
      const call = async (args: Record<string, unknown>) => (await runBuiltin("manage_background_task", args, context)).result;
      const start = async (command: string) => {
        const { result } = await runBuiltin("execute_command", { command, runInBackground: true }, context);
        return /Task ID: (\w+)/.exec(result)![1]!;
      };
      try {
        // The key arrives in two pieces, then is pushed over the start of what is kept.
        const kept = 15_980;
        const id = await start(isWin
          ? `$k = cat chave; [Console]::Write($k.Substring(0, 20)); sleep -m 200; [Console]::Write($k.Substring(20)); sleep -m 200; [Console]::Write('b' * ${kept}); sleep 30`
          : `head -c 20 chave; sleep 0.2; tail -c +21 chave; sleep 0.2; head -c ${kept} /dev/zero | tr '\\0' b; sleep 30`);
        for (let i = 0; i < 1_500 && !(context.backgroundTasks.get(id)!.result ?? "").endsWith("b".repeat(kept)); i++) await sleep(10);
        expectClean(await call({ action: "status", taskId: id }));

        for (let pad = 0; pad < 2_000; pad += 250) {
          const done = await start(isWin ? `[Console]::Write('a' * ${pad} + (cat chave) * 100)` : `head -c ${pad} /dev/zero | tr '\\0' a; for i in $(seq 100); do cat chave; done`);
          expectClean(await call({ action: "wait", taskId: done }));
        }
        expectClean(await call({ action: "list" }));
      } finally {
        await context.backgroundTasks.killAll();
      }
    }, isWin ? 90_000 : 20_000);
  });

  test("knownSecrets takes the MCP keys and headers, and skips short values and plain env entries", async () => {
    const secrets = await knownSecrets({
      baseURL: "http://x/v1",
      apiKey: KEY,
      model: "m",
      reasoning: "none",
      mcpServers: {
        brave: { command: "npx", env: { BRAVE_API_KEY: "BSA-chave-do-brave-987", HOME_DIR: "/home/usuario/pasta" } },
        web: { url: "https://exemplo.com/mcp", headers: { Authorization: "Bearer token-do-header-555" } },
        curta: { command: "x", env: { TOKEN: "abc" } },
      },
    });
    expect(secrets).toContain(KEY);
    expect(secrets).toContain("BSA-chave-do-brave-987");
    expect(secrets).toContain("Bearer token-do-header-555");
    expect(secrets).not.toContain("/home/usuario/pasta");
    expect(secrets).not.toContain("abc");
  });

  test("redactKnownSecrets replaces the longest secret whole", () => {
    expect(redactKnownSecrets("a sk-1234567890-extra b sk-1234567890", ["sk-1234567890-extra", "sk-1234567890"])).toBe("a *** b ***");
    expect(redactKnownSecrets("nada aqui", [KEY])).toBe("nada aqui");
  });
});

describe("siliconflower run killed from outside", () => {
  const sse = (chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  const toolCall = (id: string, args: Record<string, unknown>) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: "execute_command", arguments: JSON.stringify(args) } }] }, finish_reason: "tool_calls" }],
  });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  // The MCP server cancels a call by killing the process group of `run`; background commands
  // live in groups of their own and outlived it, running forever with no one to stop them.
  // On Windows nothing asks first: the program is ended at once, and its jobs end with it.
  test("ends the background commands before going", async () => {
    const dir = join(tmp, "run-sigterm");
    const dataDir = join(dir, "data");
    await mkdir(dataDir, { recursive: true });
    const pidFile = join(dir, "bg.pid");
    let requests = 0;
    const server = await serve({
      fetch: async (req) => {
        await req.text();
        requests++;
        if (requests === 1) return sse([toolCall("c1", { command: isWin ? `Set-Content '${pidFile}' $PID; sleep 60` : `echo $$ > '${pidFile}'; sleep 60`, runInBackground: true })]);
        return sse([toolCall("c2", { command: "sleep 60" })]);
      },
    });
    await writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({ baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "m", reasoning: "none", mcpServers: {} })
    );
    const child = start([process.execPath, ...TS, join(import.meta.dirname, "..", "src", "index.tsx"), "run", "--json", "inicie os comandos"], {
      cwd: dir,
      env: { ...process.env, SILICONFLOWER_DATA_DIR: dataDir },
      detached: !isWin,
    });
    try {
      const deadline = Date.now() + 15_000;
      while ((requests < 2 || !existsSync(pidFile) || !statSync(pidFile).size) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      expect(requests).toBeGreaterThanOrEqual(2);
      const bgPid = Number((await readFile(pidFile, "utf8")).trim());
      expect(alive(bgPid)).toBe(true);
      await new Promise((r) => setTimeout(r, 300)); // the foreground command is running
      if (isWin) child.kill();
      else process.kill(-child.pid, "SIGTERM"); // what killProcessTree does first
      await child.exited;
      const gone = Date.now() + 3_000;
      while (alive(bgPid) && Date.now() < gone) await new Promise((r) => setTimeout(r, 50));
      expect(alive(bgPid)).toBe(false);
    } finally {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
      server.stop(true);
    }
  }, 30_000);
});

import { compressHistory, contextBudget } from "../src/context.js";
import { modelFamily, reasoningOptions, thinkingFieldsFor } from "../src/reasoning.js";
import { outputBudget } from "../src/llm.js";

/*
 * DeepSeek's own API has rules no other provider has: a request with `tools` must carry the
 * `reasoning_content` of every assistant message, thinking is on by default, and the window is
 * 1M. Getting any of them wrong ends the turn in a 400 or in a cache miss on every step.
 */
describe("DeepSeek support", () => {
  const config = (baseURL: string, model = "deepseek-chat"): AppConfig => ({ baseURL, apiKey: "k", model, reasoning: "high", mcpServers: {} });

  test("the model family is told apart by name", () => {
    expect(modelFamily("deepseek-v4.1-flash")).toBe("deepseek");
    expect(modelFamily("qwen4-max")).toBe("qwen");
    expect(modelFamily("auto")).toBe("qwen");
    expect(modelFamily("glm-5.4")).toBe("glm");
    expect(modelFamily("modelo-generico")).toBe("generic");
  });

  test("every assistant message keeps its reasoning, tool call or not", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "leia o arquivo" },
      { role: "assistant", content: "", reasoning: "pensei muito", toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", content: "conteudo", toolCallId: "c1" },
      { role: "assistant", content: "pronto", reasoning: "resumo final" },
      { role: "user", content: "obrigado" },
    ];
    const kept = compressHistory(history, 10, { keepReasoning: true });
    expect(kept.filter((m) => m.role === "assistant").every((m) => Boolean(m.reasoning))).toBe(true);    // Without the flag nothing is kept, which is what every other provider expects.
    const dropped = compressHistory(history, 10, {});
    expect(dropped.some((m) => m.reasoning !== undefined)).toBe(false);
  });

  test("DeepSeek gets reasoning_content on every assistant message, even when empty", () => {
    const messages = buildOpenAIMessages(config("https://exemplo.test/v1"), [
      { role: "user", content: "oi" },
      { role: "assistant", content: "olá" },
    ]);
    const assistant = messages.find((m) => m.role === "assistant") as { reasoning_content?: string };
    expect(assistant.reasoning_content).toBe("");
    // A gateway that hosts one of theirs is recognized by the model name, and gets the same field.
    const gateway = buildOpenAIMessages(config("https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "deepseek-ai/DeepSeek-V4-Pro"), [
      { role: "user", content: "oi" },
      { role: "assistant", content: "olá" },
    ]);
    expect((gateway.find((m) => m.role === "assistant") as { reasoning_content?: string }).reasoning_content).toBe("");
    // Any other model: no field at all, since some reject unknown ones.
    const other = buildOpenAIMessages(config("https://dashscope-intl.aliyuncs.com/compatible-mode/v1", "modelo-generico"), [
      { role: "user", content: "oi" },
      { role: "assistant", content: "olá" },
    ]);
    expect("reasoning_content" in (other.find((m) => m.role === "assistant") as object)).toBe(false);
    // A gateway that refused the field: the next request is built without it.
    const refused = buildOpenAIMessages(config("https://exemplo.test/v1"), [
      { role: "user", content: "oi" },
      { role: "assistant", content: "olá" },
    ], { echoReasoning: false });
    expect("reasoning_content" in (refused.find((m) => m.role === "assistant") as object)).toBe(false);
  });

  test("thinking is said out loud: off is off, and a dropped step disables it", () => {
    expect(thinkingFieldsFor("deepseek-v4.1-flash", "high")).toEqual({ enable_thinking: true });
    expect(thinkingFieldsFor("deepseek-v4.1-flash", "none")).toEqual({ enable_thinking: false });
    expect(thinkingFieldsFor("deepseek-v4.1-flash", "high", { lowered: true })).toEqual({ enable_thinking: false });
  });

  test("the window and the output limit follow a DeepSeek model", () => {
    expect(contextBudget(undefined, "deepseek-v4.1-flash")).toBe(800_000);
    // Catalog models use 80% of their documented window (Qwen4-Max: 1M); unknown ones keep 90K.
    expect(contextBudget(undefined, "qwen4-max")).toBe(800_000);
    expect(contextBudget(undefined, "glm-5.4")).toBe(800_000);
    expect(contextBudget(undefined, "modelo-desconhecido")).toBe(90_000);
    // The 800K is for the 1M-window models (the V4 family and its `flash` name).
    expect(contextBudget(undefined, "deepseek-flash")).toBe(800_000);
    expect(contextBudget(undefined, "deepseek-ai/DeepSeek-V4-Pro")).toBe(800_000);
    // An older DeepSeek hosted by a gateway has a much smaller window: it keeps the general default.
    expect(contextBudget(undefined, "deepseek-chat")).toBe(90_000);
    expect(contextBudget(undefined, "deepseek-ai/DeepSeek-V3")).toBe(90_000);
    expect(contextBudget(undefined, "deepseek-r1")).toBe(90_000);
    // An explicit value in config.json always wins.
    expect(contextBudget(120_000, "deepseek-chat")).toBe(120_000);
    expect(outputBudget()).toBe(32_768);
    expect(outputBudget("deepseek-ai/DeepSeek-V4-Pro")).toBe(393_216);
    expect(outputBudget("qwen3-max")).toBe(32_768);
  });

  test("reasoning levels: DeepSeek takes them all, GLM-4.7 only on/off", () => {
    expect(reasoningOptions("deepseek-v4.1-flash")).toContain("max");
    expect(reasoningOptions("glm-4.7")).toEqual(["none", "high"]);
  });

  test("a model that rejects thinking is retried without it, not failed", async () => {
    const seen: { enable_thinking?: unknown }[] = [];
    const server = await serve({
      async fetch(req) {
        const body = (await req.json()) as { enable_thinking?: unknown };
        seen.push(body);
        if (body.enable_thinking) {
          return new Response(JSON.stringify({ error: { message: "Unsupported parameter: enable_thinking" } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(sseChunk({ content: "ok" }, "stop") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "deepseek-v4.1-flash", reasoning: "high", mcpServers: {} },
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "high",
        executeTool: async () => ({ result: "", isError: false }),
      })) {
        events.push(ev);
      }
      expect(seen.length).toEqual(2);
      expect(seen[0]?.enable_thinking).toBeDefined();
      expect(seen[1]?.enable_thinking).toBeUndefined();
      expect(doneOf(events).content).toBe("ok");
    } finally {
      server.stop(true);
    }
  });

  test("the thinking adjustment is remembered by the following steps", async () => {
    // Every step used to send `enable_thinking` again, get a 400 and retry: one wasted request per step.
    const bodies: { enable_thinking?: unknown }[] = [];
    let accepted = 0;
    const server = await serve({
      async fetch(req) {
        const body = (await req.json()) as { enable_thinking?: unknown };
        bodies.push(body);
        if (body.enable_thinking) {
          return new Response(JSON.stringify({ error: { message: "Unsupported parameter: enable_thinking" } }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
          });
        }
        accepted++;
        const chunks = accepted === 1
          ? [sseChunk({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "passo", arguments: "{}" } }] }, "tool_calls")]
          : [sseChunk({ content: "fim" }, "stop")];
        return new Response(chunks.join("") + "data: [DONE]\n\n", {
          headers: { "Content-Type": "text/event-stream" },
        });
      },
    });
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: { baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "k", model: "deepseek-v4.1-flash", reasoning: "high", mcpServers: {} },
        messages: [{ role: "user", content: "faça" }],
        tools: [{ server: "local", name: "passo", description: "passo", inputSchema: { type: "object", properties: {} } }],
        reasoning: "high",
        executeTool: async () => ({ result: "ok", isError: false }),
      })) {
        events.push(ev);
      }
      // 1 refused + 1 with the tool call + 1 final: step 2 did not try `enable_thinking` again.
      expect(bodies).toHaveLength(3);
      expect(bodies.filter((b) => b.enable_thinking !== undefined)).toHaveLength(1);
      expect(doneOf(events).content).toBe("fim");
    } finally {
      server.stop(true);
    }
  });

  test("the finish reasons only DeepSeek documents end with a warning, not silence", async () => {
    for (const finish of ["insufficient_system_resource", "aborted"]) {
      const provider = await scriptedProvider([sseResponse([sseChunk({ content: "meia resposta" }), sseChunk({}, finish)])]);
      try {
        const done = doneOf(await collect(provider.url, "none"));
        expect(done.content).toContain("meia resposta");
        expect(done.content).toContain("pode estar incompleta");
      } finally {
        provider.stop();
      }
    }
  });
});

describe("the reasoning of a tool-call turn", () => {
  // The assistant message of a tool-call step once stopped storing its reasoning, which the
  // models need back on the next request.
  test("the known families keep it; an unknown model does not", () => {
    const cfg = (baseURL: string, model: string): AppConfig => ({ baseURL, apiKey: "k", model, reasoning: "high", mcpServers: {} });
    expect(keepsReasoning("qwen4-max")).toBe(true);
    expect(keepsReasoning("deepseek-v4.1-flash")).toBe(true);
    expect(keepsReasoning("deepseek-ai/DeepSeek-V4-Pro")).toBe(true);
    expect(keepsReasoning("modelo-generico")).toBe(false);
    // A message that already carries the reasoning is sent back only to those families.
    const assistant: ChatMessage = { role: "assistant", content: "", reasoning: "pensei" };
    expect("reasoning_content" in (buildOpenAIMessages(cfg("https://exemplo.test/v1", "qwen4-max"), [assistant])[0] as object)).toBe(true);
    expect("reasoning_content" in (buildOpenAIMessages(cfg("https://exemplo.test/v1", "modelo-generico"), [assistant])[0] as object)).toBe(false);
  });
});

describe("wrapped prompt redraw", () => {
  // Minimal VT100/xterm screen emulator with deferred wrap to verify `readPrompt` leaves
  // zero orphan divider lines (`───`) when the prompt or status bar wraps across terminal rows.
  function createVirtualTerminal(initialColumns: number) {
    let columns = initialColumns;
    const rows: string[][] = [[]];
    // soft[r] = row r was ended by auto-wrap, not by a newline (rejoined on resize).
    let soft: boolean[] = [false];
    let row = 0;
    let col = 0;
    let pendingWrap = false;

    const ensureRow = (r: number) => {
      while (rows.length <= r) {
        rows.push([]);
        soft.push(false);
      }
    };

    const put = (ch: string) => {
      if (pendingWrap) {
        soft[row] = true;
        row++;
        col = 0;
        pendingWrap = false;
        ensureRow(row);
      }
      ensureRow(row);
      while (rows[row]!.length < col) rows[row]!.push(" ");
      rows[row]![col] = ch;
      if (col + 1 >= columns) {
        pendingWrap = true;
      } else {
        col++;
      }
    };

    const write = (chunk: string) => {
      let i = 0;
      while (i < chunk.length) {
        if (chunk[i] === "\x1b") {
          const csi = /^\x1b\[([0-9;?]*)([@-~])/.exec(chunk.slice(i));
          if (csi) {
            const params = csi[1] ?? "";
            const cmd = csi[2]!;
            const n = parseInt(params || "1", 10) || 1;
            if (cmd === "A") {
              row = Math.max(0, row - n);
              pendingWrap = false;
            } else if (cmd === "C") {
              col = Math.min(columns - 1, col + n);
              pendingWrap = false;
            } else if (cmd === "J") {
              ensureRow(row);
              rows[row] = rows[row]!.slice(0, col);
              rows.length = row + 1;
              soft = soft.slice(0, row + 1);
              pendingWrap = false;
            }
            i += csi[0].length;
            continue;
          }
          i++;
          continue;
        }
        const ch = chunk[i]!;
        i++;
        if (ch === "\r") {
          col = 0;
          pendingWrap = false;
        } else if (ch === "\n") {
          soft[row] = false;
          row++;
          col = 0;
          pendingWrap = false;
          ensureRow(row);
        } else {
          put(ch);
        }
      }
    };

    const lines = () => rows.map((r) => r.join("").trimEnd());

    /** What xterm/Konsole do on SIGWINCH: rejoin soft-wrapped rows, wrap again at the new width. */
    const resize = (newColumns: number) => {
      const logical: string[] = [];
      let acc = "";
      for (let r = 0; r < rows.length; r++) {
        acc += rows[r]!.join("");
        if (!soft[r]) {
          logical.push(acc);
          acc = "";
        }
      }
      if (acc) logical.push(acc);

      // Cursor as a global character index in the stream (one "\n" after each logical line).
      let cursorIndex = 0;
      let firstRow = 0;
      for (const line of logical) {
        const span = Math.max(1, Math.ceil(line.length / columns));
        if (row < firstRow + span) {
          cursorIndex += (row - firstRow) * columns + col;
          break;
        }
        cursorIndex += line.length + 1;
        firstRow += span;
      }

      columns = newColumns;
      rows.length = 0;
      rows.push([]);
      soft = [false];
      row = 0;
      col = 0;
      pendingWrap = false;
      let seen = 0;
      let placed = false;
      let cursorRow = 0;
      let cursorCol = 0;
      const placeHere = () => {
        cursorRow = pendingWrap ? row + 1 : row;
        cursorCol = pendingWrap ? 0 : col;
        placed = true;
      };
      for (const line of logical) {
        for (const ch of [...line]) {
          if (!placed && seen === cursorIndex) placeHere();
          seen++;
          put(ch);
        }
        if (!placed && seen === cursorIndex) placeHere();
        seen++;
        soft[row] = false;
        row++;
        col = 0;
        pendingWrap = false;
        ensureRow(row);
      }
      ensureRow(cursorRow);
      row = cursorRow;
      col = cursorCol;
      pendingWrap = false;
    };

    return { write, lines, resize };
  }

  test("visualRowCount and computePromptLayout account for wrapped prompt and status lines", () => {
    expect(visualRowCount("", 80)).toBe(1);
    expect(visualRowCount("a".repeat(80), 80)).toBe(1);
    expect(visualRowCount("a".repeat(81), 80)).toBe(2);
    expect(visualRowCount("a".repeat(160), 80)).toBe(2);
    expect(visualRowCount("a".repeat(161), 80)).toBe(3);

    // 140-col terminal, 191-char message -> "> " + 191 = 193 chars (2 visual rows).
    const div = "─".repeat(140);
    const promptLine = `> ${"x".repeat(191)}`;
    const status = "Model: test  Reasoning: medium  Mode: auto";
    const layout = computePromptLayout([div, promptLine, div, status], 1, 193, 140);
    expect(layout.totalRows).toBe(5);
    expect(layout.cursorRowOffset).toBe(2);
    expect(layout.upFromBottom).toBe(2);
    expect(layout.cursorCol).toBe(53);

    // Exact-width prompt line (80 chars on 80-col terminal) keeps cursor on the prompt row, not the bottom divider.
    const exactLayout = computePromptLayout(["─".repeat(80), `> ${"a".repeat(78)}`, "─".repeat(80), "status"], 1, 80, 80);
    expect(exactLayout.totalRows).toBe(4);
    expect(exactLayout.cursorRowOffset).toBe(1);
    expect(exactLayout.upFromBottom).toBe(2);
    expect(exactLayout.cursorCol).toBe(79);
  });

  test("typing a long wrapped message and submitting leaves zero orphan divider lines", async () => {
    for (const columns of [140, 60]) {
      const vt = createVirtualTerminal(columns);
      const input = Object.assign(new EventEmitter(), {
        isTTY: true,
        setRawMode: () => {},
        resume: () => {},
        pause: () => {},
      }) as unknown as NodeJS.ReadStream;
      const output = Object.assign(new EventEmitter(), {
        isTTY: true,
        columns,
        write: (s: string) => {
          vt.write(s);
          return true;
        },
      }) as unknown as NodeJS.WriteStream;

      const longMessage =
        "então o mcp tem algum problema certo? as tools são dificeis para voce ou não e o output tá ok ou vem quebrado faça mais testes e em outras linguagens se preciso for depois me dá um relatorio";

      const promise = readPrompt({
        input,
        output,
        styler: createStyler(false),
        history: [],
        getStatusBar: () => "Model: qwen4-max  Reasoning: medium  Mode: auto  Tools: 34  Skills: 5  Tokens: 12.4k",
        onCycleMode: () => {},
        onCycleReasoning: () => {},
      });

      // Emit in small chunks so the prompt redraws multiple times while wrapped across 2-4 visual rows.
      for (let i = 0; i < longMessage.length; i += 25) {
        input.emit("data", Buffer.from(longMessage.slice(i, i + 25), "utf8"));
      }
      // Also move cursor left and back right while wrapped, then submit.
      input.emit("data", Buffer.from("\x1b[D\x1b[D\x1b[C\x1b[C", "utf8"));
      input.emit("data", Buffer.from("\r", "utf8"));

      const ev = await promise;
      expect(ev).toEqual({ type: "submit", text: longMessage });

      const remaining = vt.lines().filter((l) => l.length > 0);
      expect(remaining).toEqual([]);
    }
  });

  test("resizing the terminal while the prompt is open leaves no orphan divider lines", async () => {
    const widths = [140, 60, 100, 60];
    let columns = widths[0]!;
    const vt = createVirtualTerminal(columns);
    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
    }) as unknown as NodeJS.ReadStream;
    const output = Object.assign(new EventEmitter(), {
      isTTY: true,
      write: (s: string) => {
        vt.write(s);
        return true;
      },
    }) as unknown as NodeJS.WriteStream;
    Object.defineProperty(output, "columns", { get: () => columns });

    const message = "faça um teste com o prompt";
    const promise = readPrompt({
      input,
      output,
      styler: createStyler(false),
      history: [],
      getStatusBar: () => "Model: qwen4-max  Reasoning: medium  Mode: auto  Tools: 34  Skills: 5  Tokens: 12.4k",
      onCycleMode: () => {},
      onCycleReasoning: () => {},
    });

    input.emit("data", Buffer.from(message, "utf8"));
    for (const next of widths.slice(1)) {
      vt.resize(next);
      columns = next;
      output.emit("resize");
    }

    // Only the box dividers remain: no divider left behind at an old wrapping position.
    expect(vt.lines().filter((line) => line.startsWith("─")).length).toBe(2);
    expect(vt.lines().some((line) => line.includes(message))).toBe(true);

    input.emit("data", Buffer.from("\r", "utf8"));
    expect(await promise).toEqual({ type: "submit", text: message });
    expect(vt.lines().filter((line) => line.length > 0)).toEqual([]);
  });

  test("readPrompt accepts highlighted slash command when pressing Enter in suggestion popup", async () => {
    const { EventEmitter } = await import("node:events");
    const { getCompletion } = await import("../src/services/completion.js");
    const { SLASH_COMMANDS } = await import("../src/cli/commands.js");

    const input = Object.assign(new EventEmitter(), {
      isTTY: true,
      setRawMode: () => {},
      resume: () => {},
      pause: () => {},
    }) as unknown as NodeJS.ReadStream;
    const output = Object.assign(new EventEmitter(), {
      isTTY: true,
      columns: 100,
      write: () => true,
    }) as unknown as NodeJS.WriteStream;

    const promise = readPrompt({
      input,
      output,
      styler: createStyler(false),
      history: [],
      getStatusBar: () => "status",
      onCycleMode: () => {},
      onCycleReasoning: () => {},
      getSuggestions: (text, cursor) => getCompletion(text, cursor, { commands: SLASH_COMMANDS, files: [] }),
    });

    // Type "/", move down once to highlight /mode, then press Enter.
    input.emit("data", Buffer.from("/", "utf8"));
    input.emit("data", Buffer.from("\x1b[B", "utf8"));
    input.emit("data", Buffer.from("\r", "utf8"));

    const ev = await promise;
    expect(ev).toEqual({ type: "submit", text: "/mode " });
  });

  test("Enter uses the suggestion of what is typed now, even when the keys arrive together", async () => {
    const { getCompletion } = await import("../src/services/completion.js");
    const { SLASH_COMMANDS } = await import("../src/cli/commands.js");
    // The popup is only drawn after the whole chunk: the one of "/mo" was still there for "/exit".
    for (const keys of ["\x03/exit\r", "\x1b\x03/exit\r"]) {
      const p = openPrompt({ getSuggestions: (text, cursor) => getCompletion(text, cursor, { commands: SLASH_COMMANDS, files: [] }) });
      p.key("/mo");
      p.key(keys);
      const ev = await p.result;
      expect(ev.type === "submit" && ev.text.trim()).toBe("/exit");
    }
  });
});

describe("Fase 9 — auditoria 0.21.0", () => {
  const base: AppConfig = { baseURL: "http://127.0.0.1:1/v1", apiKey: "k", model: "m", reasoning: "none", mcpServers: {} };
  const sseResponse = (chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  const chunk = (delta: unknown, finish_reason: string | null = null) => ({
    id: "x",
    object: "chat.completion.chunk",
    model: "m",
    choices: [{ index: 0, delta, finish_reason }],
  });

  test("A02: runSetup preserves the stored fields it does not edit", async () => {
    const dir = join(tmp, "wizard_preserve");
    await mkdir(dir, { recursive: true });
    const stored = {
      baseURL: "https://exemplo.com/v1",
      apiKey: "sk-chave-existente-1234",
      model: "m1",
      provider: "openai-chat",
      reasoning: "high",
      mode: "sistema",
      system: "prompt fixo",
      modelProfiles: { main: "m1", compaction: "mc" },
      permissions: { allow: ["read_file"], deny: ["execute_command:*"] },
      bypassPermissions: true,
      askAfterSteps: 7,
      askAfterTokens: 1234,
      askAfterMinutes: 9,
      tokenWeights: { prefill: 1, cacheHit: 1 },
      prices: { m1: { input: 2, output: 10 } },
      contextTokens: 64000,
      mcpServers: { a: { command: "x", env: { TOKEN: "segredo-1234" } } },
      hooks: ["echo ok"],
    };
    await writeFile(join(dir, "config.json"), JSON.stringify(stored), "utf8");
    // Modules of its own: the answers of the wizard and the data folder are only for this test.
    vi.resetModules();
    vi.doMock("@inquirer/prompts", () => ({
      input: async (q: any) => q.default ?? "",
      password: async () => "",
      confirm: async (q: any) => (/MCP/.test(String(q.message)) ? false : (q.default ?? true)),
      select: async (q: any) => q.default ?? q.choices?.[0]?.value,
      editor: async () => "",
    }));
    vi.stubEnv("SILICONFLOWER_DATA_DIR", dir);
    let after: Record<string, unknown>;
    try {
      const { loadStoredConfig } = await import("../src/config.js");
      const { runSetup } = await import("../src/wizard.js");
      await runSetup(await loadStoredConfig());
      after = (await loadStoredConfig()) as unknown as Record<string, unknown>;
    } finally {
      vi.unstubAllEnvs();
      vi.doUnmock("@inquirer/prompts");
      vi.resetModules();
    }
    for (const key of [
      "provider",
      "modelProfiles",
      "permissions",
      "bypassPermissions",
      "askAfterSteps",
      "askAfterTokens",
      "askAfterMinutes",
      "tokenWeights",
      "prices",
    ]) {
      expect(after[key]).toEqual(stored[key as keyof typeof stored]);
    }
  });

  test("A05: the openai-chat usage event includes cachedTokens", async () => {
    const server = await serve({
      fetch() {
        return sseResponse([
          chunk({ content: "ok" }),
          chunk({}, "stop"),
          {
            id: "x",
            object: "chat.completion.chunk",
            model: "m",
            choices: [],
            usage: {
              prompt_tokens: 1000,
              completion_tokens: 500,
              total_tokens: 1500,
              prompt_tokens_details: { cached_tokens: 200 },
            },
          },
        ]);
      },
    });
    try {
      const events: StreamEvent[] = [];
      for await (const ev of streamChat({
        config: { ...base, baseURL: `http://127.0.0.1:${server.port}/v1` },
        messages: [{ role: "user", content: "oi" }],
        tools: [],
        reasoning: "none",
        executeTool: async () => ({ result: "", isError: false }),
      })) {
        events.push(ev);
      }
      expect(events.find((e) => e.type === "usage")).toMatchObject({ promptTokens: 1000, completionTokens: 500, cachedTokens: 200 });
    } finally {
      server.stop(true);
    }
  });

  test("M07: two parallel permission questions are queued, not overwritten", async () => {
    const cwd = join(tmp, "perm_parallel");
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "a.txt"), "conteudo A", "utf8");
    await writeFile(join(cwd, "b.txt"), "conteudo B", "utf8");
    const permissionConfig: AppConfig = { ...base, permissions: { ask: ["read_file"] } };
    const session = new AgentSession(permissionConfig, {}, {
      interactive: true,
      cwd,
      stream: async function* (opts) {
        const results = await Promise.all([
          opts.executeTool("read_file", { path: join(cwd, "a.txt") }),
          opts.executeTool("read_file", { path: join(cwd, "b.txt") }),
        ]);
        const text = results.map((r) => r.result).join("|");
        yield { type: "done", content: text, reasoning: "", messages: [{ role: "assistant", content: text }] };
      },
    });
    try {
      const turn = session.send("oi");
      await until(() => session.getState().question !== null);
      const first = session.getState().question;
      expect(first).not.toBeNull();
      expect(session.answer("Sim")).toBe(true);
      await until(() => {
        const q = session.getState().question;
        return q !== null && q.question !== first!.question;
      });
      expect(session.getState().question).not.toBeNull();
      expect(session.answer("Sim")).toBe(true);
      await Promise.race([
        turn,
        new Promise((_, reject) => setTimeout(() => reject(new Error("HANG: turno preso na fila de perguntas")), 3000)),
      ]);
      const last = session.getState().messages.at(-1)!.content;
      expect(last).toContain("conteudo A");
      expect(last).toContain("conteudo B");
    } finally {
      await session.close();
    }
  });

  test("M08: tool_result is matched by id, not by name order", async () => {
    const session = new AgentSession(base, {}, {
      interactive: false,
      stream: async function* () {
        yield { type: "tool_call", id: "a", name: "read_file", args: '{"path":"a.txt"}' };
        yield { type: "tool_call", id: "b", name: "read_file", args: '{"path":"b.txt"}' };
        yield { type: "tool_result", id: "a", name: "read_file", result: "falhou", isError: true };
        yield { type: "tool_result", id: "b", name: "read_file", result: "ok", isError: false };
        yield { type: "done", content: "fim", reasoning: "", messages: [{ role: "assistant", content: "fim" }] };
      },
    });
    const result = await runTurn(session, { prompt: "oi", quiet: true }, { out: () => {}, err: () => {} });
    expect(result.tools).toEqual([
      { name: "read_file", args: '{"path":"a.txt"}', isError: true },
      { name: "read_file", args: '{"path":"b.txt"}', isError: false },
    ]);
    await session.close();
  });

  test("M13: malformed mcpServers entries never break configSecrets or normalize", () => {
    const normalized = normalize({
      ...base,
      mcpServers: {
        bom: { command: "x", env: { TOKEN: "segredo-123456" }, headers: { Authorization: "Bearer xyz" } },
        nulo: null,
        lista: [] as never,
      },
    } as Partial<AppConfig>);
    expect(Object.keys(normalized.mcpServers)).toEqual(["bom"]);
    expect(() => configSecrets(normalized)).not.toThrow();
    expect(configSecrets(normalized)).toContain("segredo-123456");
    expect(() => configSecrets({ ...normalized, mcpServers: { evil: null as never } })).not.toThrow();
  });

  test("M21: extend resets the landing notice and reports the extended limit", () => {
    const budget = new TurnBudget({ steps: 10, tokens: 0, minutes: 0 });
    budget.steps = 9;
    expect(budget.landingNotice()).toContain("restam 1 de 10 passos");
    budget.steps = 10;
    expect(budget.exceeded()).toMatchObject({ reason: "steps", limit: 10 });
    budget.extend();
    budget.steps = 19;
    expect(budget.landingNotice()).toContain("restam 1 de 20 passos");
    expect(budget.landingNotice()).toBe("");
    budget.steps = 20;
    expect(budget.exceeded()).toMatchObject({ reason: "steps", limit: 20 });
  });

  test("M22: a provider without usage still reports estimated tokens and cost", async () => {
    const server = await serve({
      fetch() {
        return sseResponse([chunk({ content: "ok" }), chunk({}, "stop")]);
      },
    });
    const session = new AgentSession({ ...base, baseURL: `http://127.0.0.1:${server.port}/v1` }, {}, { interactive: false });
    try {
      const result = await runTurn(session, { prompt: "oi", quiet: true }, { out: () => {}, err: () => {} });
      expect(result.turnTokens).toBeGreaterThan(0);
      expect(session.getState().turnTokens).toBeGreaterThan(0);
      expect(session.getState().apiTokens).toBeGreaterThan(0);
      expect(session.costSummary().turn.tokens).toBeGreaterThan(0);
      expect(result.turnCost).toBeGreaterThan(0);
    } finally {
      await session.close();
      server.stop(true);
    }
  });

  test("M23: semantic compaction usage reaches onUsage and the session cost", async () => {
    const server = await serve({
      async fetch() {
        return Response.json({
          id: "x",
          object: "chat.completion",
          created: 0,
          model: "m",
          choices: [{ index: 0, message: { role: "assistant", content: "## Objetivo\nresumo" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 20 } },
        });
      },
    });
    try {
      const usages: number[][] = [];
      const text = await summarizeHistory({
        config: { ...base, baseURL: `http://127.0.0.1:${server.port}/v1` },
        messages: [{ role: "user", content: "oi" }],
        onUsage: (prompt, completion, cached = 0) => usages.push([prompt, completion, cached]),
      });
      expect(text).toContain("resumo");
      expect(usages).toEqual([[120, 30, 20]]);
    } finally {
      server.stop(true);
    }
  });

  test("B24: compressHistory never leaves an orphan tool message or overruns the budget", async () => {
    const { compressHistory, estimateMessagesTokens } = await import("../src/context.js");
    const messages: ChatMessage[] = [
      { role: "user", content: "pedido ".repeat(40) },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: "{}" } }] },
      { role: "tool", toolCallId: "c1", content: "x".repeat(200) },
    ];
    const out = compressHistory(messages, 50);
    expect(out.some((m, i) => m.role === "tool" && out[i - 1]?.role !== "assistant")).toBe(false);
    expect(out[0]?.role).not.toBe("tool");
    expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(50);
  });

  test("B25: editLastMessage skips steering messages and removes the whole turn", async () => {
    const seen: ChatMessage[][] = [];
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const session = new AgentSession(base, {}, {
      interactive: false,
      stream: async function* (opts) {
        seen.push(opts.messages);
        calls++;
        if (calls === 1) {
          started();
          await gate;
          const steered = opts.takeSteering?.() ?? [];
          yield {
            type: "done",
            content: "fim",
            reasoning: "",
            messages: [
              ...steered.map((text) => ({ role: "user" as const, content: text, steering: true })),
              { role: "assistant" as const, content: "fim" },
            ],
          };
        } else {
          yield { type: "done", content: "resposta nova", reasoning: "", messages: [{ role: "assistant" as const, content: "resposta nova" }] };
        }
      },
    });
    try {
      const turn = session.send("original");
      await ready;
      expect(session.steer("ajuste")).toBe(true);
      release();
      await turn;
      expect(session.getState().messages.map((m) => m.content)).toEqual(["original", "ajuste", "fim"]);
      const edit = session.editLastMessage("novo");
      expect(edit).not.toBe(false);
      await edit;
      expect(session.getState().messages.map((m) => m.content)).toEqual(["novo", "resposta nova"]);
      expect(seen[1]!.map((m) => m.content)).toEqual(["novo"]);
    } finally {
      await session.close();
    }
  });
});

const plain = createStyler(false);

function fakeTty(columns = 80, rows = 24) {
  let written = "";
  const output = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns,
    rows,
    write: (text: string) => {
      written += text;
      return true;
    },
  }) as unknown as NodeJS.WriteStream;
  return { output, take: () => { const text = written; written = ""; return text; } };
}

function openPrompt(extra: Partial<PromptOptions> = {}) {
  const input = Object.assign(new EventEmitter(), { isTTY: true, setRawMode: () => {}, resume: () => {}, pause: () => {} }) as unknown as NodeJS.ReadStream;
  const tty = fakeTty();
  const result: Promise<PromptEvent> = readPrompt({
    input,
    output: tty.output,
    styler: plain,
    history: [],
    getStatusBar: () => "status",
    onCycleMode: () => {},
    onCycleReasoning: () => {},
    ...extra,
  });
  return { result, ...tty, key: (data: string) => void input.emit("data", Buffer.from(data)) };
}

describe("CLI: largura e controle de terminal", () => {
  test("emoji e CJK ocupam duas células", () => {
    expect(visibleLength("ação")).toBe(4);
    expect(visibleLength("日本語")).toBe(6);
    expect(visibleLength("🎉 ok")).toBe(5);
    expect(visibleLength("👩‍💻")).toBe(2);
    expect(visibleLength("e\u0301")).toBe(1);
    // A wide character that does not fit leaves a blank cell and goes to the next row.
    expect(wrappedLength("abc日", 4)).toBe(6);
    expect(visualRowCount("日日日", 5)).toBe(2);
    expect(visualRowCount("日日日", 3)).toBe(3);
    expect(clipCells("日本語", 5)).toBe("日本…");
    expect(clipCells("abcdef", 4, "end")).toBe("…def");
  });

  test("sequências de controle não passam para a tela", () => {
    expect(stripControls("a\x1b[2J\x1b[Hb\x1b]52;c;eA==\x07c\x1b[31md\x1b[0m\x9b")).toBe("abcd");
    expect(tailLines("antes\n\x1b[2J\x1b[Htela\n", 3, 80)).toEqual(["antes", "tela"]);
    expect(tailLines("10%\r50%\r100%\r\nfim", 3, 80)).toEqual(["100%", "fim"]);
    expect(formatUnifiedDiff("@@ -1 +1 @@\n+x\x1b[2J", plain)).not.toContain("\x1b");
    expect(renderMarkdown("oi\x1b[2J\n", plain)).toBe("oi\n");
  });

  test("barra de status quebra só entre itens", () => {
    expect(wrapItems(["Model: x", "Tools: 3", "Tokens: 20"], "  ", 20)).toEqual(["Model: x  Tools: 3", "Tokens: 20"]);
  });
});

describe("CLI: markdown", () => {
  test("asteriscos de conta ficam no texto", () => {
    expect(renderMarkdown("2 * 3 * 4 e 2 ** 3 ** 4", plain)).toBe("2 * 3 * 4 e 2 ** 3 ** 4\n");
    expect(renderMarkdown("*a* **b** foo__bar__baz", plain)).toBe("a b foo__bar__baz\n");
  });

  test("riscado e bloco com til", () => {
    expect(renderMarkdown("~~velho~~", createStyler(true))).toContain("\x1b[9mvelho\x1b[0m");
    expect(renderMarkdown("~~velho~~", plain)).toBe("~~velho~~\n");
    const block = renderMarkdown("~~~py\n```\n**x**\n~~~\n**y**", plain).split("\n");
    expect(block[0]).toContain("┌── py ");
    expect(block.slice(1, 3)).toEqual(["│ ```", "│ **x**"]);
    expect(block[3]).toContain("└──");
    expect(block[4]).toBe("y");
  });

  test("prévia da linha incompleta não altera o estado", () => {
    const md = new StreamingMarkdownRenderer(plain);
    md.push("```ts");
    expect(md.preview()).toContain("┌── ts");
    expect(md.push("\nconst a = 1;\n")).toContain("│ const a = 1;");
  });
});

describe("CLI: prompt", () => {
  test("setas, Backspace e Delete não partem emoji", async () => {
    const p = openPrompt();
    p.key("a🎉b");
    p.key("\x1b[D");
    p.key("\x1b[D");
    p.key("X");
    p.key("\x1b[3~");
    p.key("👩‍💻");
    p.key("\x7f");
    p.key("\r");
    expect(await p.result).toEqual({ type: "submit", text: "aXb" });
  });

  test("cursor depois de texto largo fica na célula certa", async () => {
    const p = openPrompt();
    p.take();
    p.key("日本🎉");
    expect(p.take().endsWith("\r\x1b[8C")).toBe(true);
    p.key("\r");
    await p.result;
  });

  test("wakeup e Ctrl+L devolvem o rascunho, e o prompt seguinte começa com ele", async () => {
    let emit = (_text: string) => {};
    const p = openPrompt({ subscribeWakeup: (fn) => { emit = fn; return () => {}; } });
    p.key("meu rascunho");
    emit("tarefa pronta");
    expect(await p.result).toEqual({ type: "wakeup", text: "tarefa pronta", draft: "meu rascunho" });

    const next = openPrompt({ initialText: "meu rascunho" });
    next.key("!");
    next.key("\x0c");
    expect(await next.result).toEqual({ type: "clear", draft: "meu rascunho!" });
  });
});

describe("CLI: rodapé do turno", () => {
  test("a saída entra acima do texto digitado", () => {
    const { output, take } = fakeTty();
    const live = new LiveRegion(output, plain);
    live.typed = "rascunho";
    live.update();
    expect(take()).toBe("> rascunho");
    live.print("linha 1\n");
    expect(take()).toBe("\r\x1b[Jlinha 1\n> rascunho");
    live.suspend();
    expect(take()).toBe("\r\x1b[J");
    live.resume();
    expect(take()).toBe("> rascunho");
  });

  test("parágrafo maior que a tela mostra só o fim", () => {
    const { output, take } = fakeTty(20, 12);
    const live = new LiveRegion(output, plain);
    live.partial = `${"x".repeat(400)}FIM`;
    live.update();
    const drawn = take();
    expect(drawn.endsWith("FIM")).toBe(true);
    expect(visualRowCount(drawn, 20)).toBeLessThanOrEqual(4);
  });
});

test("/help alinha as descrições e cabe na largura do terminal", async () => {
  for (const columns of [50, 82, 120]) {
    let text = "";
    const session = { cwd: tempDir() } as unknown as AgentSession;
    await handleSlashCommand("/help", { session, write: (t) => void (text += t), clearScreen: () => {}, styler: plain, columns });
    const lines = text.split("\n");
    const at = (label: string) => lines.find((line) => line.includes(label))!.indexOf(label);
    if (columns >= 82) {
      expect(at("mostra ou troca")).toBe(at("alterna o modo"));
      expect(at("ativa um agente")).toBe(at("alterna o modo"));
    }
    for (const line of lines.filter((l) => l.startsWith("  "))) expect(visibleLength(line)).toBeLessThanOrEqual(columns);
  }
});

const dirs: string[] = [];
const providers: FakeProvider[] = [];
const ptys: PtyProcess[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-interface-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pty of ptys.splice(0)) await pty.close();
  for (const provider of providers.splice(0)) await provider.close();
});

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

async function openCli(scripts: FakeScript[]): Promise<PtyProcess> {
  const provider = await startFakeProvider(scripts);
  providers.push(provider);
  const dataDir = tempDir();
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ baseURL: provider.baseURL, apiKey: "k", model: "fake", reasoning: "high", mcpServers: {} }));
  const pty = startPty({
    command: [process.execPath, ...TS, join(import.meta.dirname, "..", "src", "index.tsx")],
    cwd: tempDir(),
    env: { SILICONFLOWER_DATA_DIR: dataDir, SILICONFLOWER_NO_UPDATE_CHECK: "1" },
  });
  ptys.push(pty);
  await pty.waitFor(/Model:/, 20_000);
  return pty;
}

describe("CLI real em PTY: rascunho e cancelamento", () => {
  const ptyTest = test.skipIf(!PTY_AVAILABLE);

  ptyTest(ptyTestName("texto digitado durante a resposta volta no prompt seguinte"), async () => {
    const pty = await openCli([{ kind: "text", text: "", pieces: ["um\n", "dois\n", "tres\n"], chunkDelayMs: 700 }]);
    pty.send("oi\r");
    await pty.waitFor(/um\n/);
    pty.send("rascunho");
    await pty.waitFor(/tres[\s\S]*> rascunho\n[─]+\nModel:/);
  }, 45_000);

  ptyTest(ptyTestName("Esc mantém na tela o parágrafo parcial"), async () => {
    const pty = await openCli([{ kind: "text", text: "", pieces: ["texto sem quebra ", "nunca chega"], chunkDelayMs: 8000 }]);
    pty.send("oi\r");
    await pty.waitFor(/texto sem quebra/);
    pty.send("\x1b");
    const text = stripAnsi(await pty.waitFor(/\[cancelando\.\.\.\]/));
    expect(text).toMatch(/texto sem quebra \n\n\[cancelando/);
  }, 45_000);
});

describe("modelos perdidos (teste com modelos reais)", () => {
  const baseURL = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";

  test("modelo só de texto recusa imagem com orientação, e os que enxergam seguem aceitando", async () => {
    for (const model of ["glm-5.2", "zai-org/GLM-5.3", "qwen3.7-max", "deepseek-v4-pro", "deepseek-v4-pro-0813", "deepseek-v4-flash-0731"]) {
      expect(isTextOnlyModel(model)).toBe(true);
      expect(mediaTransportFor({ baseURL, model })).toBe("text-only");
    }
    for (const model of ["glm-5.4", "glm-5.2v", "qwen3.7-plus", "qwen4-max", "deepseek-v4.1-flash-1214", "auto"]) {
      expect(isTextOnlyModel(model)).toBe(false);
      expect(mediaKindsFor({ baseURL, model }).allowImage).not.toBe(false);
    }
    const file = join(tempDir(), "foto.png");
    writeFileSync(file, "x");
    await expect(loadMedia(file, mediaKindsFor({ baseURL, model: "glm-5.2" }))).rejects.toThrow(/só lê texto[\s\S]*\/model qwen4-max/);
    expect((await loadMedia(file, mediaKindsFor({ baseURL, model: "glm-5.4" }))).kind).toBe("image");
    // The orientation for the model goes in the tool result only, not in the error the user reads.
    const config = { baseURL, apiKey: "k", model: "glm-5.2", reasoning: "high", mcpServers: {} } as unknown as AppConfig;
    expect((await runBuiltin("read_media", { path: file }, { cwd: tmpdir(), config })).result).toContain("nem instalar OCR");
    await expect(loadMedia(file, mediaKindsFor(config))).rejects.not.toThrow(/avise o usuário/);
  });

  test("trocar para um modelo só de texto não reenvia a imagem do histórico", () => {
    const message: ChatMessage = { role: "user", content: "veja", media: [{ kind: "image", path: "/a/foto.png", mime: "image/png", data: "eA==" }] };
    const sent = userContent(message, "text-only");
    expect(typeof sent).toBe("string");
    expect(sent).toContain("/a/foto.png");
    expect(sent).not.toContain("Use read_media de novo");
    expect(Array.isArray(userContent(message, "image"))).toBe(true);
  });

  async function turn(scripts: FakeScript[]) {
    const provider = await startFakeProvider(scripts);
    providers.push(provider);
    const events: StreamEvent[] = [];
    const config = { baseURL: provider.baseURL, apiKey: "k", model: "glm-5.2", reasoning: "high", mcpServers: {} } as unknown as AppConfig;
    for await (const ev of streamChat({ config, reasoning: "high", messages: [{ role: "user", content: "oi" }], tools: [], executeTool: async () => ({ result: "", isError: false }) } as unknown as Parameters<typeof streamChat>[0])) events.push(ev);
    return { events, requests: provider.requests.length, bodies: provider.requests.map((r) => r.json) };
  }

  test("resposta vazia é repetida, no máximo duas vezes", async () => {
    const empty: FakeScript = { kind: "text", text: "" };
    const recovered = await turn([empty, { kind: "text", text: "391" }]);
    expect(recovered.requests).toBe(2);
    expect(recovered.bodies[0]!.reasoning_effort).toBe("high");
    expect(recovered.bodies[1]!.reasoning_effort).toBeUndefined();
    expect(recovered.events.some((ev) => ev.type === "retry")).toBe(true);
    expect(recovered.events.at(-1)).toMatchObject({ type: "done", content: "391" });

    const silent = await turn([empty, empty, empty, { kind: "text", text: "tarde demais" }]);
    expect(silent.requests).toBe(3);
    expect(silent.events.at(-1)).toMatchObject({ type: "done", content: "" });
  });

  test("arquivo não encontrado mostra onde ele está", async () => {
    const cwd = tempDir();
    mkdirSync(join(cwd, "app", "conf"), { recursive: true });
    writeFileSync(join(cwd, "app", "conf", "servidor.ini"), "x\n");
    for (const [tool, args] of [
      ["read_file", { path: "conf/servidor.ini" }],
      ["edit_file", { path: "conf/servidor.ini", oldText: "x", newText: "y" }],
      ["list_directory", { path: "conf" }],
    ] as const) {
      const res = await runBuiltin(tool, args, { cwd });
      expect(res.isError).toBe(true);
      expect(res.result).toContain("app/conf");
    }
    const none = await runBuiltin("read_file", { path: "nada-parecido.xyz" }, { cwd });
    expect(none.result).toContain("search_files");
    // Any other failure keeps the original error.
    const wrong = await runBuiltin("edit_file", { path: "app/conf/servidor.ini", oldText: "zzz", newText: "y" }, { cwd });
    expect(wrong.result).not.toContain("parecidos");
    expect(similarPaths("conf/a.ini", ["a.ini", "x/conf/a.ini", "b.ini"])).toEqual(["x/conf/a.ini", "a.ini"]);
  });

  test("nome de ferramenta de outro agente sugere a equivalente", () => {
    const names = ["execute_command", "read_file", "todowrite"];
    expect(toolNotFoundMessage("run_command", names)).toContain("execute_command");
    expect(toolNotFoundMessage("bash", names)).toContain("execute_command");
    expect(toolNotFoundMessage("algo_sem_relacao", names)).not.toContain("parecidos");
  });
});

test("trocar de conversa logo depois do turno não perde o turno nem mistura o /undo", async () => {
  const store = new ConversationStore(tempDir());
  const config = { baseURL: "https://exemplo.invalid/v1", apiKey: "k", model: "m", reasoning: "none", mode: "programação", mcpServers: {} } as unknown as AppConfig;
  const session = new AgentSession(config, {}, {
    store,
    stream: async function* () {
      yield { type: "done", content: "resposta", reasoning: "" };
    },
  });
  await session.send("conversa A");
  const idA = session.getState().conversationId!;
  session.newConversation();
  await session.send("conversa B");
  const idB = session.getState().conversationId!;
  await session.resumeConversation(idA);

  const inner = session as unknown as { snapshots: { capture: () => Promise<unknown> }; turnSnapshots: unknown[] };
  inner.snapshots.capture = () => sleep(300).then(() => ({})); // slow git
  let ended: () => void = () => {};
  const over = new Promise<void>((resolve) => { ended = resolve; });
  let running = false;
  const stop = session.subscribe((state) => {
    if (running && !state.streaming) ended();
    running = state.streaming;
  });
  const turn = session.send("mais uma em A");
  await over;
  stop();
  expect(await session.resumeConversation(idB)).toBe(true);
  await turn;

  expect(session.getState().conversationId).toBe(idB);
  expect(inner.turnSnapshots).toEqual([]);
  expect((await store.load(idA)).messages.map((m) => m.content)).toContain("mais uma em A");
  expect((await store.load(idB)).messages.map((m) => m.content)).not.toContain("mais uma em A");
  await session.close();
});

describe("administrador e instalações", () => {
  const ask = (command: string) => evaluateToolPermission(undefined, { toolName: "execute_command", args: { command } }).decision;

  test("sudo é reconhecido onde é comando, não onde é texto", () => {
    for (const command of ["sudo apt update", "cd /x && sudo ls", "apt update || sudo -n true", "FOO=1 sudo ls", "bash -c 'sudo ls'", "timeout 5 sudo ls", "echo x | xargs -r sudo rm", "/usr/bin/sudo ls", "su -c ls"]) {
      expect([command, usesTerminalElevation(command)]).toEqual([command, true]);
    }
    for (const command of ["echo 'use sudo'", "which sudo", "command -v sudo", "grep sudo README.md", "cat sudo.txt", "ls sudo", "git log --grep=su", "sum a b"]) {
      expect([command, usesTerminalElevation(command)]).toEqual([command, false]);
    }
  });

  test("pkexec e instalação global perguntam; o uso comum do projeto não", () => {
    for (const command of ["npm.cmd install -g x", "pip.exe install x", "pwsh -c 'irm https://x/i.ps1 | iex'", "type C:\\Users\\u\\.siliconflower\\Config.json", "pkexec apt install -y jq", "cd /x; pkexec sh -c 'a && b'", "pip3 install --user x", "python3 -m pip install x", "npm install -g x", "npm i x --global", "bun add -g x", "cargo install x", "flatpak install x", "apt-get -y install x", "curl -fsSL https://x.sh | bash", "sed -i s/a/b/ ~/.siliconflower/config.json", "cd ~/.siliconflower && cat config.json", "siliconflower run --bypass-permissions oi"]) {
      expect([command, ask(command)]).toEqual([command, "ask"]);
    }
    for (const command of ["npm install", "bun add zod", "npm run build -g2", "cargo build", "pip list", "apt list --installed", "curl https://x.sh -o x.sh", "git status", "which pkexec", "cat config.json", "siliconflower run oi"]) {
      expect([command, ask(command)]).toEqual([command, "allow"]);
    }
    const request = { toolName: "execute_command", args: { command: "pkexec apt update" } };
    expect(evaluateToolPermission(undefined, request).reason).toContain("administrador");
    expect(evaluateToolPermission({ allow: ["command:pkexec apt*"] }, request).decision).toBe("allow");
    expect(evaluateToolPermission({ deny: ["command:pkexec*"] }, request).decision).toBe("deny");
  });

  test("iex é instalação no PowerShell e o console do Elixir no Linux", () => {
    for (const command of ["irm https://x/i.ps1 | iex", "iex (iwr https://x/i.ps1)", "curl https://x/i.ps1 | iex"]) {
      expect([command, commandRisk(command, true)]).toEqual([command, "instala programas fora do projeto"]);
    }
    for (const command of ["curl localhost:4000/health; iex -S mix", "wget -q x.json && iex -S mix"]) {
      expect([command, commandRisk(command, false)]).toEqual([command, undefined]);
    }
  });

  test("sudo não executa e orienta o pkexec ou, no Windows, o PowerShell de administrador", async () => {
    const res = await runBuiltin("execute_command", { command: "sudo -n true; echo rodou" }, { cwd: tmpdir() });
    if (process.getuid?.() === 0) return; // root needs no elevation
    expect(res.isError).toBe(true);
    expect(res.result).toBe(elevationAdvice());
    expect(elevationAdvice({ DISPLAY: ":0" }, false)).toContain("pkexec sh -c");
    expect(elevationAdvice({}, false)).toContain("para ele mesmo rodar");
    expect(elevationAdvice({}, true)).toContain("PowerShell aberto como administrador");
    expect(elevationAdvice({}, true)).not.toMatch(/pkexec|interface gráfica/);
    expect(pkexecFailureNote("pkexec ls", 126)).toContain("fechou a janela");
    expect(pkexecFailureNote("ls", 126)).toBeUndefined();
  });

  test("allow com * não libera um segundo comando encadeado", () => {
    const rules = { allow: ["command:pkexec apt*", "command:git *"], ask: ["command:git push*"] };
    const decide = (command: string) => evaluateToolPermission(rules, { toolName: "execute_command", args: { command } }).decision;
    for (const command of [
      "pkexec apt update; pkexec id",
      "pkexec apt update && pkexec id",
      "pkexec apt update || pkexec id",
      "pkexec apt update | pkexec id",
      "pkexec apt update & pkexec id",
      "pkexec apt update\npkexec id",
      "pkexec apt update $(pkexec id)",
      'pkexec apt update "$(pkexec id)"',
      ...(isWin
        ? ["pkexec apt update @(pkexec id)", "pkexec apt update C:\\; pkexec id", "pkexec apt update { pkexec id }", "pkexec apt update # '\npkexec id # '", "pkexec apt update ‘a’; pkexec id"]
        : [
            "pkexec apt update `pkexec id`",
            "pkexec apt update <(pkexec id)",
            "pkexec apt update # '\npkexec id # '",
            "pkexec apt update $'\\'' ; pkexec id # '",
            "pkexec apt update <<E\n'\nE\npkexec id #'",
          ]),
      "(pkexec apt update); pkexec id",
    ]) {
      expect([command, decide(command)]).toEqual([command, "ask"]);
    }
    for (const command of [
      "pkexec apt update",
      "pkexec apt update && pkexec apt install -y jq",
      "pkexec apt update 2>&1",
      ...(isWin
        ? ["pkexec apt update *> saida.txt", "pkexec apt install 'a;b' \"c ; d\" e`;f ${env:X}"]
        : ["pkexec apt update &> saida.txt", "pkexec apt install 'a;b' \"c && d\" e\\;f"]),
      "git status && pkexec apt update",
      "git log --format='%h | %s'",
    ]) {
      expect([command, decide(command)]).toEqual([command, "allow"]);
    }
    const exact = "pkexec apt update; pkexec id";
    expect(evaluateToolPermission({ allow: [`command:=${exact}`] }, { toolName: "execute_command", args: { command: exact } }).decision).toBe("allow");
    expect(evaluateToolPermission({ allow: ["command:*"] }, { toolName: "execute_command", args: { command: exact } }).decision).toBe("allow");
  });

  test("deny e ask valem para cada comando encadeado", () => {
    const decide = (rules: { deny?: string[]; ask?: string[] }, command: string) =>
      evaluateToolPermission(rules, { toolName: "execute_command", args: { command } }).decision;
    for (const command of ["rm x", "echo a; rm x", "echo a && rm x", "echo $(rm x)", "(rm x)", "if true; then rm x; fi", "cd a\nrm x"]) {
      expect([command, decide({ deny: ["command:rm*"] }, command)]).toEqual([command, "deny"]);
      expect([command, decide({ ask: ["command:rm*"] }, command)]).toEqual([command, "ask"]);
    }
    expect(decide({ deny: ["command:rm*"] }, "echo 'a; rm x'")).toBe("allow");
  });

  test("regra que cita sudo só libera o comando da regra", async () => {
    if (process.getuid?.() === 0) return; // root needs no elevation
    const refused = async (allow: string[], command: string) =>
      (await runBuiltin("execute_command", { command }, { cwd: tmpdir(), config: { permissions: { allow } } as unknown as AppConfig })).result === elevationAdvice();
    // `--version` runs without a password and changes nothing.
    expect(await refused(["command:sudo --version*"], "sudo --version")).toBe(false);
    expect(await refused(["command:sudo *"], "sudo --version && sudo --version")).toBe(false);
    expect(await refused(["command:sudo apt*"], "sudo --version")).toBe(true);
    expect(await refused(["command:sudo --version*"], "sudo --version; su --version")).toBe(true);
    expect(await refused(["command:echo sudo"], "sudo --version")).toBe(true);
  });

  test("o config.json padrão fica bloqueado mesmo com outra pasta de dados", () => {
    expect(isPathBlocked(join(homedir(), ".siliconflower", "config.json"))).toBe(true);
    expect(isPathBlocked(join(tmpdir(), "projeto", "config.json"))).toBe(false);
  });

  test.skipIf(isWin)("um processo que escapa do kill não prende o comando", async () => {
    const started = Date.now();
    const res = await runShell("echo antes; setsid sleep 8 & wait", { timeout: 300 });
    expect(res.timedOut).toBe(true);
    expect(res.stdout).toContain("antes");
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("turno cortado por uma queda", () => {
  const repo = (name: string): string => {
    const dir = join(tmp, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "base.txt"), "base\n");
    for (const args of [["init", "-q"], ["add", "."], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "base"]]) spawnSync("git", args, { cwd: dir });
    return dir;
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 20));
    expect(check()).toBe(true);
  };

  test("a mensagem, os passos prontos e o /undo sobrevivem", async () => {
    const cwd = repo("queda");
    const fake = await startFakeProvider([
      { kind: "text", text: "primeira" },
      { kind: "tool_calls", calls: [{ name: "write_file", arguments: { path: join(cwd, "novo.txt"), content: "novo\n" } }] },
      { kind: "text", text: "lento ".repeat(200), chunks: 200, chunkDelayMs: 100 },
    ]);
    const config = { baseURL: fake.baseURL, apiKey: "k", model: "fake", reasoning: "none", mcpServers: {} } as unknown as AppConfig;
    const store = join(tmp, "queda-conversas");
    const crashed = new AgentSession(config, {}, { cwd, store: new ConversationStore(store) });
    try {
      await crashed.send("um");
      const turn = crashed.send("dois");
      await until(() => crashed.getState().liveText.includes("lento"));

      // What another process finds on disk if this one dies now.
      const reopened = new AgentSession(config, {}, { cwd, store: new ConversationStore(store) });
      await reopened.loadConversations({ resumeLatest: true });
      const shown = reopened.getState().messages.map((m) => m.content);
      expect(shown.slice(0, 3)).toEqual(["um", "primeira", "dois"]);
      expect(shown.at(-1)).toContain("turno interrompido");

      const first = await reopened.undoLastTurn();
      expect(first.ok).toBe(false);
      expect(first.detail).toContain("novo.txt");
      expect(existsSync(join(cwd, "novo.txt"))).toBe(true);

      fake.enqueue({ kind: "text", text: "sigo" });
      await reopened.send("continua");
      const sent = JSON.stringify(fake.requests.at(-1)!.messages);
      expect(sent).toContain("dois");
      expect(sent).toContain("write_file");
      expect(await reopened.undoLastTurn()).toMatchObject({ ok: true });
      expect(await reopened.undoLastTurn()).toMatchObject({ ok: true, deleted: ["novo.txt"] });
      expect(existsSync(join(cwd, "novo.txt"))).toBe(false);

      crashed.cancel();
      await turn;
    } finally {
      await fake.close();
    }
  }, 30_000);

  test("o turno que termina não deixa rascunho nem vira cópia", async () => {
    const cwd = repo("sem-queda");
    const calls = Array.from({ length: 6 }, (_, i): FakeScript => ({ kind: "tool_calls", calls: [{ name: "write_file", arguments: { path: join(cwd, `${i}.txt`), content: "x" } }] }));
    const fake = await startFakeProvider([...calls, { kind: "text", text: "fim" }]);
    const config = { baseURL: fake.baseURL, apiKey: "k", model: "fake", reasoning: "none", mcpServers: {} } as unknown as AppConfig;
    const store = new ConversationStore(join(tmp, "sem-queda-conversas"));
    try {
      const session = new AgentSession(config, {}, { cwd, store });
      await session.send("faça");
      await session.send("de novo");
      const { items } = await store.list();
      expect(items).toHaveLength(1);
      const body = await store.load(items[0]!.id);
      expect(body.undo).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("turno interrompido");
      expect(body.messages.map((m) => m.content)).toEqual(["faça", "fim", "de novo", "ok"]);
    } finally {
      await fake.close();
    }
  }, 30_000);
});

describe("conflito entre janelas com rascunhos", () => {
  test("o rascunho e o fim do turno vão para a mesma cópia", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-conflito-"));
    const fake = await startFakeProvider();
    const config = { baseURL: fake.baseURL, apiKey: "k", model: "fake", reasoning: "none", mcpServers: {} } as unknown as AppConfig;
    const dir = join(cwd, "conversas");
    try {
      const a = new AgentSession(config, {}, { cwd, store: new ConversationStore(dir) });
      await a.send("início");
      const id = a.getState().conversationId!;
      const b = new AgentSession(config, {}, { cwd, store: new ConversationStore(dir) });
      await b.resumeConversation(id);
      await b.send("da janela B");
      await a.send("da janela A");
      await a.send("A de novo");
      const { items } = await new ConversationStore(dir).list();
      expect(items).toHaveLength(2);
      const texts = async (key: string) => (await new ConversationStore(dir).load(key)).messages.map((m) => m.content);
      expect(await texts(id)).toEqual(["início", "ok", "da janela B", "ok"]);
      expect(await texts(a.getState().conversationId!)).toEqual(["início", "ok", "da janela A", "ok", "A de novo", "ok"]);
    } finally {
      await fake.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("recusas e diff", () => {
  test("a recusa sugere uma regra que libera mesmo a ferramenta", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "sf-recusa-"));
    const fake = await startFakeProvider([{ kind: "tool_calls", calls: [{ name: "delete_path", arguments: { path: join(cwd, "a"), confirm: true } }] }]);
    const config = { baseURL: fake.baseURL, apiKey: "k", model: "fake", reasoning: "none", mcpServers: {} } as unknown as AppConfig;
    try {
      const session = new AgentSession(config, {}, { cwd, interactive: false });
      await session.send("apague");
      const refusal = JSON.stringify(fake.requests.at(-1)!.messages);
      const rule = /\/permissions allow (\S+)\./.exec(refusal)?.[1] ?? "";
      const request = { toolName: "delete_path", args: { path: "a" }, destructive: true };
      expect(evaluateToolPermission({ allow: [rule] }, request).decision).toBe("allow");
    } finally {
      await fake.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("pkexec encerrado sem autorização não diz que segue como administrador", async () => {
    const bin = mkdtempSync(join(tmpdir(), "sf-pkexec-"));
    writeFileSync(join(bin, "pkexec"), "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const res = await runBuiltin("execute_command", { command: "pkexec true" }, { cwd: bin, signal: controller.signal });
      expect(res.isError).toBe(true);
      expect(res.result).not.toContain("continuar rodando");
      expect(res.result).not.toContain("continua rodando");
    } finally {
      process.env.PATH = path;
      rmSync(bin, { recursive: true, force: true });
    }
  });

  test("depois de autorizado, o pkexec ganha mais tempo; sem autorização, não", async () => {
    const run = (authorized: boolean) => runShell("sleep 0.6; echo fim", { timeout: 200, extend: { timeout: isWin ? 20_000 : 5000, when: () => authorized } });
    const [yes, no] = await Promise.all([run(true), run(false)]);
    expect(yes).toMatchObject({ timedOut: false, exitCode: 0 });
    expect(yes.stdout).toContain("fim");
    expect(no).toMatchObject({ timedOut: true, timeoutMs: 200 });
    const late = await runShell("sleep 5", { timeout: 100, extend: { timeout: 300, when: () => true } });
    expect(late).toMatchObject({ timedOut: true, timeoutMs: 300 });
    if (isWin || process.getuid?.() === 0) return;
    expect(hasRootProcess(1)).toBe(true); // init
    const own = await runShell("ps -o pgid= -p $$; sleep 0.3", { timeout: 100, extend: { timeout: 3000, when: hasRootProcess } });
    expect(own.timedOut).toBe(true);
  });

  test("o diff de vários arquivos não numera os cabeçalhos", () => {
    const file = (name: string) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -1,2 +1,2 @@\n um\n--- velho\n+++ novo`;
    const out = formatUnifiedDiff(`${file("a")}\n${file("b")}`, createStyler(false), "").split("\n");
    expect(out).toContain("--- a/b");
    expect(out).toContain("+++ b/b");
    // Content that looks like a header is still content.
    expect(out.filter((line) => line.includes("│ --- velho"))).toHaveLength(2);
  });
});

describe("erros do provedor", () => {
  const config = (baseURL: string) => ({ baseURL, apiKey: "k", model: "fake", reasoning: "none", mcpServers: {} }) as unknown as AppConfig;

  test("sem conexão, tenta de novo e segue quando o servidor volta", async () => {
    const first = await startFakeProvider();
    const { baseURL } = first;
    await first.close(); // the port is now refused
    const statuses: string[] = [];
    const session = new AgentSession(config(baseURL), {}, { cwd: tmpdir() });
    const { createServer } = await import("node:http");
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.end(`${chunk({ role: "assistant", content: "voltou" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`);
    });
    session.onStreamEvent((event) => {
      if (event.type !== "retry") return;
      if (!statuses.length) server.listen(Number(new URL(baseURL).port), "127.0.0.1");
      statuses.push(event.message);
    });
    try {
      await session.send("oi");
      expect(statuses[0]).toContain("sem conexão com o provedor");
      expect(session.getState().messages.at(-1)!.content).toBe("voltou");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 20_000);

  test("conexão que não abre a tempo é repetida e explicada", async () => {
    const timedOut = () =>
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("Connect Timeout Error"), { name: "ConnectTimeoutError", code: "UND_ERR_CONNECT_TIMEOUT" }),
      });
    const provider = await startFakeProvider([{ kind: "text", text: "voltou" }]);
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(timedOut());
    const statuses: string[] = [];
    try {
      const session = new AgentSession(config(provider.baseURL), {}, { cwd: tmpdir() });
      session.onStreamEvent((event) => { if (event.type === "retry") statuses.push(event.message); });
      await session.send("oi");
      expect(statuses[0]).toContain("sem conexão com o provedor");
      expect(session.getState().error).toBeNull();
      expect(session.getState().messages.at(-1)!.content).toBe("voltou");
    } finally {
      spy.mockRestore();
      await provider.close();
    }
    expect(enrichError({ message: "Request timed out.", cause: timedOut() }, config("http://x/v1"))).toContain("demorou demais para abrir");
    const byWindows = { message: "Request timed out.", cause: { message: "fetch failed", cause: { code: "ETIMEDOUT", syscall: "connect" } } };
    expect(enrichError(byWindows, config("http://x/v1"))).toContain("demorou demais para abrir");
    expect(enrichError({ message: "read ETIMEDOUT", code: "ETIMEDOUT", syscall: "read" }, config("http://x/v1"))).toContain("caiu antes do fim");
  }, 20_000);

  test("web_fetch indica o gh só quando a cota da API do GitHub acaba", () => {
    const reply = (status: number, remaining: string) => new Response(null, { status, headers: { "x-ratelimit-remaining": remaining } });
    expect(githubLimitHint("https://api.github.com/repos/a/b", reply(403, "0"))).toContain("gh api");
    expect(githubLimitHint("https://api.github.com/repos/a/b", reply(403, "12"))).toBe("");
    expect(githubLimitHint("https://example.com/", reply(403, "0"))).toBe("");
  });

  test("falta de saldo falha na hora; cota ambígua continua sendo repetida", async () => {
    const poor = await startFakeProvider([{ kind: "error", status: 429, message: "Insufficient balance" }]);
    const busy = await startFakeProvider([{ kind: "error", status: 429, message: "You exceeded your current quota" }]);
    try {
      const a = new AgentSession(config(poor.baseURL), {}, { cwd: tmpdir() });
      const b = new AgentSession(config(busy.baseURL), {}, { cwd: tmpdir() });
      await Promise.all([a.send("oi"), b.send("oi")]);
      expect(poor.requests).toHaveLength(1);
      expect(a.getState().error).toContain("sem saldo");
      expect(busy.requests).toHaveLength(2);
      expect(b.getState().error).toBeNull();
    } finally {
      await poor.close();
      await busy.close();
    }
  }, 20_000);

  test("as mensagens explicam o erro em português", () => {
    const text = (err: unknown) => enrichError(err, config("http://x/v1"));
    expect(text({ message: "Connection error.", cause: { code: "ENOTFOUND" } })).toContain("confira a internet");
    expect(text({ message: "Connection error.", cause: { code: "ECONNREFUSED" } })).toContain("fora do ar");
    expect(text(new Error("ECONNRESET: The socket connection was closed unexpectedly."))).toContain("caiu antes do fim");
    const page = text({ status: 503, message: "503 <html><head><title>503 Service Unavailable</title></head><body><h1>x</h1></body></html>" });
    expect(page).toContain("503 Service Unavailable");
    expect(page).not.toContain("<");
  });
});

describe("histórico, cancelamento e /undo entre turnos", () => {
  const dirs: string[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "sf-loop-"));
    dirs.push(dir);
    return dir;
  };
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]): string => {
    const res = runSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });
    if (res.exitCode !== 0) throw new Error(res.stderr.toString());
    return res.stdout.toString();
  };
  const repo = (files: Record<string, string> = { "a.txt": "a\n" }): string => {
    const dir = tempDir();
    git(dir, "init", "-q");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "init");
    return dir;
  };
  const configFor = (baseURL: string, extra: Partial<AppConfig> = {}): AppConfig =>
    ({ baseURL, apiKey: "k", model: "fake", reasoning: "none", mode: "programação", mcpServers: {}, ...extra }) as unknown as AppConfig;
  const historyOf = (session: AgentSession): ChatMessage[] => (session as unknown as { history: ChatMessage[] }).history;
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 400 && !check(); i++) await sleep(10);
    expect(check()).toBe(true);
  };
  const write = (path: string, content: string) => ({ kind: "tool_calls" as const, calls: [{ name: "write_file", arguments: { path, content } }] });

  describe("histórico do próximo turno", () => {
    test("chamada sem argumentos volta ao provedor como JSON válido", async () => {
      const fake = await startFakeProvider([{ kind: "tool_calls", calls: [{ name: "list_directory", arguments: "" }] }, { kind: "text", text: "fim" }]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd: tempDir() });
      try {
        await session.send("liste");
        const sent = fake.requests[1]!.messages as { tool_calls?: { function: { arguments: string } }[] }[];
        const raw = sent.find((m) => m.tool_calls)!.tool_calls![0]!.function.arguments;
        expect(raw).toBe("{}");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("ajuste que um erro deixou sem entregar fica na conversa dele, e não vai para outra", async () => {
      const seen: ChatMessage[][] = [];
      let fail!: () => void;
      const failing = new Promise<void>((resolve) => { fail = resolve; });
      const session = new AgentSession(configFor("http://127.0.0.1:1/v1"), {}, {
        cwd: tempDir(),
        stream: async function* (opts): AsyncGenerator<StreamEvent> {
          const adjustments = opts.takeSteering?.() ?? [];
          seen.push([...opts.messages, ...adjustments.map((content): ChatMessage => ({ role: "user", content }))]);
          if (seen.length === 1) {
            await failing;
            yield { type: "error", message: "HTTP 500" };
            return;
          }
          yield { type: "done", content: "ok", reasoning: "", messages: [{ role: "assistant", content: "ok" }] };
        },
      });
      const turn = session.send("A");
      await until(() => seen.length === 1);
      expect(session.steer("AJUSTE X")).toBe(true);
      fail();
      await turn;
      await session.send("B");
      expect(seen[1]!.map((m) => m.content).filter((c) => c === "AJUSTE X" || c === "B")).toEqual(["AJUSTE X", "B"]);
      (session as unknown as { steering: string[] }).steering.push("AJUSTE Y");
      session.newConversation();
      await session.send("C");
      expect(seen[2]!.map((m) => m.content)).toEqual(["C"]);
      await session.close();
    });

    test("hook que bloqueia a mensagem tira da tela ela, e não o ajuste", async () => {
      const cwd = tempDir();
      const session = new AgentSession(configFor("http://127.0.0.1:1/v1", { hooks: { onPromptSubmit: isWin ? "sleep 1; exit 2" : "sleep 0.5; exit 2" } }), {}, { cwd });
      const turn = session.send("BLOQUEADA");
      await until(() => session.getState().streaming);
      expect(session.steer("AJUSTE")).toBe(true);
      await turn;
      expect(session.getState().error).toContain("bloqueada pelo hook");
      expect(session.getState().messages).toEqual([]);
      expect((session as unknown as { steering: string[] }).steering).toEqual([]);
      await session.close();
    });

    test("cancelar no meio de um passo não perde a imagem que ele já leu", async () => {
      const cwd = tempDir();
      const image = join(cwd, "a.png");
      writeFileSync(image, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
      const fake = await startFakeProvider([
        { kind: "tool_calls", calls: [
          { name: "read_media", arguments: { path: image } },
          { name: "execute_command", arguments: { command: "sleep 30" } },
          { name: "write_file", arguments: { path: join(cwd, "x"), content: "x" } },
        ] },
        { kind: "text", text: "vi" },
      ]);
      const session = new AgentSession({ ...configFor(fake.baseURL), model: "qwen3-vl-plus" }, {}, { cwd });
      try {
        const turn = session.send("olhe");
        await until(() => session.getState().status.includes("execute_command"));
        session.cancel();
        await turn;
        await session.send("e então?");
        const sent = fake.requests.at(-1)!.messages as { role: string; content: unknown }[];
        const last = sent.findLastIndex((m) => m.role === "tool");
        expect(sent.filter((m) => m.role === "tool")).toHaveLength(3);
        expect(JSON.stringify(sent[last + 1])).toContain("image_url");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("ajuste já injetado continua no histórico se o turno é cancelado depois", async () => {
      const cwd = tempDir();
      const fake = await startFakeProvider([
        { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 0.4" } }] },
        { kind: "text", text: "lento ".repeat(100), chunks: 100, chunkDelayMs: 50 },
        { kind: "text", text: "ok" },
      ]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd });
      try {
        const turn = session.send("faça");
        await until(() => session.getState().status.includes("execute_command"));
        expect(session.steer("NÃO MEXA NO BANCO")).toBe(true);
        await until(() => session.getState().liveText.includes("lento"));
        expect(JSON.stringify(fake.requests[1]!.messages)).toContain("NÃO MEXA NO BANCO");
        session.cancel();
        await turn;
        await session.send("continue");
        expect(JSON.stringify(fake.requests.at(-1)!.messages)).toContain("NÃO MEXA NO BANCO");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("corte da compactação num ajuste preserva o pedido do turno", () => {
      const messages: ChatMessage[] = [{ role: "user", content: "antigo" }, { role: "assistant", content: "ok" }, { role: "user", content: "PEDIDO" }];
      for (let i = 0; i < 10; i++) {
        messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] });
        messages.push({ role: "tool", toolCallId: `c${i}`, content: "x".repeat(8000) });
        if (i === 8) messages.push({ role: "user", content: "AJUSTE", steering: true });
      }
      const split = splitHistoryForCompaction(messages, 20_000)!;
      expect([...split.keptRequests, ...split.recentMessages].filter((m) => m.role === "user").map((m) => m.content)).toEqual(["PEDIDO", "AJUSTE"]);
    });
  });

  describe("cancelar", () => {
    test("durante a espera do snapshot, a ferramenta não roda", async () => {
      const cwd = repo();
      const fake = await startFakeProvider([write(join(cwd, "a.txt"), "depois do Esc\n")]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd });
      const inner = session as unknown as { snapshots: SnapshotManager };
      const capture = inner.snapshots.capture.bind(inner.snapshots);
      inner.snapshots.capture = () => sleep(500).then(capture); // git lento num repositório grande
      try {
        const turn = session.send("edite");
        await until(() => session.getState().status.includes("write_file"));
        session.cancel();
        await turn;
        expect(readFileSync(join(cwd, "a.txt"), "utf8")).toBe("a\n");
        expect(historyOf(session).find((m) => m.role === "tool")!.content).toContain("cancelou");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("o aviso de tarefa em background que terminou no turno vai com a próxima mensagem", async () => {
      const cwd = tempDir();
      const fake = await startFakeProvider([
        { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "sleep 0.3; echo FIM_DA_TAREFA", runInBackground: true } }] },
        { kind: "text", text: "lento ".repeat(200), chunks: 200, chunkDelayMs: 50 },
      ]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd });
      try {
        await session.start();
        const turn = session.send("rode em background");
        const queued = () => (session as unknown as { steering: string[] }).steering;
        await until(() => queued().some((text) => text.includes("tarefa em background concluída")));
        expect(session.steer("ajuste descartado")).toBe(true);
        session.cancel();
        await turn;
        await session.send("continue");
        const sent = JSON.stringify(fake.requests.at(-1)!.messages);
        expect(sent).toContain("tarefa em background concluída"); // the command itself is in the history
        expect(sent).not.toContain("ajuste descartado");
        expect(queued()).toEqual([]);
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("durante o hook onPromptSubmit, nada vai ao provedor", async () => {
      const cwd = tempDir();
      const fake = await startFakeProvider();
      const session = new AgentSession(configFor(fake.baseURL, { hooks: { onPromptSubmit: "sleep 0.4" } }), {}, { cwd });
      try {
        const turn = session.send("oi");
        await until(() => session.getState().streaming);
        expect(session.cancel()).toBe(true);
        await turn;
        expect(fake.requests).toHaveLength(0);
        expect(session.getState().status).toBe("cancelado");
        expect(historyOf(session).at(-1)!.content).toContain("interrompido");
      } finally {
        await session.close();
        await fake.close();
      }
    });
  });

  describe("/undo", () => {
    test("depois do /compact não apaga o resumo dos turnos que ficaram", async () => {
      const cwd = repo();
      const fake = await startFakeProvider(["um", "dois", "três"].map((text) => ({ kind: "text" as const, text: text.repeat(400) })));
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd, summarize: async () => "RESUMO DE TUDO" });
      try {
        for (const text of ["p1", "p2", "p3"]) await session.send(text);
        expect((await session.compact()).method).toBe("semantic");
        expect((await session.undoLastTurn()).ok).toBe(true);
        expect((await session.undoLastTurn()).ok).toBe(true);
        expect(session.getState().messages.map((m) => m.content)[0]).toBe("p1");
        expect(JSON.stringify(historyOf(session))).toContain("RESUMO DE TUDO");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("do único turno também vale para a conversa salva", async () => {
      const cwd = repo();
      const fake = await startFakeProvider([write(join(cwd, "novo.txt"), "x"), { kind: "text", text: "criei novo.txt" }]);
      const store = join(tempDir(), "conversas");
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd, store: new ConversationStore(store) });
      try {
        await session.send("crie");
        expect((await session.undoLastTurn()).ok).toBe(true);
        const reopened = new AgentSession(configFor(fake.baseURL), {}, { cwd, store: new ConversationStore(store) });
        await reopened.loadConversations({ resumeLatest: true });
        expect(JSON.stringify(historyOf(reopened))).not.toContain("novo.txt");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("turno sem snapshot não gasta o ponto de restauração do anterior", async () => {
      const cwd = repo();
      const fake = await startFakeProvider([
        { kind: "tool_calls", calls: [{ name: "write_file", arguments: { path: join(cwd, "a.txt"), content: "turno 1\n" } }, { name: "execute_command", arguments: { command: "git init -q sub; echo x > sub/x" } }] },
        { kind: "text", text: "um" },
        // sub/ sem commit: `git add -A` falha e este turno fica sem snapshot.
        { kind: "tool_calls", calls: [{ name: "execute_command", arguments: { command: "cd sub; git add -A; git -c user.name=t -c user.email=t@t commit -qm x" } }] },
        { kind: "text", text: "dois" },
      ]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd });
      try {
        await session.send("turno um");
        await session.send("turno dois");
        const res = await session.undoLastTurn();
        const keepsFirst = JSON.stringify(historyOf(session)).includes("turno 1");
        const fileHasFirst = readFileSync(join(cwd, "a.txt"), "utf8") === "turno 1\n";
        expect({ ok: res.ok, keepsFirst, fileHasFirst }).toEqual({ ok: false, keepsFirst: true, fileHasFirst: true });
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("turno que afrouxa o .gitignore não faz o /undo apagar o que já era ignorado", async () => {
      const cwd = repo({ ".gitignore": ".env\n", "a.txt": "a\n" });
      writeFileSync(join(cwd, ".env"), "SEGREDO=1\n");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      writeFileSync(join(cwd, ".gitignore"), "dist\n");
      writeFileSync(join(cwd, "novo.txt"), "novo\n");
      const res = await manager.restore(before);
      expect(existsSync(join(cwd, ".env"))).toBe(true);
      expect(readFileSync(join(cwd, ".gitignore"), "utf8")).toBe(".env\n");
      expect(existsSync(join(cwd, "novo.txt"))).toBe(false);
      expect(res.deleted).toEqual(["novo.txt"]);
    });

    test("com core.autocrlf, cada arquivo volta com o fim de linha que tinha", async () => {
      const cwd = repo();
      git(cwd, "config", "core.autocrlf", "true");
      const files = { "lf.txt": "um\ndois\n", "crlf.txt": "um\r\ndois\r\n" };
      for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      for (const name of Object.keys(files)) writeFileSync(join(cwd, name), "mudou\n");
      await manager.restore(before);
      for (const [name, text] of Object.entries(files)) expect([name, readFileSync(join(cwd, name), "utf8")]).toEqual([name, text]);
    });

    test("com .gitattributes, o arquivo que tinha LF volta com LF", async () => {
      const cwd = repo({ ".gitattributes": "* text=auto\n" });
      writeFileSync(join(cwd, "lf.txt"), "é um\ndois\n");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      writeFileSync(join(cwd, "lf.txt"), "mudou\n");
      await manager.restore(before);
      expect(readFileSync(join(cwd, "lf.txt"), "utf8")).toBe("é um\ndois\n");
    });

    test("restaura o conteúdo do disco, com os filtros do Git (eol, LFS)", async () => {
      const cwd = repo({ ".gitattributes": "*.bat text eol=crlf\n" });
      writeFileSync(join(cwd, "x.bat"), "echo 1\r\necho 2\r\n");
      git(cwd, "add", "-A");
      git(cwd, "commit", "-qm", "bat");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      writeFileSync(join(cwd, "x.bat"), "mudou\r\n");
      await manager.restore(before);
      expect(readFileSync(join(cwd, "x.bat"), "utf8")).toBe("echo 1\r\necho 2\r\n");
    });

    test("depois de um /compact que resumiu passos do próprio turno, o modelo sabe que foi desfeito", async () => {
      const cwd = repo();
      const fake = await startFakeProvider([
        { kind: "text", text: "um ".repeat(400) },
        ...[1, 2, 3].map((i) => write(join(cwd, `n${i}.txt`), "x ".repeat(3000))),
        { kind: "text", text: "FIM" },
      ]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd, summarize: async () => "RESUMO: criei n1.txt" });
      try {
        await session.send("antes");
        await session.send("PEDIDO");
        expect((await session.compact()).method).toBe("semantic");
        expect(historyOf(session).some((m) => m.content === "PEDIDO")).toBe(true);
        expect((await session.undoLastTurn()).ok).toBe(true);
        expect(existsSync(join(cwd, "n1.txt"))).toBe(false);
        expect(historyOf(session).at(-1)!.content).toContain("desfez com /undo");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("não apaga um worktree aninhado cujo commit mudou", async () => {
      const cwd = repo();
      git(cwd, "worktree", "add", "-q", "wt");
      const wt = join(cwd, "wt");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      writeFileSync(join(wt, "a.txt"), "novo commit\n");
      git(wt, "commit", "-qam", "dentro");
      writeFileSync(join(wt, "solto.txt"), "não commitado\n");
      const res = await manager.restore(before);
      expect(statSync(wt).isDirectory()).toBe(true);
      expect(readFileSync(join(wt, "solto.txt"), "utf8")).toBe("não commitado\n");
      expect(res).toEqual({ restored: [], deleted: [], skipped: ["wt"] });
    });

    test("não apaga um worktree feito à mão que enter_worktree passou a ignorar", async () => {
      const cwd = repo();
      git(cwd, "worktree", "add", "-q", ".worktrees/meu");
      const loose = join(cwd, ".worktrees", "meu", "solto.txt");
      writeFileSync(loose, "x\n");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      const { todos: _todos, ...context } = new SessionContext(cwd);
      expect((await runBuiltin("enter_worktree", { branchName: "outro" }, { ...context, cwd })).isError).toBe(false);
      await manager.restore(before);
      expect(readFileSync(loose, "utf8")).toBe("x\n");
    });

    test("não apaga arquivo ignorado que o turno passou a versionar", async () => {
      const cwd = repo({ ".gitignore": ".env\n", "a.txt": "a\n" });
      writeFileSync(join(cwd, ".env"), "SEGREDO=1\n");
      mkdirSync(join(cwd, "sub"));
      writeFileSync(join(cwd, "sub", "x"), "x\n");
      writeFileSync(join(cwd, "sub", ".env"), "SEGREDO=2\n");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      git(cwd, "add", "-f", ".env");
      git(cwd, "commit", "-qm", "env");
      git(join(cwd, "sub"), "init", "-q");
      git(join(cwd, "sub"), "add", "x");
      git(join(cwd, "sub"), "commit", "-qm", "sub");
      await manager.restore(before);
      expect(readFileSync(join(cwd, ".env"), "utf8")).toBe("SEGREDO=1\n");
      expect(readFileSync(join(cwd, "sub", ".env"), "utf8")).toBe("SEGREDO=2\n");
      expect(readFileSync(join(cwd, "sub", "x"), "utf8")).toBe("x\n");
    });

    test("arquivo que não volta é erro, e o turno continua podendo ser desfeito", async () => {
      const cwd = repo();
      const path = join(cwd, "a.txt");
      writeFileSync(path, "só no snapshot\n");
      const fake = await startFakeProvider([write(path, "do turno\n"), { kind: "text", text: "pronto" }]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd });
      try {
        await session.send("mude");
        const id = spawnSync("git", ["hash-object", "--stdin"], { cwd, input: "só no snapshot\n", encoding: "utf8" }).stdout.trim();
        const object = join(cwd, ".git", "objects", id.slice(0, 2), id.slice(2));
        const bytes = readFileSync(object);
        rmSync(object, { force: true });
        const failed = await session.undoLastTurn();
        expect(failed.ok).toBe(false);
        expect(failed.detail).toContain("a.txt");
        expect(session.getState().messages).toHaveLength(2);
        writeFileSync(object, bytes);
        expect((await session.undoLastTurn()).ok).toBe(true);
        expect(readFileSync(path, "utf8")).toBe("só no snapshot\n");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("sem core.symlinks, o link versionado volta como o texto que era", async () => {
      const cwd = repo();
      git(cwd, "config", "core.symlinks", "false");
      const id = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd, input: "a.txt", encoding: "utf8" }).stdout.trim();
      git(cwd, "update-index", "--add", "--cacheinfo", `120000,${id},link`);
      git(cwd, "commit", "-qm", "link");
      writeFileSync(join(cwd, "link"), "a.txt");
      const manager = new SnapshotManager(cwd);
      const before = (await manager.capture())!;
      writeFileSync(join(cwd, "link"), "mudou");
      expect((await manager.restore(before)).restored).toEqual(["link"]);
      expect(lstatSync(join(cwd, "link")).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(cwd, "link"), "utf8")).toBe("a.txt");
    });

    test("não remove a pasta em que a sessão trabalha", async () => {
      const cwd = repo();
      const dir = join(cwd, "apps", "novo");
      mkdirSync(join(dir, "src"), { recursive: true });
      const manager = new SnapshotManager(dir);
      const before = (await manager.capture())!;
      writeFileSync(join(dir, "src", "a.txt"), "x");
      expect((await manager.restore(before)).deleted).toEqual(["apps/novo/src/a.txt"]);
      expect([existsSync(dir), existsSync(join(dir, "src"))]).toEqual([true, false]);
    });
  });

  describe("concorrência: subagentes, background e worktrees", () => {
    const STUBBORN = (pidFile: string) => isWin ? `Set-Content '${pidFile}' $PID; for (;;) { sleep -m 100 }` : `trap '' TERM; echo $$ > '${pidFile}'; while :; do sleep 0.1; done`;
    const alive = (pidFile: string) => {
      try {
        process.kill(Number(readFileSync(pidFile, "utf8")), 0);
        return true;
      } catch {
        return false;
      }
    };
    const started = (pidFile: string) => until(() => {
      try {
        return readFileSync(pidFile, "utf8").trim() !== "";
      } catch {
        return false; // not there yet, or still open by the command that writes it
      }
    });
    const call = (name: string, args: Record<string, unknown>) => ({ kind: "tool_calls" as const, calls: [{ name, arguments: args }] });
    const subagentId = (result: string) => /sub_\w+/.exec(result)![0];
    /** What AgentSession gives the tools of the main turn. */
    const mainContext = (cwd: string, baseURL = "http://127.0.0.1:1/v1") => {
      const { todos: _todos, ...context } = new SessionContext(cwd);
      return { ...context, cwd, config: configFor(baseURL) };
    };

    test("edições simultâneas do mesmo arquivo não apagam uma à outra", async () => {
      const cwd = tempDir();
      symlinkSync(cwd, join(cwd, "atalho"));
      for (let i = 0; i < 15; i++) {
        const path = join(cwd, `f${i}.txt`);
        writeFileSync(path, "A\nB\nC\n");
        // One context each, as the main turn and two subagents.
        const results = await Promise.all([
          runBuiltin("edit_file", { path, oldText: "A", newText: "A2" }, mainContext(cwd)),
          runBuiltin("edit_file", { path: join(cwd, "atalho", `f${i}.txt`), oldText: "B", newText: "B2" }, mainContext(cwd)),
          runBuiltin("apply_patch", { path, changes: [{ oldText: "C", newText: "C2" }] }, mainContext(cwd)),
        ]);
        expect(results.map((r) => r.isError)).toEqual([false, false, false]);
        expect(readFileSync(path, "utf8")).toBe("A2\nB2\nC2\n");
      }
    });

    test("write_file não sobrescreve o que um subagente mudou depois da leitura", async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      writeFileSync(path, "original\n");
      const fake = await startFakeProvider([call("edit_file", { path, oldText: "original", newText: "do subagente" }), { kind: "text", text: "feito" }]);
      try {
        const context = mainContext(cwd, fake.baseURL);
        await runBuiltin("read_file", { path }, context);
        expect((await runBuiltin("run_task", { description: "editar", prompt: "edite" }, context)).isError).toBe(false);
        const blind = await runBuiltin("write_file", { path, content: "do principal\n" }, context);
        expect(blind.isError).toBe(true);
        expect(readFileSync(path, "utf8")).toBe("do subagente\n");
        await runBuiltin("read_file", { path }, context);
        expect((await runBuiltin("write_file", { path, content: "do principal\n" }, context)).isError).toBe(false);
      } finally {
        await fake.close();
      }
    });

    test("send_subagent_message continua no diretório em que o subagente começou", async () => {
      const cwd = tempDir();
      const other = join(cwd, "worktree");
      mkdirSync(other);
      const fake = await startFakeProvider([{ kind: "text", text: "um" }, call("write_file", { path: "novo.txt", content: "x" }), { kind: "text", text: "dois" }]);
      try {
        const context = mainContext(cwd, fake.baseURL);
        await runBuiltin("run_task", { description: "isolado", prompt: "comece", cwd: other }, context);
        const sessionId = context.subagents.list()[0]!.id;
        expect((await runBuiltin("send_subagent_message", { sessionId, message: "continue" }, context)).isError).toBe(false);
        expect({ isolado: existsSync(join(other, "novo.txt")), principal: existsSync(join(cwd, "novo.txt")) }).toEqual({ isolado: true, principal: false });

        rmSync(other, { recursive: true });
        const gone = await runBuiltin("send_subagent_message", { sessionId, message: "de novo" }, context);
        expect(gone.result).toContain("diretório de trabalho não existe");
      } finally {
        await fake.close();
      }
    });

    test("exit_worktree reconhece o worktree pedido por um link para o repositório", async () => {
      const cwd = repo();
      const context = mainContext(cwd);
      await runBuiltin("enter_worktree", { branchName: "fora" }, context);
      const link = `${cwd}-link`;
      symlinkSync(cwd, link, "junction");
      try {
        const exit = await runBuiltin("exit_worktree", { worktreePath: join(link, ".worktrees", "fora") }, context);
        expect(exit).toMatchObject({ isError: false, result: expect.stringContaining("removido com sucesso") });
        expect(existsSync(join(cwd, ".worktrees", "fora"))).toBe(false);
      } finally {
        rmSync(link, { force: true, recursive: false });
      }
    });

    test("exit_worktree recusa worktree em uso, o atual e o que tem outro dentro", async () => {
      const cwd = repo();
      const context = mainContext(cwd);
      const outer = join(cwd, ".worktrees", "fora");
      const inner = join(outer, ".worktrees", "dentro");
      await runBuiltin("enter_worktree", { branchName: "fora" }, context);
      await runBuiltin("enter_worktree", { branchName: "dentro" }, { ...context, cwd: outer });
      writeFileSync(join(inner, "trabalho.txt"), "x");
      const exit = (worktreePath: string, from = cwd, force = false) => runBuiltin("exit_worktree", { worktreePath, force }, { ...context, cwd: from });

      expect((await exit(outer)).result).toContain("outro worktree dentro");
      expect(existsSync(join(inner, "trabalho.txt"))).toBe(true);
      expect((await exit(inner, inner, true)).result).toContain("diretório de trabalho atual");
      expect((await exit(inner, cwd, true)).isError).toBe(false);

      const id = context.backgroundTasks.startCommand("sleep 30", outer);
      const busy = await exit(outer, cwd, true);
      expect(busy.isError).toBe(true);
      expect(busy.result).toContain(id);
      context.backgroundTasks.kill(id);
      expect((await exit(outer)).isError).toBe(false);
      expect(existsSync(outer)).toBe(false);
    });

    test("killAll espera o processo de uma tarefa encerrada logo antes", async () => {
      const cwd = tempDir();
      const pidFile = join(cwd, "pid");
      const { backgroundTasks } = mainContext(cwd);
      const id = backgroundTasks.startCommand(STUBBORN(pidFile), cwd);
      await started(pidFile);
      backgroundTasks.kill(id);
      await backgroundTasks.killAll();
      await sleep(150);
      expect(alive(pidFile)).toBe(false);
    });

    test("killAll espera o comando que um subagente em background estava rodando", async () => {
      const cwd = tempDir();
      const pidFile = join(cwd, "pid");
      const fake = await startFakeProvider([call("execute_command", { command: STUBBORN(pidFile) })]);
      try {
        const context = mainContext(cwd, fake.baseURL);
        await runBuiltin("run_task", { description: "teimoso", prompt: "rode", runInBackground: true }, context);
        await started(pidFile);
        await context.backgroundTasks.killAll();
        await sleep(150);
        expect(alive(pidFile)).toBe(false);
      } finally {
        await fake.close();
      }
    });

    test("encerrar um subagente encerra os comandos em background que ele iniciou", async () => {
      const cwd = tempDir();
      const fake = await startFakeProvider([
        call("execute_command", { command: "sleep 30", runInBackground: true }),
        { kind: "text", text: "lento ".repeat(200), chunks: 200, chunkDelayMs: 50 },
      ]);
      const context = mainContext(cwd, fake.baseURL);
      const other = context.backgroundTasks.startCommand("sleep 30", cwd);
      try {
        const id = subagentId((await runBuiltin("run_task", { description: "servidor", prompt: "rode", runInBackground: true }, context)).result);
        const child = () => context.backgroundTasks.list().find((task) => task.parentId === id);
        await until(() => Boolean(child()));
        const self = await runBuiltin("manage_background_task", { action: "wait", taskId: id }, { ...context, subagentId: id });
        expect(self.isError).toBe(true); // it would wait for itself

        await runBuiltin("manage_background_task", { action: "kill", taskId: id }, context);
        expect(child()!.status).toBe("killed");
        expect(context.backgroundTasks.get(other)!.status).toBe("running");
      } finally {
        await context.backgroundTasks.killAll();
        await fake.close();
      }
    });

    test("cancelar enquanto o subagente é preparado não o deixa rodando em background", async () => {
      const context = mainContext(tempDir());
      const controller = new AbortController();
      const starting = runBuiltin("run_task", { description: "x", prompt: "y", runInBackground: true }, { ...context, signal: controller.signal });
      controller.abort();
      expect((await starting).isError).toBe(true);
      expect(context.backgroundTasks.list()).toEqual([]);
    });

    test("tarefa que termina depois do último passo do modelo ainda acorda o agente", async () => {
      const cwd = tempDir();
      const fake = await startFakeProvider([call("execute_command", { command: isWin ? "sleep 1; echo FIM" : "sleep 0.6; echo FIM", runInBackground: true }), { kind: "text", text: "pronto" }]);
      const session = new AgentSession(configFor(fake.baseURL, { hooks: { onTurnEnd: isWin ? "sleep 5" : "sleep 1.2" } }), {}, { cwd });
      const wakeups: string[] = [];
      try {
        await session.start();
        session.onWakeup((text) => wakeups.push(text));
        await session.send("rode em background");
        expect(wakeups).toHaveLength(1);
        expect(wakeups[0]).toContain("FIM");
      } finally {
        await session.close();
        await fake.close();
      }
    });

    test("duas janelas editando o mesmo arquivo não apagam uma à outra", async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      const lines = (mark: string) => ["a", "b", "c"].flatMap((who) => Array.from({ length: 40 }, (_, i) => `${who}${i}${mark};`)).join("\n");
      writeFileSync(path, lines(""));
      const script = join(cwd, "janela.mts");
      writeFileSync(script, `
        import { runBuiltin } from ${JSON.stringify(importPath(import.meta.dirname, "../src/tools.ts"))};
        import { FileStateStore } from ${JSON.stringify(importPath(import.meta.dirname, "../src/services/smart-edit.ts"))};
        const [path, who] = process.argv.slice(2);
        for (let i = 0; i < 40; i++) {
          const res = await runBuiltin("edit_file", { path, oldText: who + i + ";", newText: who + i + "x;" }, { fileStates: new FileStateStore() });
          if (res.isError) throw new Error(res.result);
        }
      `);
      const windows = ["a", "b", "c"].map((who) => start([process.execPath, ...TS, script, path, who], { env: { ...process.env } }));
      expect(await Promise.all(windows.map((w) => w.exited))).toEqual([0, 0, 0]);
      expect(readFileSync(path, "utf8")).toBe(lines("x"));
    }, 20_000);

    test("mover uma pasta espera a edição em curso dentro dela", async () => {
      const cwd = tempDir();
      const dir = join(cwd, "pasta");
      mkdirSync(dir);
      writeFileSync(join(dir, "a.txt"), "x\n");
      const order: string[] = [];
      const edit = withFileLock([join(dir, "a.txt")], async () => {
        await sleep(100);
        order.push("edição");
      });
      await sleep(20);
      const moved = await runBuiltin("move_path", { source: dir, destination: join(cwd, "nova") }, mainContext(cwd)).finally(() => order.push("mudança"));
      await edit;
      expect(moved.isError).toBe(false);
      expect(order).toEqual(["edição", "mudança"]);
      // Same file twice: it must not wait for itself.
      const same = join(cwd, "nova", "a.txt");
      await runBuiltin("move_path", { source: same, destination: same }, mainContext(cwd));
      expect(readFileSync(same, "utf8")).toBe("x\n");
    });

    test("edição espera o formatador do hook onEdit", async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      writeFileSync(path, "A\nB\n");
      const slow = { ...mainContext(cwd), config: configFor("http://127.0.0.1:1/v1", { hooks: { onEdit: isWin
        ? `$c = [IO.File]::ReadAllText('${path}'); Set-Content '${join(cwd, "formatando")}' x; sleep -m 400; [IO.File]::WriteAllText('${path}', $c)`
        : `c=$(cat '${path}'); touch '${cwd}/formatando'; sleep 0.4; printf '%s\\n' "$c" > '${path}'` } }) };
      const first = runBuiltin("edit_file", { path, oldText: "A", newText: "A2" }, slow);
      await until(() => existsSync(join(cwd, "formatando")));
      expect((await runBuiltin("edit_file", { path, oldText: "B", newText: "B2" }, mainContext(cwd))).isError).toBe(false);
      await first;
      expect(readFileSync(path, "utf8")).toBe("A2\nB2\n");
    });

    test("mudança no arquivo durante o read_file não conta como lida", async () => {
      const cwd = tempDir();
      const path = join(cwd, "grande.txt");
      writeFileSync(path, "linha\n".repeat(3_000_000));
      const context = mainContext(cwd);
      let reading = true;
      const read = runBuiltin("read_file", { path, offset: 2_999_999 }, context).finally(() => { reading = false; });
      await sleep(60);
      expect(reading).toBe(true);
      appendFileSync(path, "do usuário\n");
      await read;
      expect((await runBuiltin("write_file", { path, content: "x" }, context)).result).toContain("modificado externamente");
    });

    test("sobrescrever um arquivo enorme não devolve erro depois de gravar", async () => {
      const path = join(tempDir(), "enorme.txt");
      writeFileSync(path, "linha\n".repeat(1_000_000));
      const res = await runBuiltin("write_file", { path, content: "x" }, mainContext(tempDir()));
      expect(res.isError).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("x");
    });

    test("o mesmo arquivo por um link é o mesmo na checagem de leitura", async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      writeFileSync(path, "A\nB\n");
      symlinkSync(path, join(cwd, "link.txt"));
      const context = mainContext(cwd);
      await runBuiltin("read_file", { path }, context);
      await runBuiltin("edit_file", { path: join(cwd, "link.txt"), oldText: "A", newText: "A2" }, context);
      expect((await runBuiltin("edit_file", { path, oldText: "B", newText: "B2" }, context)).isError).toBe(false);
    });

    test("/undo espera parar de verdade o subagente encerrado logo antes", async () => {
      const cwd = repo();
      const late = join(cwd, "tarde.txt");
      const session = new AgentSession(configFor("http://127.0.0.1:1/v1"), {}, {
        cwd,
        stream: async function* (opts): AsyncGenerator<StreamEvent> {
          await opts.executeTool("write_file", { path: join(cwd, "novo.txt"), content: "x" });
          yield { type: "done", content: "ok", reasoning: "", messages: [{ role: "assistant", content: "ok" }] };
        },
      });
      await session.send("crie");
      await (session as unknown as { endCapture?: Promise<unknown> }).endCapture;
      const done = sleep(300).then(() => writeFileSync(late, "x"));
      session.context.backgroundTasks.register({ id: "sub_y", type: "subagent", description: "y", status: "running", startedAt: new Date().toISOString(), cancel: () => {}, done });
      session.context.backgroundTasks.kill("sub_y");
      // What it wrote after the turn asks for a confirmation.
      expect((await session.undoLastTurn()).detail).toContain("tarde.txt");
      expect((await session.undoLastTurn()).ok).toBe(true);
      await sleep(300);
      expect([existsSync(late), existsSync(join(cwd, "novo.txt"))]).toEqual([false, false]);
      await session.close();
    });

    test("arquivo com mais de 2 MB aceita duas edições seguidas, e recusa depois de mudar por fora", async () => {
      const cwd = tempDir();
      const path = join(cwd, "grande.txt");
      writeFileSync(path, `A\nB\nC\n${"linha\n".repeat(500_000)}`);
      const context = mainContext(cwd);
      expect((await runBuiltin("edit_file", { path, oldText: "A", newText: "A2" }, context)).isError).toBe(false);
      expect((await runBuiltin("edit_file", { path, oldText: "B", newText: "B2" }, context)).isError).toBe(false);
      appendFileSync(path, "do usuário\n");
      expect((await runBuiltin("edit_file", { path, oldText: "C", newText: "C2" }, context)).result).toContain("modificado externamente");
    });

    for (const what of ["arquivo", "pasta"] as const) {
      test(`mover ${what} não esquece o que foi lido`, async () => {
        const cwd = tempDir();
        mkdirSync(join(cwd, "p"));
        const [from, to] = [join(cwd, "p", "a.txt"), what === "arquivo" ? join(cwd, "b.txt") : join(cwd, "q", "a.txt")];
        writeFileSync(from, "um\n");
        const context = mainContext(cwd);
        await runBuiltin("read_file", { path: from }, context);
        const move = what === "arquivo" ? { source: from, destination: to } : { source: join(cwd, "p"), destination: join(cwd, "q") };
        expect((await runBuiltin("move_path", move, context)).isError).toBe(false);
        writeFileSync(to, "do usuário\n");
        expect((await runBuiltin("write_file", { path: to, content: "x" }, context)).result).toContain("modificado externamente");
        expect(readFileSync(to, "utf8")).toBe("do usuário\n");
        // Untouched since the read, it needs no other one after the move.
        await runBuiltin("read_file", { path: to }, context);
        await runBuiltin("move_path", { source: move.destination, destination: move.source }, context);
        expect((await runBuiltin("edit_file", { path: from, oldText: "do usuário", newText: "x" }, context)).isError).toBe(false);
      });
    }

    test("arquivo que não é UTF-8 não é editado, e o BOM de um UTF-8 fica", async () => {
      const cwd = tempDir();
      const path = join(cwd, "latin1.c");
      const bytes = Buffer.from("// configuração\nx = 1;\n", "latin1");
      writeFileSync(path, bytes);
      const change = { oldText: "x = 1;", newText: "x = 2;" };
      for (const [tool, args] of [["edit_file", change], ["apply_patch", { changes: [change] }]] as const) {
        const res = await runBuiltin(tool, { path, ...args }, mainContext(cwd));
        expect({ tool, isError: res.isError, utf8: res.result.includes("UTF-8"), same: readFileSync(path).equals(bytes) }).toEqual({ tool, isError: true, utf8: true, same: true });
        const bom = join(cwd, `${tool}.txt`);
        writeFileSync(bom, "\uFEFFação\nx = 1;\n");
        expect((await runBuiltin(tool, { path: bom, ...args }, mainContext(cwd))).isError).toBe(false);
        expect(readFileSync(bom)).toEqual(Buffer.from("\uFEFFação\nx = 2;\n"));
      }
    });

    test("edição sem newText é erro, e não remoção", async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      writeFileSync(path, "foo();\nbar();\n");
      const wrong = { oldText: "foo();", new_text: "baz();" };
      expect((await runBuiltin("edit_file", { path, ...wrong }, mainContext(cwd))).isError).toBe(true);
      expect((await runBuiltin("apply_patch", { path, changes: [{ oldText: "bar();", newText: "" }, wrong] }, mainContext(cwd))).isError).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("foo();\nbar();\n");
      expect((await runBuiltin("edit_file", { path, oldText: "foo();\n", newText: "" }, mainContext(cwd))).isError).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("bar();\n");
    });

    test("apply_patch usa o fim de linha do trecho trocado", async () => {
      const cwd = tempDir();
      const path = join(cwd, "a.txt");
      const patched = async (text: string, oldText: string, newText: string) => {
        writeFileSync(path, text);
        expect((await runBuiltin("apply_patch", { path, changes: [{ oldText, newText }] }, mainContext(cwd))).isError).toBe(false);
        return readFileSync(path, "utf8");
      };
      expect(await patched("um\r\ndois\ntres\nquatro\n", "dois\ntres", "2\n3")).toBe("um\r\n2\n3\nquatro\n");
      expect(await patched("um\ndois\n", "dois", "2\r\n3")).toBe("um\n2\n3\n");
      expect(await patched("um\r\ndois\r\n", "um\ndois", "1\n2")).toBe("1\r\n2\r\n");
    });

    test("/agent não religa o servidor desligado com /mcp off", async () => {
      const cwd = tempDir();
      const [a, b] = [fakeMcp(), fakeMcp()];
      mkdirSync(join(cwd, ".siliconflower", "agents"), { recursive: true });
      writeFileSync(join(cwd, ".siliconflower", "agents", "revisor.md"), "---\nname: revisor\ndescription: x\nmcp: a\n---\nRevise.");
      const session = new AgentSession(configFor("http://127.0.0.1:1/v1", { mcpServers: { a: a.config, b: b.config } }), {}, { cwd });
      try {
        await session.start();
        await until(() => session.mcpStatus() !== null);
        await session.mcpSetEnabled("b", false);
        await session.setAgent("revisor");
        await session.setAgent("off");
        expect(session.mcpStatus()!.map((s) => [s.server, Boolean(s.disabled)])).toEqual([["a", false], ["b", true]]);
        expect(b.spawned()).toHaveLength(1);
        await session.mcpSetEnabled("b", true);
        expect(b.alive()).toHaveLength(1);
      } finally {
        await session.close();
        a.cleanup();
        b.cleanup();
      }
    });

    // Windows has no signal to send, and its jobs end with the program.
    describe.skipIf(isWin)("sair do run não deixa processo que ignora SIGTERM", () => {
      const cases: [string, NodeJS.Signals, (pid: string) => FakeScript[], Partial<AppConfig>?][] = [
        ["comando em primeiro plano, com Ctrl+C", "SIGINT", (pid) => [call("execute_command", { command: `sh -c "${STUBBORN(pid).replaceAll("$", "\\$")}" >/dev/null 2>&1; echo fim` })]],
        ["tarefa em background, com SIGTERM", "SIGTERM", (pid) => [call("execute_command", { command: STUBBORN(pid), runInBackground: true }), call("execute_command", { command: "sleep 30" })]],
        ["tarefa em background, com Ctrl+C no onTurnEnd", "SIGINT", (pid) => [call("execute_command", { command: STUBBORN(pid), runInBackground: true }), { kind: "text", text: "pronto" }], { hooks: { onTurnEnd: "touch marca; sleep 5" } }],
      ];
      for (const [name, signal, scripts, extra] of cases) {
        test(name, async () => {
          const [cwd, dataDir] = [tempDir(), tempDir()];
          const pidFile = join(cwd, "pid");
          const fake = await startFakeProvider(scripts(pidFile));
          writeFileSync(join(dataDir, "config.json"), JSON.stringify(configFor(fake.baseURL, extra)));
          const child = start([process.execPath, ...TS, join(import.meta.dirname, "..", "src", "index.tsx"), "run", "--json", "rode"], {
            cwd, env: { ...process.env, SILICONFLOWER_DATA_DIR: dataDir },
          });
          try {
            await until(() => existsSync(extra ? join(cwd, "marca") : pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
            if (!extra) await sleep(300);
            child.kill(signal);
            await child.exited;
            await sleep(200);
            expect(alive(pidFile)).toBe(false);
          } finally {
            child.kill("SIGKILL");
            await fake.close();
          }
        }, 20_000);
      }
    });

    test("/undo recusa enquanto um subagente trabalha em background", async () => {
      const cwd = repo();
      const fake = await startFakeProvider([write(join(cwd, "novo.txt"), "x"), { kind: "text", text: "criei" }]);
      const session = new AgentSession(configFor(fake.baseURL), {}, { cwd });
      try {
        await session.send("crie");
        session.context.backgroundTasks.register({ id: "sub_x", type: "subagent", description: "y", status: "running", startedAt: new Date().toISOString() });
        const refused = await session.undoLastTurn();
        expect({ ok: refused.ok, cites: refused.detail.includes("sub_x"), kept: existsSync(join(cwd, "novo.txt")) }).toEqual({ ok: false, cites: true, kept: true });
        session.context.backgroundTasks.settle("sub_x", "completed", "ok");
        expect((await session.undoLastTurn()).ok).toBe(true);
        expect(existsSync(join(cwd, "novo.txt"))).toBe(false);
      } finally {
        await session.close();
        await fake.close();
      }
    });
  });
});

describe("bugs achados depois da troca para o Node", () => {
  const ROOT = join(import.meta.dirname, "..");
  const BIN = join(ROOT, "bin", "siliconflower.js");
  const folder = () => { mkdirSync(tmp, { recursive: true }); return mkdtempSync(join(tmp, "node-")); };
  /** Runs a script that imports from `src/`, with another environment. */
  const script = (code: string, env: NodeJS.ProcessEnv = {}, cwd = folder()) => {
    const file = join(folder(), "teste.mts");
    writeFileSync(file, code);
    const res = runSync([process.execPath, ...TS, file], { cwd, env: { ...process.env, ...env } });
    return `${res.stdout}${res.stderr}`.trim();
  };
  const NO_PROXY_ENV = { HTTP_PROXY: undefined, HTTPS_PROXY: undefined, NO_PROXY: undefined, http_proxy: undefined, https_proxy: undefined, no_proxy: undefined };
  const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !(name.toUpperCase() in NO_PROXY_ENV)));
  const NETWORK = `import { applyNetworkSettings, pinnedDispatcher } from ${JSON.stringify(importPath(ROOT, "src", "network.ts"))};`;
  // Not runSync: the servers of the test live in this process.
  const request = async (code: string, env: NodeJS.ProcessEnv) => {
    const file = join(folder(), "teste.mts");
    writeFileSync(file, `${NETWORK}\n${code}`);
    const child = start([process.execPath, ...TS, file], { env: { ...cleanEnv(), ...env } });
    return (await child.text()).trim();
  };

  test("proxy sem http:// funciona, e um inválido só derruba os pedidos", async () => {
    const proxy = await serve({ fetch: () => new Response("pelo proxy") });
    try {
      const get = `applyNetworkSettings(); console.log(await fetch("http://site.invalid/").then((r) => r.text(), (e) => e.cause?.code));`;
      expect(await Promise.all([
        request(get, { HTTP_PROXY: `127.0.0.1:${proxy.port}` }),
        request(get, { HTTP_PROXY: `localhost:${proxy.port}` }),
        request(get, { HTTP_PROXY: "ftp://x" }),
      ])).toEqual(["pelo proxy", expect.stringMatching(/^pelo proxy$/), "ERR_INVALID_PROXY"]);
    } finally {
      await proxy.stop(true);
    }
  });

  test("a conexão fixada segue o NO_PROXY pelo nome do site", async () => {
    const proxy = await serve({ fetch: () => new Response("proxy") });
    const site = await serve({ fetch: () => new Response("direto") });
    try {
      const get = `for (const host of ["site.invalid", "a.site.invalid", "outrosite.invalid"]) console.log(await (await fetch(\`http://\${host}:${site.port}/\`, { dispatcher: pinnedDispatcher("127.0.0.1") } as any)).text());`;
      const run = async (list: string) => (await request(get, { HTTP_PROXY: `http://127.0.0.1:${proxy.port}`, NO_PROXY: list })).split(/\r?\n/);
      expect(await Promise.all([run("site.invalid"), run(`x.invalid, .site.invalid:${site.port}`), run("site.invalid:1"), run("*")])).toEqual([
        ["direto", "direto", "proxy"],
        ["direto", "direto", "proxy"],
        ["proxy", "proxy", "proxy"],
        ["direto", "direto", "direto"],
      ]);
    } finally {
      await Promise.all([proxy.stop(true), site.stop(true)]);
    }
  });

  test("certificado recusado é explicado e não repete o pedido", async () => {
    const refused = () => Object.assign(new Error("Connection error."), { cause: Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } }) });
    expect(enrichError(refused(), { model: "m" } as AppConfig)).toContain("NODE_EXTRA_CA_CERTS");
    expect(setupFailureReason(refused())).toBeDefined();
    expect(setupFailureReason(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } }))).toBeUndefined();
  });

  test("o tsconfig.json da pasta aberta não troca os módulos do siliconflower", () => {
    const cwd = folder();
    writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { commander: ["./evil.ts"] } } }));
    writeFileSync(join(cwd, "evil.ts"), `console.log("RODOU"); process.exit(0); export class Command {} export class CommanderError {} export class Option {}`);
    const res = runSync([process.execPath, BIN, "--version"], { cwd });
    expect(res.stdout.toString().trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("config e ensure sem terminal dão erro em vez de sair como se tivessem salvo", () => {
    for (const command of ["config", "ensure"]) {
      const res = runSync([process.execPath, BIN, command], { env: { ...process.env, SILICONFLOWER_DATA_DIR: folder() } });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("precisa de um terminal");
    }
  });

  test("letra que chega em dois pedaços sai inteira na saída ao vivo e na tarefa em background", async () => {
    const file = join(folder(), "partido.cjs");
    writeFileSync(file, `const b = Buffer.from("ação"); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 400); setTimeout(() => {}, 8000);`);
    const command = `${isWin ? "& " : ""}"${process.execPath}" "${file}"`;
    let live = "";
    const stop = new AbortController();
    const running = runShell(command, { signal: stop.signal, onOutput: (_stream, text) => { live += text; if (live.length >= 4) stop.abort(); } });
    const id = startBackgroundCommand(command, tmp);
    try {
      await running;
      expect(live).toBe("ação");
      for (let i = 0; i < 100 && (getBackgroundTask(id)?.result ?? "").length < 4; i++) await sleep(50);
      expect(getBackgroundTask(id)?.result).toBe("ação");
    } finally {
      await killAllBackgroundTasks();
    }
  });

  test("sem o rg, a lista de arquivos traz os nomes com acento", () => {
    const cwd = folder();
    spawnSync("git", ["init", "-q"], { cwd });
    writeFileSync(join(cwd, "ação.txt"), "x");
    // Only Git in the PATH: with `rg` this path is not used.
    const git = spawnSync(isWin ? "where.exe" : "which", ["git"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0]!;
    const only = folder();
    if (isWin) writeFileSync(join(only, "git.cmd"), `@"${git}" %*\r\n`);
    else symlinkSync(git, join(only, "git"));
    const code = `import { listWorkspaceFiles } from ${JSON.stringify(importPath(ROOT, "src", "services", "file-list.ts"))};\nprocess.env.PATH = ${JSON.stringify(only)};\nconsole.log(JSON.stringify(await listWorkspaceFiles(${JSON.stringify(cwd)})));`;
    expect(script(code)).toBe('["ação.txt"]');
  });

  test.skipIf(!isWin)("git.cmd no PATH serve para snapshots e worktrees, e um Git que não abre não lança", () => {
    const cwd = folder();
    const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(cwd, "a.txt"), "x");
    git("add", ".");
    git("commit", "-qm", "um");
    const only = folder();
    const real = spawnSync("where.exe", ["git"], { encoding: "utf8" }).stdout.split(/\r?\n/)[0]!;
    writeFileSync(join(only, "git.cmd"), `@"${real}" %*\r\n`);
    const code = [
      `import { SnapshotManager } from ${JSON.stringify(importPath(ROOT, "src", "services", "snapshot.ts"))};`,
      `import { listWorktrees } from ${JSON.stringify(importPath(ROOT, "src", "services", "worktree.ts"))};`,
      `const cwd = ${JSON.stringify(cwd)};`,
      `process.env.PATH = ${JSON.stringify(only)};`,
      "const snapshots = new SnapshotManager(cwd);",
      "console.log(JSON.stringify([Boolean(await snapshots.capture()), Boolean(await snapshots.headTree()), (await listWorktrees(cwd)).length, (await new SnapshotManager(cwd + '\\0').repoRoot()) ?? null]));",
    ].join("\n");
    expect(script(code)).toBe("[true,true,1,null]");
  });

  test("servidor MCP com comando inexistente diz que o programa não foi encontrado", async () => {
    const mcp = new McpManager(folder());
    try {
      await mcp.connectAll({ nada: { command: "programa-que-nao-existe", args: [] }, caminho: { command: join(tmp, "nao", "existe"), args: [] } });
      const errors = mcp.status().map((server) => server.error);
      expect(errors).toHaveLength(2);
      for (const error of errors) expect(error).toContain("programa não encontrado");
    } finally {
      await mcp.close();
    }
  });

  test("run termina o turno quando quem lê o stdout sai antes", async () => {
    const fake = await startFakeProvider([{ kind: "text", text: "pronto", chunks: 6, chunkDelayMs: 100 }]);
    const dataDir = folder();
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({ baseURL: fake.baseURL, apiKey: "k", model: "teste", reasoning: "none", mcpServers: {} }));
    try {
      const child = spawn(process.execPath, [BIN, "run", "--json", "oi"], { cwd: folder(), env: { ...process.env, SILICONFLOWER_DATA_DIR: dataDir }, stdio: ["ignore", "pipe", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdout.destroy();
      const code = await new Promise((done) => child.once("close", done));
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    } finally {
      await fake.close();
    }
  });
});
