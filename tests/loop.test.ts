import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { submit } from "../src/core/loop.js";
import type { Message, Provider } from "../src/core/types.js";
import { call, deps, project, say, scripted, useTools } from "./helpers.js";

const sys = (): Message[] => [{ role: "system", content: "s" }];
const fresh = (): Message[] => sys();

describe("loop", () => {
  it("runs a tool and returns the final answer", async () => {
    const p = project();
    writeFileSync(join(p.dir, "a.txt"), "Hello archive");
    const provider = scripted([
      useTools(call("read", { path: "a.txt" }, "c1")),
      say("The file says: Hello archive"),
    ]);
    const d = deps(p, provider);
    const msgs = fresh();
    const r = await submit(d, msgs, "what is in a.txt?");
    expect(r.stopReason).toBe("done");
    expect(r.text).toBe("The file says: Hello archive");
    expect(r.turns).toBe(2);
    expect(r.toolFailures).toBe(0);
    const toolMsg = msgs.find((m) => m.role === "tool");
    expect(toolMsg && toolMsg.content).toBe("Hello archive");
    expect(d.session.events.map((e) => e.type)).toEqual([
      "session_start",
      "user",
      "model_output",
      "tool_call",
      "approval",
      "tool_result",
      "model_output",
      "run_end",
    ]);
  });

  it("feeds a validation error back once and lets the model retry", async () => {
    const p = project();
    writeFileSync(join(p.dir, "a.txt"), "ok");
    const provider = scripted([
      useTools(call("read", { file: "a.txt" }, "bad")),
      useTools(call("read", { path: "a.txt" }, "good")),
      say("done"),
    ]);
    const d = deps(p, provider);
    const msgs = fresh();
    const r = await submit(d, msgs, "go");
    expect(r.stopReason).toBe("done");
    expect(r.toolFailures).toBe(1);
    const first = msgs.find((m) => m.role === "tool" && m.tool_call_id === "bad");
    expect(first && first.content).toContain("Invalid arguments");
    expect(first && first.content).toContain("Expected schema");
    expect(d.session.events.filter((e) => e.type === "tool_error")).toHaveLength(1);
  });

  it("stops after a SECOND invalid call to the same tool, and still answers every call", async () => {
    const p = project();
    const provider = scripted([
      useTools(call("read", {}, "b1")),
      useTools(call("read", { nope: 1 }, "b2"), call("bash", { cmd: "echo hi" }, "b3")),
      say("never reached"),
    ]);
    const d = deps(p, provider, { approver: async () => "allow" });
    const msgs = fresh();
    const r = await submit(d, msgs, "go");
    expect(r.stopReason).toBe("invalid_tool_args");
    expect(provider.requests).toBe(2);
    const ids = msgs
      .filter((m) => m.role === "tool")
      .map((m) => (m.role === "tool" ? m.tool_call_id : ""));
    expect(ids).toEqual(["b1", "b2", "b3"]); // no dangling tool calls
  });

  it("counts invalid JSON and unknown tools as failures", async () => {
    const p = project();
    const provider = scripted([
      useTools(call("read", "{broken", "j"), call("teleport", {}, "u")),
      say("ok"),
    ]);
    const r = await submit(deps(p, provider), fresh(), "go");
    expect(r.toolFailures).toBe(2);
    expect(r.stopReason).toBe("done");
  });

  it("never repairs arguments: a string number is rejected, not coerced", async () => {
    const p = project();
    const provider = scripted([
      useTools(call("bash", { cmd: "echo x", timeout: "5" }, "t")),
      say("ok"),
    ]);
    const d = deps(p, provider, { approver: async () => "allow" });
    await submit(d, fresh(), "go");
    expect(d.session.events.some((e) => e.type === "tool_error" && e.kind === "schema")).toBe(true);
    expect(
      d.session.events.some(
        (e) => e.type === "tool_result" && String(e.content).includes("exit code"),
      ),
    ).toBe(false);
  });

  it("without an approver, 'ask' is denied and the model is told why", async () => {
    const p = project();
    const provider = scripted([
      useTools(call("write", { path: "x.txt", content: "hi" }, "w")),
      say("could not write"),
    ]);
    const d = deps(p, provider);
    const msgs = fresh();
    await submit(d, msgs, "go");
    expect(existsSync(join(p.dir, "x.txt"))).toBe(false);
    const res = msgs.find((m) => m.role === "tool");
    expect(res && res.content).toContain("needs human approval");
    expect(d.session.events.find((e) => e.type === "approval")?.by).toBe("headless");
  });

  it("an approver can allow, deny, or allow-always", async () => {
    const p = project();
    const script = [
      useTools(call("write", { path: "a.txt", content: "A" }, "w1")),
      useTools(call("write", { path: "b.txt", content: "B" }, "w2")),
      useTools(call("write", { path: "c.txt", content: "C" }, "w3")),
      say("end"),
    ];
    const answers = ["allow", "deny"] as const;
    let asked = 0;
    const d = deps(p, scripted(script), { approver: async () => answers[asked++] ?? "always" });
    await submit(d, fresh(), "go");
    expect(existsSync(join(p.dir, "a.txt"))).toBe(true);
    expect(existsSync(join(p.dir, "b.txt"))).toBe(false);
    expect(existsSync(join(p.dir, "c.txt"))).toBe(true);
    // a third write after "always" would not ask again
    expect(asked).toBe(3);
  });

  it("path-policy denials are not askable and are explained to the model", async () => {
    const p = project();
    const provider = scripted([useTools(call("read", { path: "/etc/hostname" }, "r")), say("ok")]);
    let asked = false;
    const d = deps(p, provider, { approver: async () => ((asked = true), "allow") });
    const msgs = fresh();
    await submit(d, msgs, "go");
    expect(asked).toBe(false);
    expect(msgs.find((m) => m.role === "tool")?.content).toContain(
      "outside the allowed read paths",
    );
  });

  it("a tool that throws becomes an error result, not a crash", async () => {
    const p = project();
    const provider = scripted([
      useTools(call("read", { path: "missing.txt" }, "m")),
      say("handled"),
    ]);
    const r = await submit(deps(p, provider), fresh(), "go");
    expect(r.stopReason).toBe("done");
    expect(r.toolFailures).toBe(1);
  });

  it("truncates long tool output with a note", async () => {
    const p = project({ limits: { max_tool_output_chars: 50 } });
    writeFileSync(join(p.dir, "long.txt"), "x".repeat(500));
    const d = deps(p, scripted([useTools(call("read", { path: "long.txt" }, "l")), say("ok")]));
    const msgs = fresh();
    await submit(d, msgs, "go");
    const res = msgs.find((m) => m.role === "tool");
    expect(res && res.content).toContain("truncated 450 characters");
  });

  it("stops at max_turns", async () => {
    const p = project({ limits: { max_turns: 3 } });
    writeFileSync(join(p.dir, "a.txt"), "x");
    const provider = scripted((n) => useTools(call("read", { path: "a.txt" }, `c${n}`)));
    const r = await submit(deps(p, provider), fresh(), "loop forever");
    expect(r.stopReason).toBe("max_turns");
    expect(r.turns).toBe(3);
  });

  it("stops at the token limit", async () => {
    const p = project({ limits: { max_total_tokens: 40 } });
    writeFileSync(join(p.dir, "a.txt"), "x");
    const provider = scripted((n) => useTools(call("read", { path: "a.txt" }, `c${n}`)));
    const r = await submit(deps(p, provider), fresh(), "go");
    expect(r.stopReason).toBe("max_tokens");
    expect(r.usage.inputTokens + r.usage.outputTokens).toBe(45); // 3 turns x 15, checked before each call
  });

  it("enforces a cost limit, and refuses to run it unpriced", async () => {
    const model = "m";
    const priced = project({
      model: {
        default: model,
        overrides: { [model]: { price_in_per_mtok: 1000000, price_out_per_mtok: 1000000 } },
      },
      limits: { max_cost_usd: 20 },
    });
    writeFileSync(join(priced.dir, "a.txt"), "x");
    const r = await submit(
      deps(
        priced,
        scripted((n) => useTools(call("read", { path: "a.txt" }, `c${n}`))),
      ),
      fresh(),
      "go",
    );
    expect(r.stopReason).toBe("max_cost");
    expect(r.costUsd).toBe(30);
    const unpriced = project({ limits: { max_cost_usd: 1 } });
    await expect(submit(deps(unpriced, scripted([say("x")])), fresh(), "go")).rejects.toThrow(
      "no prices",
    );
  });

  it("stops on wall time", async () => {
    const p = project({ limits: { max_wall_seconds: 0.05 } });
    const slow: Provider = {
      name: "slow",
      chat: (req) =>
        new Promise((_, rej) => {
          const keepAlive = setTimeout(() => undefined, 10_000); // a real fetch holds a socket open
          req.signal?.addEventListener(
            "abort",
            () => (clearTimeout(keepAlive), rej(new Error("aborted"))),
          );
        }),
    };
    expect((await submit(deps(p, slow), fresh(), "go")).stopReason).toBe("max_wall_time");
  });

  it("reports provider errors and a user abort distinctly", async () => {
    const p = project();
    const broken: Provider = { name: "b", chat: () => Promise.reject(new Error("HTTP 401: nope")) };
    const r = await submit(deps(p, broken), fresh(), "go");
    expect(r.stopReason).toBe("provider_error");
    expect(r.error).toContain("401");
    const ac = new AbortController();
    ac.abort();
    expect(
      (await submit(deps(p, scripted([say("x")]), { signal: ac.signal }), fresh(), "go"))
        .stopReason,
    ).toBe("aborted");
  });

  it("logs a limit event and a run_end event whenever it stops early", async () => {
    const p = project({ limits: { max_turns: 1 } });
    writeFileSync(join(p.dir, "a.txt"), "x");
    const d = deps(
      p,
      scripted((n) => useTools(call("read", { path: "a.txt" }, `c${n}`))),
    );
    await submit(d, fresh(), "go");
    const types = d.session.events.map((e) => e.type);
    expect(types.slice(-2)).toEqual(["limit", "run_end"]);
    expect(readFileSync(join(p.dir, "a.txt"), "utf8")).toBe("x");
  });
});
