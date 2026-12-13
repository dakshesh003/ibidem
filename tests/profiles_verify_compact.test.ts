import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatOk, fakeServer } from "./fakeserver.js";
import { builtinTools } from "../src/builtin/tools.js";
import {
  compactMessages,
  extractDomainAnchors,
  parseCompactArgs,
  pruneToolResults,
  splitForCompaction,
} from "../src/compact/index.js";
import { loadConfig } from "../src/core/config.js";
import { submit } from "../src/core/loop.js";
import { Permissions } from "../src/core/permissions.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import type { Message } from "../src/core/types.js";
import { PROFILE_IDS, getProfile } from "../src/profiles/index.js";
import { createSandbox } from "../src/sandbox/index.js";
import { getToolsForProfile } from "../src/tools/index.js";
import { handleAsyncSlashCommand, type InteractiveState } from "../src/ui/commands.js";
import { makeStyle, stripAnsi } from "../src/ui/style.js";
import { createVerificationGate } from "../src/verify/gate.js";
import { call, deps, project, say, scripted, useTools } from "./helpers.js";

describe("profiles", () => {
  it("exposes all 6 profiles with default first and rejects unknown ones", () => {
    expect(PROFILE_IDS).toEqual(["default", "history", "math", "sec", "quant", "patent"]);
    expect(getProfile("math").toolNames).toContain("sympy_eval");
    expect(getProfile("sec").toolNames).toContain("semgrep_scan");
    expect(getProfile("quant").toolNames).toContain("edgar_fetch");
    expect(getProfile("patent").toolNames).toContain("claim_diff");
    expect(getProfile("default").verifierTools).not.toContain("git_inspect");
    expect(() => getProfile("astrology")).toThrow("Unknown profile");
  });
});

describe("verification stop-gate", () => {
  it("nudges when verifiable file is written without passing verifier, then finishes after verification", async () => {
    const p = project({
      permissions: { write: "auto", bash: "auto" },
      sandbox: { backend: "local" },
    });
    const session = Session.create(null);
    session.append("system", { content: "sys" });
    const registry = new ToolRegistry();
    for (const t of getToolsForProfile("math", builtinTools)) registry.register(t);

    const provider = scripted([
      useTools(call("write", { path: "deriv.py", content: "x = 2 + 2\n" }, "w1")),
      say("I wrote deriv.py and the result is 4."),
      useTools(call("sympy_eval", { expression: "2 + 2", mode: "simplify" }, "v1")),
      say("Verified via sympy_eval: 4."),
    ]);

    const d = deps(p, provider, {
      tools: registry,
      session,
      stopGate: createVerificationGate({ profileId: "math", session, maxAttempts: 2 }),
    });
    const msgs: Message[] = [{ role: "system", content: "sys" }];
    const r = await submit(d, msgs, "compute 2+2 in deriv.py");

    expect(r.stopReason).toBe("done");
    expect(r.text).toBe("Verified via sympy_eval: 4.");
    expect(session.events.filter((e) => e.type === "verify_gate")).toHaveLength(1);

    // Synthetic verify_gate nudges must NOT inflate human turn counts on fork.
    const forked = Session.fork(session, null, { atUserTurn: 1 });
    expect(forked.events.filter((e) => e.type === "user")).toHaveLength(1);
  });

  it("tracks patch edits and rejects failing exit codes or TIMED OUT in bash/execute_code", async () => {
    const p = project({
      permissions: { write: "auto", bash: "auto" },
      sandbox: { backend: "local" },
    });
    writeFileSync(join(p.dir, "app.ts"), "export const v = 1;\n", "utf8");
    const session = Session.create(null);
    session.append("system", { content: "sys" });
    const registry = new ToolRegistry();
    for (const t of getToolsForProfile("default", builtinTools)) registry.register(t);

    const provider = scripted([
      useTools(call("patch", { path: "app.ts", edits: [{ old: "v = 1", new: "v = 2" }] }, "p1")),
      useTools(call("bash", { cmd: "node -e 'process.exit(1)'" }, "b1")),
      say("Attempted run after patch."),
      useTools(call("execute_code", { language: "javascript", code: "console.log('ok')" }, "e1")),
      say("All tests passed after patch."),
    ]);

    const d = deps(p, provider, {
      tools: registry,
      session,
      stopGate: createVerificationGate({ profileId: "default", session, maxAttempts: 2 }),
    });
    const r = await submit(d, [{ role: "system", content: "sys" }], "patch app.ts");
    expect(r.stopReason).toBe("done");
    expect(r.text).toBe("All tests passed after patch.");
    expect(session.events.filter((e) => e.type === "verify_gate")).toHaveLength(1);
  });

  it("bounds verification retries to maxAttempts", async () => {
    const p = project({ permissions: { write: "auto" }, sandbox: { backend: "local" } });
    const session = Session.create(null);
    const provider = scripted([
      useTools(call("write", { path: "proof.lean", content: "theorem t : True := trivial" }, "w1")),
      say("unverified 1"),
      say("unverified 2"),
      say("unverified 3"),
    ]);
    const d = deps(p, provider, {
      session,
      stopGate: createVerificationGate({ profileId: "math", session, maxAttempts: 2 }),
    });
    const r = await submit(d, [{ role: "system", content: "sys" }], "write proof");
    expect(r.stopReason).toBe("done");
    expect(r.text).toBe("unverified 3");
    expect(session.events.filter((e) => e.type === "verify_gate")).toHaveLength(2);
  });
});

describe("domain-specific context compaction", () => {
  it("parses /compact flags (--preview, keep N, focus topic)", () => {
    expect(parseCompactArgs("--preview keep 3 Navier Stokes", 2)).toEqual({
      preview: true,
      keepTurns: 3,
      focusTopic: "Navier Stokes",
    });
    expect(parseCompactArgs("", 2)).toEqual({ preview: false, keepTurns: 2 });
  });

  it("never splits an assistant tool_call from its tool result", () => {
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "u1" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", name: "read", arguments: '{"path":"a.txt"}' }],
      },
      { role: "tool", tool_call_id: "c1", name: "read", content: "body" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
    ];
    const { head, middle, tail } = splitForCompaction(msgs, 1);
    expect(head).toHaveLength(1);
    expect(middle.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(tail.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("deduplicates and archives large tool results before pruning", () => {
    const p = project();
    const sessionDir = join(p.dir, ".ibidem", "sessions");
    const big = `${"line-of-proof\n".repeat(120)}`;
    const msgs: Message[] = [
      { role: "tool", tool_call_id: "c1", name: "read", content: big },
      { role: "tool", tool_call_id: "c2", name: "read", content: big },
    ];
    const { messages: pruned, prunedCount } = pruneToolResults(msgs, {
      minPruneChars: 500,
      sessionDir,
      sessionId: "sess-1",
    });
    expect(prunedCount).toBe(2);
    expect(pruned[0]?.content).toContain("deduplicated");
    expect(pruned[1]?.content).toContain("archived at");
    const m = /archived at (\S+)/.exec(pruned[1]?.content ?? "");
    const archivePath = m?.[1] ?? "";
    expect(archivePath).toMatch(/sess-1-\d+-\d+-1\.txt$/);
    expect(existsSync(archivePath)).toBe(true);
    expect(readFileSync(archivePath, "utf8")).toBe(big);

    // Second compaction run must not overwrite prior archive file
    const { messages: prunedAgain } = pruneToolResults(
      [{ role: "tool", tool_call_id: "c3", name: "read", content: `${big}extra` }],
      { minPruneChars: 500, sessionDir, sessionId: "sess-1" },
    );
    const archivePath2 = /archived at (\S+)/.exec(prunedAgain[0]?.content ?? "")?.[1] ?? "";
    expect(archivePath2).not.toBe(archivePath);
    expect(existsSync(archivePath)).toBe(true);
    expect(existsSync(archivePath2)).toBe(true);
  });

  it("mechanically extracts exact domain anchors and persists compact checkpoint", async () => {
    const p = project();
    const sessionDir = join(p.dir, ".ibidem", "sessions");
    const session = Session.create(sessionDir, { cwd: p.dir });
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      {
        role: "user",
        content: "Check arXiv:2401.12345 and theorem euler_identity in src/math.lean",
      },
      {
        role: "assistant",
        content: "Checked src/math.lean and CVE-2025-1111 in \\eqref{eq:main}.",
      },
      { role: "user", content: "Now verify boundary condition" },
      { role: "assistant", content: "Done." },
    ];
    const anchors = extractDomainAnchors(msgs, "math");
    expect(anchors).toContain("arXiv:2401.12345");
    expect(anchors).toContain("theorem euler_identity");
    expect(anchors).toContain("\\eqref{eq:main}");
    expect(anchors).toContain("src/math.lean");

    const { config } = loadConfig({ cwd: p.dir, home: p.home });
    const outcome = await compactMessages({
      messages: msgs,
      config,
      profileId: "math",
      args: { preview: false, keepTurns: 1 },
      session,
      sessionDir,
      skipLlm: true,
    });
    expect(outcome.status).toBe("compacted");
    expect(outcome.messages[0]).toEqual({ role: "system", content: "sys" });
    expect(outcome.messages[1]?.content).toContain("arXiv:2401.12345");

    // Resuming from disk reconstructs the compacted context!
    const reopened = Session.open(sessionDir, session.id);
    expect(reopened.messages()).toEqual(outcome.messages);
  });

  it("supports /compact and /profile via interactive slash commands", async () => {
    const p = project();
    const { config } = loadConfig({
      cwd: p.dir,
      home: p.home,
      overrides: { agent: { profile: "math" } },
    });
    const registry = new ToolRegistry();
    for (const t of getToolsForProfile("math", builtinTools)) registry.register(t);
    const sessionDir = join(p.dir, ".ibidem", "sessions");
    const session = Session.create(sessionDir, { cwd: p.dir });
    writeFileSync(join(p.dir, "note.txt"), "ok");
    const out: string[] = [];
    const state: InteractiveState = {
      deps: {
        provider: scripted([say("ok")]),
        tools: registry,
        permissions: new Permissions(config.permissions, p.dir),
        session,
        config,
        ctx: { cwd: p.dir, config, sandbox: createSandbox(config.sandbox, p.dir) },
        model: config.model.default,
      },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "Inspect arXiv:2501.00001" },
        { role: "assistant", content: "Looked at src/proof.lean" },
        { role: "user", content: "Continue" },
        { role: "assistant", content: "Ready" },
      ],
      st: makeStyle("plain", { isTTY: false } as NodeJS.WriteStream),
      sessionDir,
      systemPrompt: "sys",
      totals: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolFailures: 0 },
      out: (line) => out.push(stripAnsi(line)),
    };

    expect(await handleAsyncSlashCommand("/profile", state)).toBe("handled");
    expect(out.join("\n")).toContain("Formal Math");

    expect(await handleAsyncSlashCommand("/compact --preview keep 1", state)).toBe("handled");
    expect(out.join("\n")).toContain("Compaction Preview");
    expect(state.messages).toHaveLength(5);

    expect(await handleAsyncSlashCommand("/compact keep 1", state)).toBe("handled");
    expect(state.messages.length).toBeLessThan(5);
    expect(state.messages[1]?.content).toContain("arXiv:2501.00001");
  });
});

function runCli(
  args: string[],
  cwd: string,
  home: string,
): Promise<{ code: number | null; out: string; err: string }> {
  const cli = new URL("../src/cli.ts", import.meta.url).pathname;
  const tsxUrl = import.meta.resolve("tsx");
  return new Promise((resolve) => {
    const c = spawn("node", ["--import", tsxUrl, cli, ...args], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, NO_COLOR: "1" },
    });
    let out = "";
    let err = "";
    c.stdout.on("data", (d: Buffer) => (out += d.toString()));
    c.stderr.on("data", (d: Buffer) => (err += d.toString()));
    c.on("close", (code) => resolve({ code, out, err }));
    c.stdin.end();
  });
}

describe("cli --profile", () => {
  it("--profile math loads math prompt, domain tools, and enforces verify gate", async () => {
    const p = project();
    const server = await fakeServer((n) => {
      if (n === 0) {
        return chatOk({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              function: { name: "write", arguments: '{"path":"calc.py","content":"x = 1+1\\n"}' },
            },
          ],
        });
      }
      if (n === 1) {
        return chatOk({ role: "assistant", content: "Wrote calc.py." });
      }
      if (n === 2) {
        return chatOk({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c2",
              function: {
                name: "sympy_eval",
                arguments: '{"expression":"1 + 1","mode":"simplify"}',
              },
            },
          ],
        });
      }
      return chatOk({ role: "assistant", content: "Verified calc.py: 1 + 1 = 2." });
    });

    const r = await runCli(
      [
        "--profile",
        "math",
        "--print",
        "--yolo",
        "--set",
        `model.base_url="${server.url}"`,
        "--set",
        'sandbox.backend="local"',
        "compute 1+1",
      ],
      p.dir,
      p.home,
    );
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("Verified calc.py: 1 + 1 = 2.");
    const sentSys = (server.seen[0]?.body.messages as Array<{ content: string }>)[0]?.content ?? "";
    expect(sentSys).toContain("formal mathematics and theoretical physics");
    expect(server.seen.length).toBe(4);
    await server.close();
  });
});
