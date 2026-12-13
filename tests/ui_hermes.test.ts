import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { loadConfig } from "../src/core/config.js";
import { Permissions } from "../src/core/permissions.js";
import { createOpenAICompatible } from "../src/core/providers.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import { createSandbox } from "../src/sandbox/index.js";
import {
  COMMAND_REGISTRY,
  handleSlashCommand,
  paletteItemsFromRegistry,
  resolveCommandName,
  type InteractiveState,
} from "../src/ui/commands.js";
import { computeViewport, filterPaletteItems, renderPalettePanel } from "../src/ui/palette.js";
import {
  formatTokensCompact,
  renderContextBar,
  renderStatusBar,
  renderTurnFooter,
  TurnToolTracker,
} from "../src/ui/statusbar.js";
import { makeStyle, stripAnsi, visibleLength } from "../src/ui/style.js";
import { tmp } from "./helpers.js";

const plainStream = () => ({ isTTY: false }) as NodeJS.WriteStream;

describe("ui/palette", () => {
  it("filters command items and computes scrolling viewport cleanly", () => {
    const items = paletteItemsFromRegistry();
    expect(items.length).toBe(COMMAND_REGISTRY.length);
    const hits = filterPaletteItems(items, "comp");
    expect(hits.map((h) => h.id)).toContain("/compact");

    const vp1 = computeViewport(0, 0, 14, 5);
    expect(vp1).toEqual({ offset: 0, visible: 5 });
    const vp2 = computeViewport(7, 0, 14, 5);
    expect(vp2).toEqual({ offset: 3, visible: 5 });
  });

  it("renders a bordered Hermes-style command palette panel within terminal width", () => {
    const st = makeStyle("plain", plainStream());
    const items = paletteItemsFromRegistry();
    const { lines } = renderPalettePanel(
      items,
      {
        title: "Ibidem Command Palette",
        query: "",
        selected: 0,
        scrollOffset: 0,
        width: 72,
        maxVisible: 5,
      },
      st,
    );
    const joined = lines.join("\n");
    expect(joined).toContain("Ibidem Command Palette");
    expect(joined).toContain("❯ /compact");
    expect(joined).toContain("Showing 1-5 of");
    for (const l of lines) {
      expect(visibleLength(l)).toBeLessThanOrEqual(72);
    }

    const narrow = renderPalettePanel(
      items,
      {
        title: "Ibidem Command Palette — Extra Long Title For Narrow Mobile Terminal",
        query: "comp",
        selected: 0,
        scrollOffset: 0,
        width: 34,
        maxVisible: 4,
      },
      st,
    );
    for (const l of narrow.lines) {
      expect(visibleLength(l)).toBeLessThanOrEqual(34);
    }
  });
});

describe("ui/statusbar", () => {
  it("formats context bar, status bar, and turn footer with tool tallies", () => {
    const st = makeStyle("plain", plainStream());
    expect(formatTokensCompact(15400)).toBe("15.4k");
    expect(renderContextBar(40, st, 10)).toBe("[████░░░░░░] 40%");

    const bar = renderStatusBar(
      {
        profile: "math",
        model: "llama3.1:8b",
        contextTokens: 25_600,
        contextLimitTokens: 128_000,
        verifyEnabled: true,
        turns: 3,
        costUsd: 0.0123,
      },
      st,
      90,
    );
    expect(bar).toContain("math");
    expect(bar).toContain("20%");
    expect(bar).toContain("verify:on");
    expect(bar).toContain("/palette");

    const tracker = new TurnToolTracker();
    tracker.record("read", false);
    tracker.record("sympy_eval", false);
    tracker.record("sympy_eval", false);
    const footer = renderTurnFooter(
      {
        stopReason: "done",
        text: "ok",
        turns: 2,
        usage: { inputTokens: 1000, outputTokens: 250, estimated: false },
        costUsd: 0,
        toolFailures: 0,
      },
      tracker,
      1400,
      st,
      80,
    );
    expect(footer).toContain("2 turns");
    expect(footer).toContain("read✓, sympy_eval×2");
    expect(footer).toContain("1.3k tok");
  });
});

describe("ui/commands hermes registry & live /profile switch", () => {
  it("resolves aliases, renders categorized /help, and switches profiles live", () => {
    expect(resolveCommandName("/quit")).toBe("/exit");
    expect(resolveCommandName("/commands")).toBe("/palette");
    expect(resolveCommandName("/?")).toBe("/help");

    const dir = tmp();
    const { config } = loadConfig({ cwd: dir, home: tmp() });
    const registry = new ToolRegistry();
    for (const t of builtinTools) registry.register(t);
    const sessionDir = `${dir}/.ibidem/sessions`;
    const session = Session.create(sessionDir, { model: config.model.default, cwd: dir });
    session.append("system", { content: "sys" });
    const out: string[] = [];
    const state: InteractiveState = {
      deps: {
        provider: createOpenAICompatible(config.model),
        tools: registry,
        permissions: new Permissions(config.permissions, dir),
        session,
        config,
        ctx: { cwd: dir, config, sandbox: createSandbox(config.sandbox, dir) },
        model: config.model.default,
      },
      messages: session.messages(),
      st: makeStyle("plain", plainStream()),
      sessionDir,
      systemPrompt: "sys",
      totals: { turns: 2, inputTokens: 100, outputTokens: 50, costUsd: 0, toolFailures: 0 },
      out: (line) => out.push(stripAnsi(line)),
    };

    expect(handleSlashCommand("/help", state, 80)).toBe("handled");
    expect(out.join("\n")).toContain("Command Reference");
    expect(out.join("\n")).toContain("Context");
    expect(out.join("\n")).toContain("/palette");

    expect(handleSlashCommand("/profile math", state, 80)).toBe("handled");
    expect(state.deps.config.agent.profile).toBe("math");
    expect(state.deps.tools.get("sympy_eval")).toBeDefined();
    expect(state.deps.session.id).not.toBe(session.id);
    expect(state.totals.turns).toBe(0);
    expect(state.systemPrompt).toContain("formal mathematics and theoretical physics");
  });
});
