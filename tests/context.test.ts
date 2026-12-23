import { describe, expect, test } from "bun:test";
import { estimateTokens, estimateMessagesTokens, compressHistory, processToolOutput, formatTokenCount, shrinkToolArguments } from "../src/context.js";
import type { ChatMessage } from "../src/types.js";

describe("context & token management", () => {
  for (const place of ["no meio", "no fim"] as const) {
    test(`compactação com ajuste ${place} do turno mantém o pedido, o ajuste e o último resultado`, () => {
      const steer: ChatMessage = { role: "user", content: "AJUSTE", steering: true };
      const history: ChatMessage[] = [{ role: "user", content: "PEDIDO original" }];
      for (let i = 0; i < 6; i++) {
        if (place === "no meio" && i === 5) history.push(steer);
        history.push(
          { role: "assistant", content: "", reasoning: "palavra ".repeat(3000), toolCalls: [{ id: `c${i}`, type: "function", function: { name: "read_file", arguments: "{}" } }] },
          { role: "tool", toolCallId: `c${i}`, content: `RESULTADO ${i}` }
        );
      }
      if (place === "no fim") history.push(steer);
      const out = compressHistory(history, 20_000, { keepReasoning: true });
      expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(20_000);
      const contents = out.map((m) => m.content);
      for (const text of ["PEDIDO original", "AJUSTE", "RESULTADO 5"]) expect(contents).toContain(text);
      const calls = out.flatMap((m) => m.toolCalls?.map((c) => c.id) ?? []);
      expect(out.filter((m) => m.role === "tool").map((m) => m.toolCallId!)).toEqual(calls);
    });
  }

  test("formatTokenCount formats numbers accurately", () => {
    expect(formatTokenCount(850)).toBe("850");
    expect(formatTokenCount(1200)).toBe("1.2K");
    expect(formatTokenCount(35400)).toBe("35.4K");
    expect(formatTokenCount(1500000)).toBe("1.50M");
  });
  test("estimateTokens calculates approximate token count", () => {
    const text = "Hello world from Siliconflower CLI agent";
    const tokens = estimateTokens(text);
    expect(tokens).toBeGreaterThan(0);
    expect(tokens).toBeLessThan(text.length);
  });

  test("estimateTokens never undercounts text that is not plain ASCII", () => {
    // One ratio over `length` made a CJK or emoji file look 3.5x smaller than it is, and the
    // request went over the provider's window with an estimate that said it fit.
    const cjk = "漢字".repeat(500);
    expect(estimateTokens(cjk)).toBeGreaterThanOrEqual(cjk.length);
    const emoji = "🎉".repeat(200);
    expect(estimateTokens(emoji)).toBeGreaterThanOrEqual(200);
    // Accented Portuguese costs more than ASCII, and still less than one token per character.
    const accents = "ação coração não é";
    expect(estimateTokens(accents)).toBeLessThanOrEqual(accents.length);
    expect(estimateTokens(accents)).toBeGreaterThan(estimateTokens("acao coracao nao e"));
  });

  test("compressHistory preserves message order and enforces the token budget", () => {
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 25; i++) {
      messages.push({
        role: i % 2 === 0 ? "user" : "tool",
        content: `Message ${i}: ` + "x".repeat(1000),
      });
    }

    const compressed = compressHistory(messages, 5000);
    expect(compressed.length).toBe(messages.length);
    expect(estimateMessagesTokens(compressed)).toBeLessThanOrEqual(5000);
    expect(compressed[0].role).toBe(messages[0].role);
    expect(compressed[24].role).toBe(messages[24].role);
  });

  test("processToolOutput truncates huge outputs and preserves structure", async () => {
    const hugeOutput = "line\n".repeat(10000);
    const processed = await processToolOutput(hugeOutput, 100);
    expect(processed).toContain("SAÍDA GRANDE TRUNCADA");
  });

  test("processToolOutput bounds a huge single-line output", async () => {
    const hugeOutput = "x".repeat(100_000);
    const processed = await processToolOutput(hugeOutput, 1000);
    expect(processed).toContain("SAÍDA GRANDE TRUNCADA");
    expect(processed.length).toBeLessThan(1500);
  });

  test("processToolOutput leaves an output it already truncated as it is", async () => {
    const once = await processToolOutput("x".repeat(100_000));
    expect(await processToolOutput(once)).toBe(once);
  });
});

describe("compressHistory over the budget", () => {
  const call = (id: string, args: string): ChatMessage => ({
    role: "assistant",
    content: "",
    toolCalls: [{ id, type: "function", function: { name: "write_file", arguments: args } }],
  });

  // Cutting the text left broken JSON, which providers refuse in every later request.
  test("tool-call arguments stay a JSON object and keep their short values", () => {
    const args = JSON.stringify({ path: "/proj/src/app.ts", content: "x".repeat(400) });
    const out = compressHistory(
      [{ role: "user", content: "faça" }, call("c1", args), { role: "tool", toolCallId: "c1", content: "ok" }, { role: "user", content: "y".repeat(400_000) }],
      90_000
    );
    const sent = out.find((m) => m.toolCalls)!.toolCalls![0]!.function.arguments;
    const parsed = JSON.parse(sent);
    expect(parsed.path).toBe("/proj/src/app.ts");
    expect(parsed.content.length).toBeLessThan(200);
    expect(shrinkToolArguments("{quebrado".padEnd(200, "x"))).toBe("{}");
  });

  test("tool results are shrunk before the request the model is working on", () => {
    const request = `Refatore o módulo de pagamentos e mantenha a API pública. ${"Detalhe importante. ".repeat(20)}`;
    const out = compressHistory(
      [
        { role: "user", content: "pedido antigo ".repeat(50) },
        { role: "assistant", content: "feito" },
        { role: "user", content: request },
        call("c1", "{}"),
        { role: "tool", toolCallId: "c1", content: "A".repeat(200_000) },
        call("c2", "{}"),
        { role: "tool", toolCallId: "c2", content: "B".repeat(200_000) },
      ],
      70_000
    );
    expect(out.find((m) => m.content.startsWith("Refatore"))!.content).toBe(request);
    expect(estimateMessagesTokens(out)).toBeLessThanOrEqual(70_000);
    // The newest result is the last to go: the older one is shrunk first.
    expect(out.at(-1)!.content.length).toBeGreaterThan(out.at(-3)!.content.length);
  });

  test("keeps the complete reasoning of every assistant message when asked", () => {
    const messages: ChatMessage[] = [
      { role: "user", content: "oi" },
      { ...call("c1", "{}"), reasoning: "r".repeat(5_000) },
      { role: "tool", toolCallId: "c1", content: "z".repeat(400_000) },
      { role: "assistant", content: "fim", reasoning: "pensamento final" },
    ];
    const kept = compressHistory(messages, 50_000, { keepReasoning: true });
    expect(kept[1]!.reasoning).toBe("r".repeat(5_000));
    expect(kept[3]!.reasoning).toBe("pensamento final");
    expect(compressHistory(messages, 50_000)[1]!.reasoning).toBeUndefined();
  });

  test("the open plan survives the cut history, so the turn does not restart the work", () => {
    // Many small messages that cannot be shrunk any further: the only way under the budget is
    // to drop the oldest turns, which is exactly when the note appears.
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 40; i++) {
      messages.push({ role: i % 2 === 0 ? "user" : "assistant", content: `passo ${i} `.padEnd(200, "x") });
    }
    const opts = {
      plan: [
        { id: "1", content: "Ler o session.ts", status: "completed" as const, priority: "high" as const },
        { id: "2", content: "Trocar o despacho de ferramentas", status: "in_progress" as const, priority: "high" as const },
        { id: "3", content: "Rodar typecheck e testes", status: "pending" as const, priority: "medium" as const },
        { id: "4", content: "Cancelada: reescrever tudo", status: "cancelled" as const, priority: "low" as const },
      ],
    };
    const out = compressHistory(messages, 400, opts);
    const note = out[0]!.content;
    expect(note).toContain("compactação");
    // What is done is not repeated: it would only pull the model back to the beginning.
    expect(note).not.toContain("Ler o session.ts");
    expect(note).not.toContain("reescrever tudo");
    expect(note).toContain("Trocar o despacho de ferramentas");
    expect(note).toContain("Rodar typecheck e testes");
    // Without a plan the note is the same as before.
    expect(compressHistory(messages, 400)[0]!.content).not.toContain("Plano em andamento");
  });
});
