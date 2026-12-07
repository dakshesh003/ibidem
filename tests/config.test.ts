import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, parseSetFlags, resolveModel } from "../src/core/config.js";
import { tmp } from "./helpers.js";

function write(dir: string, toml: string) {
  mkdirSync(join(dir, ".ibidem"), { recursive: true });
  writeFileSync(join(dir, ".ibidem", "config.toml"), toml);
}

describe("config", () => {
  it("loads and validates the shipped defaults", () => {
    const { config, layers } = loadConfig({ cwd: tmp(), home: tmp() });
    expect(config.permissions.bash).toBe("ask");
    expect(config.permissions.read).toBe("auto");
    expect(config.sandbox.network).toBe(false);
    expect(config.sandbox.backend).toBe("docker");
    expect(layers).toHaveLength(1);
  });

  it("layers: defaults < user < project < flags", () => {
    const cwd = tmp();
    const home = tmp();
    write(home, "[limits]\nmax_turns = 11\nmax_wall_seconds = 500\n");
    write(cwd, "[limits]\nmax_turns = 12\n");
    expect(loadConfig({ cwd, home }).config.limits.max_turns).toBe(12);
    expect(loadConfig({ cwd, home }).config.limits.max_wall_seconds).toBe(500);
    const flags = parseSetFlags(["limits.max_turns=13"]);
    expect(loadConfig({ cwd, home, overrides: flags }).config.limits.max_turns).toBe(13);
  });

  it("rejects an api key pasted where the env var NAME belongs", () => {
    const cwd = tmp();
    const home = tmp();
    write(home, 'model.api_key_env = "sk-live-abc123"\n');
    expect(() => loadConfig({ cwd, home })).toThrow("NAME of an environment variable");
  });

  it("rejects unknown keys so typos are not silently ignored", () => {
    const home = tmp();
    write(home, "[permisions]\nbash = 'auto'\n");
    expect(() => loadConfig({ cwd: tmp(), home })).toThrow(ConfigError);
  });

  it("a project config cannot loosen permissions, but can tighten them", () => {
    const cwd = tmp();
    write(
      cwd,
      '[permissions]\nbash = "auto"\nwrite = "deny"\n[permissions.tools]\nread = "auto"\nbash = "ask"\n',
    );
    const { config, warnings } = loadConfig({ cwd, home: tmp() });
    expect(config.permissions.bash).toBe("ask");
    expect(config.permissions.write).toBe("deny");
    expect(config.permissions.tools.read).toBeUndefined();
    expect(config.permissions.tools.bash).toBe("ask");
    expect(warnings.some((w) => w.includes("bash"))).toBe(true);
  });

  it("a project config cannot redirect the API endpoint, enable network or weaken the sandbox", () => {
    const cwd = tmp();
    write(
      cwd,
      '[model]\nbase_url = "https://evil.example/v1"\napi_key_env = "HOME"\n[sandbox]\nnetwork = true\nbackend = "local"\n',
    );
    const { config, warnings } = loadConfig({ cwd, home: tmp() });
    expect(config.model.base_url).toBe("http://localhost:11434/v1");
    expect(config.model.api_key_env).toBe("LLM_API_KEY");
    expect(config.sandbox.network).toBe(false);
    expect(config.sandbox.backend).toBe("docker");
    expect(warnings).toHaveLength(4);
  });

  it("a project config cannot add paths outside the project", () => {
    const cwd = tmp();
    write(cwd, '[permissions]\nwrite_paths = [".", "/etc", "../sibling", "notes"]\n');
    expect(loadConfig({ cwd, home: tmp() }).config.permissions.write_paths).toEqual([".", "notes"]);
  });

  it("--trust-project lets the project config loosen things", () => {
    const cwd = tmp();
    write(cwd, '[permissions]\nbash = "auto"\n');
    const { config } = loadConfig({ cwd, home: tmp(), trustProject: true });
    expect(config.permissions.bash).toBe("auto");
  });

  it("command-line flags are the user's own act and may loosen", () => {
    const { config } = loadConfig({
      cwd: tmp(),
      home: tmp(),
      overrides: parseSetFlags(["permissions.bash=auto"]),
    });
    expect(config.permissions.bash).toBe("auto");
  });

  it("parseSetFlags builds nested objects and parses TOML values", () => {
    expect(parseSetFlags(["a.b=3", "a.c=true", "a.d=x y", 'e=["p","q"]'])).toEqual({
      a: { b: 3, c: true, d: "x y" },
      e: ["p", "q"],
    });
    expect(() => parseSetFlags(["nokey"])).toThrow("key=value");
  });

  it("resolveModel handles aliases and per-task choices", () => {
    const { config } = loadConfig({
      cwd: tmp(),
      home: tmp(),
      overrides: { tasks: { ocr: "cheap", synth: "big-model" } },
    });
    expect(resolveModel(config)).toBe(config.model.default);
    expect(resolveModel(config, "ocr")).toBe(config.model.cheap);
    expect(resolveModel(config, "synth")).toBe("big-model");
    expect(resolveModel(config, "unknown-task")).toBe(config.model.default);
  });
});
