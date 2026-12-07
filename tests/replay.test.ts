import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { submit } from "../src/core/loop.js";
import { replay } from "../src/replay.js";
import { ToolRegistry } from "../src/core/tools.js";
import type { Message } from "../src/core/types.js";
import { call, deps, project, say, scripted, useTools } from "./helpers.js";

/** Record a real run: one invalid call, one approved write, one denied bash, then an answer. */
async function record(p: ReturnType<typeof project>) {
  const provider = scripted([
    useTools(call("write", { path: "out.txt" }, "c1")),
    useTools(
      call("write", { path: "out.txt", content: "finding" }, "c2"),
      call("bash", { cmd: "echo hi" }, "c3"),
    ),
    say("wrote it"),
  ]);
  const answers = ["allow", "deny"] as const;
  let i = 0;
  const d = deps(p, provider, { approver: async () => answers[i++] ?? "deny" });
  d.session.append("system", { content: "s" });
  const msgs: Message[] = [{ role: "system", content: "s" }];
  await submit(d, msgs, "write a note");
  return d.session.events;
}

describe("replay", () => {
  it("reproduces the same tool calls from a recorded run, without touching the disk", async () => {
    const p = project();
    const events = await record(p);
    expect(existsSync(join(p.dir, "out.txt"))).toBe(true);
    // Fresh project directory: if replay executed tools for real, out.txt would reappear here.
    const fresh = project();
    const r = await replay(events, deps(fresh, scripted([])));
    expect(r.diffs).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.toolCalls).toBe(3);
    expect(existsSync(join(fresh.dir, "out.txt"))).toBe(false);
  });

  it("detects a behaviour change: a policy that now denies what was allowed", async () => {
    const events = await record(project());
    const stricter = project({ permissions: { write: "deny" } });
    const r = await replay(events, deps(stricter, scripted([])));
    expect(r.ok).toBe(false);
    expect(r.diffs.join("\n")).toContain("first difference");
  });

  it("detects a changed validator: a call that used to be valid is now rejected", async () => {
    const events = await record(project());
    const d = deps(project(), scripted([]));
    const strict = new ToolRegistry();
    for (const t of builtinTools) {
      const props = { path: { type: "string" }, content: { type: "string", maxLength: 3 } };
      strict.register(
        t.name === "write" ? { ...t, parameters: { ...t.parameters, properties: props } } : t,
      );
    }
    const r = await replay(events, { ...d, tools: strict });
    expect(r.ok).toBe(false);
    expect(r.diffs.join("\n")).toContain("first difference");
  });

  it("reports a log that is missing model outputs rather than hanging", async () => {
    const events = await record(project());
    const cut = events.filter((e, i) => !(e.type === "model_output" && i > 8));
    const r = await replay(cut, deps(project(), scripted([])));
    expect(r.ok).toBe(false);
  });
});
