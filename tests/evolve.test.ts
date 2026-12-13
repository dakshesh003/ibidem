import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { loadConfig } from "../src/core/config.js";
import { Permissions } from "../src/core/permissions.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import { evolveTask, reflectOnSession } from "../src/evolve/engine.js";
import { ExperienceLibrary, validateHarnessTree } from "../src/evolve/library.js";
import { createSandbox } from "../src/sandbox/index.js";
import { getToolsForProfile } from "../src/tools/index.js";
import { handleAsyncSlashCommand, type InteractiveState } from "../src/ui/commands.js";
import { makeStyle, stripAnsi } from "../src/ui/style.js";
import { call, project, say, scripted, useTools } from "./helpers.js";

describe("evolve/library (Harness^2 surface validation)", () => {
  it("rejects untriggered skills, template braces, and oversized guardrails", () => {
    const errs1 = validateHarnessTree({
      guardrails: "- Always verify equations.",
      skills: {
        sympy_verify: "---\nname: sympy_verify\ndescription: Verify integrals\n---\nBody",
      },
    });
    expect(errs1.some((e) => e.includes("untriggered"))).toBe(true);

    const errs2 = validateHarnessTree({
      guardrails: "Use {{var}} and verify sympy_verify.",
      skills: {
        sympy_verify: "---\nname: sympy_verify\ndescription: Verify integrals\n---\nBody",
      },
    });
    expect(errs2.some((e) => e.includes("template braces"))).toBe(true);

    const errs3 = validateHarnessTree({ guardrails: "x".repeat(300), skills: {} }, 100);
    expect(errs3.some((e) => e.includes("exceeds budget"))).toBe(true);

    const ok = validateHarnessTree({
      guardrails: "- When computing integrals, load `sympy_verify`.",
      skills: {
        sympy_verify:
          "---\nname: sympy_verify\ndescription: Verify integrals via SymPy\n---\nSteps...",
      },
    });
    expect(ok).toEqual([]);
  });

  it("writes EXPERIENCE.md, rebuilds INDEX.md, and renders concise prompt overlay", () => {
    const p = project();
    const lib = new ExperienceLibrary(p.dir, "math");
    lib.addExperience(
      {
        entryId: "exp-1",
        cue: "when computing symbolic integrals",
        lesson: "Run sympy_eval before writing final LaTeX.",
        evidence: "Base rollout skipped sympy_eval and triggered verify_gate.",
        confidence: "high",
        verdict: "helped",
      },
      {
        guardrails: "- When computing symbolic integrals, follow `sympy_check`.",
        skills: {
          sympy_check:
            "---\nname: sympy_check\ndescription: Run SymPy integration check\n---\nUse sympy_eval.",
        },
      },
    );
    expect(existsSync(lib.indexPath)).toBe(true);
    expect(readFileSync(lib.indexPath, "utf8")).toContain("when computing symbolic integrals");
    const overlay = lib.renderPromptOverlay();
    expect(overlay.skillCount).toBe(1);
    expect(overlay.text).toContain("Learned Harness Guardrails");
    expect(overlay.text).toContain("sympy_check");
  });
});

describe("evolve/engine (Experience Reflector & Propose-Probe-Compose)", () => {
  it("returns no_entry for clean trajectories without errors or verify_gate nudges", async () => {
    const p = project();
    const { config } = loadConfig({ cwd: p.dir, home: p.home });
    const session = Session.create(null);
    session.append("user", { content: "hi" });
    session.append("model_output", { message: { role: "assistant", content: "hello" } });

    const res = await reflectOnSession({
      events: session.events,
      cwd: p.dir,
      config,
      profileId: "math",
      skipLlm: true,
    });
    expect(res.status).toBe("no_entry");
  });

  it("distills deterministic experience from verify_gate nudges and updates library", async () => {
    const p = project();
    const { config } = loadConfig({ cwd: p.dir, home: p.home });
    const session = Session.create(null);
    session.append("user", { content: "write proof" });
    session.append("verify_gate", { attempt: 1, nudge: "verify file" });
    session.append("model_output", { message: { role: "assistant", content: "verified" } });

    const res = await reflectOnSession({
      events: session.events,
      cwd: p.dir,
      config,
      profileId: "math",
      skipLlm: true,
    });
    expect(res.status).toBe("recorded");
    expect(res.record?.cue).toContain("math");
    expect(res.entryPath && existsSync(res.entryPath)).toBe(true);
  });

  it("runs Propose-Probe-Compose and adopts an improved candidate harness", async () => {
    const p = project({
      permissions: { write: "auto", bash: "auto" },
      sandbox: { backend: "local" },
    });
    const { config } = loadConfig({
      cwd: p.dir,
      home: p.home,
      overrides: {
        agent: { profile: "math" },
        permissions: { write: "auto", bash: "auto" },
        sandbox: { backend: "local" },
      },
    });
    const registry = new ToolRegistry();
    for (const t of getToolsForProfile("math", builtinTools)) registry.register(t);

    // Scripted sequence:
    // 0-3: base probe (writes calc.py, forgets verify -> verify_gate -> runs sympy_eval -> done)
    // 4: INV proposer (proposes guardrail line)
    // 5: DOM proposer (KEEP_BASE)
    // 6-8: INV candidate probe (writes calc.py + runs sympy_eval immediately -> 0 verifyGates!)
    // 9: Blind selector picks candidate matching fewer verifyGates
    // 10: Reflector records lesson
    const baseProvider = scripted([
      useTools(call("write", { path: "calc.py", content: "x = 2 + 3\n" }, "b1")),
      say("Wrote calc.py."),
      useTools(call("sympy_eval", { expression: "2 + 3", mode: "simplify" }, "b2")),
      say("Verified: 5"),
      say(
        JSON.stringify({ guardrail_line: "Always run sympy_eval right after editing .py files." }),
      ),
      say(JSON.stringify({ keep_base: true })),
      useTools(call("write", { path: "calc.py", content: "x = 2 + 3\n" }, "i1")),
      useTools(call("sympy_eval", { expression: "2 + 3", mode: "simplify" }, "i2")),
      say("Verified immediately: 5"),
      say("PLACEHOLDER_SELECTOR"),
      say(
        JSON.stringify({
          status: "entry",
          cue: "when writing math Python scripts",
          lesson: "Add guardrail to run sympy_eval before finishing.",
          evidence: "INV probe completed in 3 turns with 0 verify gates vs 1 on base.",
          confidence: "high",
          verdict: "helped",
        }),
      ),
    ]);

    const provider = {
      name: baseProvider.name,
      async chat(req: Parameters<typeof baseProvider.chat>[0]) {
        const res = await baseProvider.chat(req);
        if (res.message.content === "PLACEHOLDER_SELECTOR") {
          const promptText = req.messages.map((m) => m.content ?? "").join("\n");
          const blocks = promptText.split(/(?=Candidate [A-C]:)/);
          const winnerBlock = blocks.find((b) => b.includes("Verified immediately: 5")) ?? "";
          const winnerId = /Candidate ([A-C]):/.exec(winnerBlock)?.[1] ?? "B";
          return {
            ...res,
            message: {
              role: "assistant" as const,
              content: `<why>Candidate ${winnerId} had zero verify gate retries.</why>\n\`\`\`choice\n${winnerId}\n\`\`\``,
            },
          };
        }
        return res;
      },
    };

    const res = await evolveTask({
      task: "Write calc.py for 2+3 and verify it.",
      basePrompt: "math prompt",
      deps: {
        provider,
        tools: registry,
        permissions: new Permissions(config.permissions, p.dir),
        config,
        ctx: { cwd: p.dir, config, sandbox: createSandbox(config.sandbox, p.dir) },
        model: config.model.default,
      },
      cwd: p.dir,
      profileId: "math",
      approver: async () => "allow",
    });

    expect(res.candidates).toHaveLength(2);
    expect(res.adoptedLabel).toBe("inv");
    expect(res.reflection.status).toBe("recorded");
    // Probes run in isolated temp directories so cwd is not polluted by candidate writes
    expect(existsSync(join(p.dir, "calc.py"))).toBe(false);
    const lib = new ExperienceLibrary(p.dir, "math");
    expect(lib.readTree().guardrails).toContain("Always run sympy_eval");
    expect(lib.renderPromptOverlay().text).toContain("Always run sympy_eval");
  });

  it("handles /reflect and /library interactive commands", async () => {
    const p = project();
    const { config } = loadConfig({
      cwd: p.dir,
      home: p.home,
      overrides: { agent: { profile: "sec" } },
    });
    const registry = new ToolRegistry();
    for (const t of getToolsForProfile("sec", builtinTools)) registry.register(t);
    const sessionDir = join(p.dir, ".ibidem", "sessions");
    const session = Session.create(sessionDir, { cwd: p.dir });
    session.append("user", { content: "audit repo" });
    session.append("verify_gate", { attempt: 1, nudge: "run semgrep_scan" });

    const out: string[] = [];
    const state: InteractiveState = {
      deps: {
        provider: scripted([
          say(
            JSON.stringify({
              status: "entry",
              cue: "when editing TypeScript handlers",
              lesson: "Run semgrep_scan after edits.",
              evidence: "verify_gate caught unverified edit.",
              confidence: "high",
              verdict: "helped",
              guardrail_line: "Run semgrep_scan after every TS security edit.",
            }),
          ),
        ]),
        tools: registry,
        permissions: new Permissions(config.permissions, p.dir),
        session,
        config,
        ctx: { cwd: p.dir, config, sandbox: createSandbox(config.sandbox, p.dir) },
        model: config.model.default,
      },
      messages: session.messages(),
      st: makeStyle("plain", { isTTY: false } as NodeJS.WriteStream),
      sessionDir,
      systemPrompt: "sec prompt",
      totals: { turns: 1, inputTokens: 10, outputTokens: 10, costUsd: 0, toolFailures: 0 },
      out: (l) => out.push(stripAnsi(l)),
    };

    expect(await handleAsyncSlashCommand("/reflect", state)).toBe("handled");
    expect(out.join("\n")).toContain("Recorded Harness² lesson");
    expect(await handleAsyncSlashCommand("/library", state)).toBe("handled");
    expect(out.join("\n")).toContain("Experience Library (sec)");
  });
});
