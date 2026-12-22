import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hookBlockReason, hooksOverview, resolveHooks } from "../src/core/hooks.js";
import { AgentSession } from "../src/session.js";
import type { AppConfig, StreamEvent } from "../src/types.js";
import { isWin } from "./helpers/processes.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-fase8-hooks-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const BASE: AppConfig = { baseURL: "https://api.exemplo.test/v1", apiKey: "k", model: "modelo-teste", reasoning: "none", mcpServers: {} };

function makeSession(cwd: string, hooks: AppConfig["hooks"], turns: (() => AsyncGenerator<StreamEvent>)[] = []) {
  let calls = 0;
  const events: StreamEvent[] = [];
  const session = new AgentSession({ ...BASE, hooks }, {}, {
    cwd,
    stream: async function* (opts) {
      calls++;
      const turn = turns.shift();
      if (turn) {
        yield* turn();
      } else {
        yield { type: "done", content: "ok", reasoning: "", messages: [{ role: "assistant", content: "ok" }] };
      }
      void opts;
    },
  });
  session.onStreamEvent((ev) => events.push(ev));
  return { session, events, calls: () => calls };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("Fase 8 — hooks de ciclo de vida", () => {
  test("hooksOverview lista eventos novos e marca onPromptSubmit como bloqueante", async () => {
    const cwd = tempDir();
    const hooks = { preTool: "true", onPromptSubmit: "true", onCompact: "true", onTurnEnd: "true" };
    expect(await resolveHooks(hooks, cwd)).toEqual(hooks as never);
    const overview = await hooksOverview(hooks, cwd);
    const byEvent = new Map(overview.entries.map((e) => [e.event, e]));
    expect(byEvent.get("onPromptSubmit")?.blocking).toBe(true);
    expect(byEvent.get("preTool")?.blocking).toBe(true);
    expect(byEvent.get("onCompact")?.blocking).toBe(false);
    expect(byEvent.get("onTurnEnd")?.blocking).toBe(false);
  });

  test("onPromptSubmit recebe SILICONFLOWER_PROMPT e pode bloquear sem gastar turno", async () => {
    const cwd = tempDir();
    const out = join(cwd, "prompt.txt");
    // Allows "deixa" and blocks anything else with a custom reason.
    const command = isWin
      ? `[IO.File]::WriteAllText('${out}', $env:SILICONFLOWER_PROMPT); if ($env:SILICONFLOWER_PROMPT -like 'deixa*') { exit 0 }; "block: bloqueado pelo gancho ($env:SILICONFLOWER_PROMPT)"`
      : `printf '%s' "$SILICONFLOWER_PROMPT" > "${out}"; case "$SILICONFLOWER_PROMPT" in deixa*) exit 0;; *) printf 'block: bloqueado pelo gancho (%s)' "$SILICONFLOWER_PROMPT";; esac`;
    const { session, events, calls } = makeSession(cwd, { onPromptSubmit: command });
    try {
      await session.send("proibido");
      expect(calls()).toBe(0);
      expect(session.getState().messages).toEqual([]);
      expect(session.getState().error).toContain("bloqueado pelo gancho (proibido)");
      expect(session.getState().streaming).toBe(false);
      expect(events.some((e) => e.type === "error" && e.message.includes("BLOQUEADO PELO HOOK onPromptSubmit"))).toBe(true);
      expect(readFileSync(out, "utf8")).toBe("proibido");

      await session.send("deixa passar");
      expect(calls()).toBe(1);
      expect(session.getState().messages.map((m) => m.content)).toEqual(["deixa passar", "ok"]);
      expect(session.getState().error).toBeNull();
    } finally {
      await session.close();
    }
  });

  test("onTurnEnd recebe o status do turno (completed, error, cancelled, limit)", async () => {
    const cwd = tempDir();
    const out = join(cwd, "turnos.log");
    const command = isWin ? `Add-Content '${out}' $env:SILICONFLOWER_TURN_STATUS` : `printf '%s\\n' "$SILICONFLOWER_TURN_STATUS" >> "${out}"`;
    let releaseCancel = () => {};
    const cancelledGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
    const { session } = makeSession(cwd, { onTurnEnd: command }, [
      async function* () {
        yield { type: "done", content: "ok", reasoning: "", messages: [{ role: "assistant", content: "ok" }] };
      },
      async function* () {
        yield { type: "error", message: "falhou" };
        yield { type: "done", content: "", reasoning: "", messages: [] };
      },
      async function* () {
        await cancelledGate;
        yield { type: "done", content: "tarde", reasoning: "", messages: [] };
      },
      async function* () {
        yield { type: "limit", reason: "steps", steps: 3, tokens: 100, elapsedMs: 10 };
        yield { type: "done", content: "resumo", reasoning: "", messages: [{ role: "assistant", content: "resumo" }] };
      },
    ]);
    try {
      await session.send("um");
      await session.send("dois");
      const running = session.send("três");
      await wait(20);
      session.cancel();
      releaseCancel();
      await running;
      await session.send("quatro");
      expect(readFileSync(out, "utf8").trim().split(/\r?\n/)).toEqual(["completed", "error", "cancelled", "limit"]);
    } finally {
      await session.close();
    }
  });

  test("onCompact recebe SILICONFLOWER_COMPACT_MODE e SILICONFLOWER_DROPPED_MESSAGES (semântico e determinístico)", async () => {
    const cwd = tempDir();
    const out = join(cwd, "compact.log");
    const hooks = { onCompact: isWin ? `Add-Content '${out}' "$env:SILICONFLOWER_COMPACT_MODE|$env:SILICONFLOWER_DROPPED_MESSAGES"` : `printf '%s|%s\\n' "$SILICONFLOWER_COMPACT_MODE" "$SILICONFLOWER_DROPPED_MESSAGES" >> "${out}"` };
    const make = (summarize: () => Promise<string | undefined>) =>
      new AgentSession({ ...BASE, contextTokens: 8000, hooks }, {}, {
        cwd,
        stream: async function* () {
          const content = `CONTEUDO ${"x".repeat(20_000)}`;
          yield { type: "done", content, reasoning: "", messages: [{ role: "assistant", content }] };
        },
        summarize: async () => summarize(),
      });

    const semanticSession = make(async () => "## Objetivo\nRESUMO");
    await semanticSession.send("a");
    await semanticSession.send("b");
    const semantic = await semanticSession.compact();
    expect(semantic.method).toBe("semantic");
    await semanticSession.close();

    const fallbackSession = make(async () => undefined);
    await fallbackSession.send("a");
    await fallbackSession.send("b");
    const fallback = await fallbackSession.compact();
    expect(fallback.method).toBe("deterministic");
    await fallbackSession.close();

    const lines = readFileSync(out, "utf8").trim().split(/\r?\n/);
    expect(lines.some((line) => line.startsWith("semantic|") && Number(line.split("|")[1]) > 0)).toBe(true);
    // Deterministic compression trims the content even when no message is removed (dropped = 0).
    expect(lines.some((line) => line.startsWith("deterministic|") && /^\d+$/.test(line.split("|")[1] ?? ""))).toBe(true);
  });

  test("falha de hook não quebra o turno (onCompact e onTurnEnd)", async () => {
    const cwd = tempDir();
    const { session } = makeSession(cwd, { onCompact: "exit 7", onTurnEnd: "echo erro >&2; exit 3" });
    try {
      await session.send("oi");
      expect(session.getState().messages.at(-1)?.content).toBe("ok");
      expect(session.getState().error).toBeNull();
    } finally {
      await session.close();
    }
  });

  test("um código não zero em onPromptSubmit bloqueia (como preTool)", () => {
    expect(hookBlockReason({ executed: true, command: "x", output: "não pode" , error: "falhou" })).toBe("não pode");
    expect(hookBlockReason({ executed: true, command: "x", output: "block: motivo" })).toBe("motivo");
    expect(hookBlockReason({ executed: true, command: "x", output: "tudo bem" })).toBeUndefined();
  });
});
