import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { APP_NAME, VERSION } from "../src/constants.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { Permissions } from "../src/core/permissions.js";
import { createOpenAICompatible } from "../src/core/providers.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import { createSandbox } from "../src/sandbox/index.js";
import { renderBanner } from "../src/ui/banner.js";
import {
  completeSlashCommand,
  handleSlashCommand,
  type InteractiveState,
} from "../src/ui/commands.js";
import { renderMarkdown } from "../src/ui/markdown.js";
import { createSpinner } from "../src/ui/spinner.js";
import { makeStyle, padRightVisible, stripAnsi, visibleLength, wrapText } from "../src/ui/style.js";
import { tmp } from "./helpers.js";

const fakeStream = (isTTY: boolean) => ({ isTTY }) as NodeJS.WriteStream;

describe("ui/style", () => {
  it("disables ANSI codes when non-TTY or NO_COLOR or plain theme", () => {
    const prev = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const nonTty = makeStyle("maroon", fakeStream(false));
      expect(nonTty.color).toBe(false);
      expect(nonTty.accent("Ibidem")).toBe("Ibidem");
      expect(nonTty.gold("v0.1.0")).toBe("v0.1.0");

      const plain = makeStyle("plain", fakeStream(true));
      expect(plain.color).toBe(false);
      expect(plain.accent("Ibidem")).toBe("Ibidem");

      process.env.NO_COLOR = "1";
      const noColor = makeStyle("maroon", fakeStream(true));
      expect(noColor.color).toBe(false);
      expect(noColor.accent("Ibidem")).toBe("Ibidem");
    } finally {
      if (prev === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prev;
    }
  });

  it("emits ANSI codes on TTY for maroon and slate themes", () => {
    const prevNoColor = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const maroon = makeStyle("maroon", fakeStream(true));
      const slate = makeStyle("slate", fakeStream(true));
      expect(maroon.color).toBe(true);
      expect(slate.color).toBe(true);
      expect(maroon.accent("Ibidem")).not.toBe("Ibidem");
      expect(slate.accent("Ibidem")).not.toBe("Ibidem");
      expect(maroon.accent("Ibidem")).not.toBe(slate.accent("Ibidem"));
      expect(stripAnsi(maroon.accent("Ibidem"))).toBe("Ibidem");
    } finally {
      if (prevNoColor !== undefined) process.env.NO_COLOR = prevNoColor;
    }
  });

  it("computes visibleLength, padRightVisible, and wrapText ignoring ANSI escapes", () => {
    const prev = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const st = makeStyle("maroon" satisfies Config["ui"]["theme"], fakeStream(true));
      const colored = `${st.accent("ibid")} ${st.gold("123")}`;
      expect(visibleLength(colored)).toBe(8);
      expect(visibleLength(padRightVisible(colored, 12))).toBe(12);
      expect(wrapText("alpha beta gamma delta", 10)).toEqual(["alpha beta", "gamma", "delta"]);
      expect(wrapText("superlongword", 5)).toEqual(["super", "longw", "ord"]);
    } finally {
      if (prev !== undefined) process.env.NO_COLOR = prev;
    }
  });
});

describe("ui/markdown", () => {
  it("renders headings, lists, blockquotes, and fenced code boxes cleanly", () => {
    const st = makeStyle("plain", fakeStream(false));
    const md = [
      "# Heading One",
      "",
      "> Source quote",
      "",
      "- Item **bold** and `inline`",
      "1. First step",
      "",
      "```ts",
      "const x = 42;",
      "```",
    ].join("\n");
    const rendered = renderMarkdown(md, st, 60);
    expect(rendered).toContain("Heading One");
    expect(rendered).toContain("│ Source quote");
    expect(rendered).toContain("• Item bold and inline");
    expect(rendered).toContain("1. First step");
    expect(rendered).toContain("╭─ ts ");
    expect(rendered).toContain("const x = 42;");
    expect(rendered).toContain("╯");
  });
});

describe("ui/banner & ui/spinner", () => {
  it("renders wide and narrow banners with unset-key warning", () => {
    const st = makeStyle("plain", fakeStream(false));
    const info = {
      model: "anthropic/claude-sonnet-4",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY",
      apiKeySet: false,
      sessionId: "20261207-081428-6b1d",
      cwd: "/tmp/lab",
      permissions: { read: "auto", write: "ask", bash: "ask" },
      sandbox: "local",
      tools: ["read", "write", "edit", "bash", "ask_human"],
      theme: "maroon",
    };
    const wide = renderBanner(info, st, 92);
    expect(wide).toContain(`${APP_NAME} v${VERSION}`);
    expect(wide).toContain("OPENROUTER_API_KEY unset");
    expect(wide).toContain("Tools (5)");

    const narrow = renderBanner(info, st, 42);
    expect(narrow).toContain(`${APP_NAME} v${VERSION}`);
    for (const line of narrow.split("\n")) {
      expect(visibleLength(line)).toBeLessThanOrEqual(42);
    }
  });

  it("keeps spinner silent on non-TTY streams", () => {
    const writes: string[] = [];
    const mockStream = {
      isTTY: false,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    const sp = createSpinner(makeStyle("plain", mockStream), mockStream);
    sp.start("Thinking");
    sp.update("Working");
    sp.stop();
    expect(writes).toEqual([]);
  });
});

describe("ui/commands", () => {
  it("handles slash commands and guards unknown /commands from reaching the LLM", () => {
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
      st: makeStyle("plain", fakeStream(false)),
      sessionDir,
      systemPrompt: "sys",
      totals: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolFailures: 0 },
      out: (line) => out.push(stripAnsi(line)),
    };

    expect(handleSlashCommand("regular question", state)).toBeNull();
    expect(handleSlashCommand("/model cheap", state)).toBe("handled");
    expect(state.deps.model).toBe(config.model.cheap);
    expect(handleSlashCommand("/tools", state)).toBe("handled");
    expect(out.join("\n")).toContain("bash");
    expect(handleSlashCommand("/unknowncmd", state)).toBe("handled");
    expect(out.at(-1)).toContain('Unknown command "/unknowncmd"');
    expect(handleSlashCommand("/clear", state)).toBe("handled");
    expect(state.deps.session.id).not.toBe(session.id);
    expect(handleSlashCommand("/exit", state)).toBe("exit");

    const [hits] = completeSlashCommand("/mo");
    expect(hits).toContain("/model");
  });
});
