import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chatOk, fakeServer } from "./fakeserver.js";
import { tmp } from "./helpers.js";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;
// The child runs inside a temp project, so tsx must be resolved from HERE, not from its cwd.
const tsxUrl = import.meta.resolve("tsx");

// spawnSync would block the event loop and starve the fake server, so use async spawn.
import { spawn } from "node:child_process";
function run(
  args: string[],
  cwd: string,
  home: string,
  stdin = "",
): Promise<{ code: number | null; out: string; err: string }> {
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
    c.stdin.end(stdin);
  });
}

describe("cli (end to end against a fake OpenAI-compatible server)", () => {
  it("--print runs a tool loop, prints only the answer, and writes a session log", async () => {
    const dir = tmp();
    const home = tmp();
    const server = await fakeServer((n) =>
      n === 0
        ? chatOk({
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                function: { name: "write", arguments: '{"path":"note.md","content":"hello"}' },
              },
            ],
          })
        : chatOk({ role: "assistant", content: "Saved the note." }),
    );
    const flags = [
      "--set",
      `model.base_url="${server.url}"`,
      "--set",
      "permissions.write=auto",
      "--set",
      'sandbox.backend="local"',
    ];
    const r = await run(["--print", ...flags, "save a note"], dir, home);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("Saved the note.");
    expect(readFileSync(join(dir, "note.md"), "utf8")).toBe("hello");
    const sessions = readdirSync(join(dir, ".ibidem/sessions"));
    expect(sessions).toHaveLength(1);

    // the system prompt was actually sent
    const sentSystem = (
      server.seen[0]?.body.messages as Array<{ role: string; content: string }>
    )[0];
    expect(sentSystem?.role).toBe("system");
    expect(sentSystem?.content).toContain("not found in the provided sources");

    // replay the session we just recorded
    const rp = await run(["--replay", "last", ...flags], dir, home);
    expect(rp.out).toContain("replay OK: 1 tool calls reproduced");
    expect(rp.code).toBe(0);
    await server.close();
  });

  it("--json streams events as JSON lines and ends with a result line", async () => {
    const dir = tmp();
    const server = await fakeServer(() => chatOk({ role: "assistant", content: "hi" }));
    const r = await run(["--json", "--set", `model.base_url="${server.url}"`, "hello"], dir, tmp());
    const lines = r.out
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; stopReason?: string });
    expect(lines.map((l) => l.type)).toEqual(["user", "model_output", "run_end", "result"]);
    expect(lines.at(-1)?.stopReason).toBe("done");
    await server.close();
  });

  it("without a permission, a headless write is denied and nothing is written", async () => {
    const dir = tmp();
    const server = await fakeServer((n) =>
      n === 0
        ? chatOk({
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "c1",
                function: { name: "write", arguments: '{"path":"x.md","content":"no"}' },
              },
            ],
          })
        : chatOk({ role: "assistant", content: "I could not write." }),
    );
    const r = await run(
      ["--print", "--set", `model.base_url="${server.url}"`, "write x"],
      dir,
      tmp(),
    );
    expect(r.code).toBe(0);
    expect(existsSync(join(dir, "x.md"))).toBe(false);
    await server.close();
  });

  it("reads the prompt from stdin, and exits 2 when the provider fails", async () => {
    const dir = tmp();
    const server = await fakeServer(() => ({ status: 400, body: "bad request" }));
    const r = await run(
      ["--print", "--set", `model.base_url="${server.url}"`],
      dir,
      tmp(),
      "question from stdin",
    );
    expect(r.code).toBe(2);
    expect(r.err).toContain("provider_error");
    expect((server.seen[0]?.body.messages as Array<{ content: string }>).at(-1)?.content).toBe(
      "question from stdin",
    );
    await server.close();
  });

  it("exits 1 with a readable message on a bad config", async () => {
    const r = await run(["--print", "--set", "limits.max_turns=0", "hi"], tmp(), tmp());
    expect(r.code).toBe(1);
    expect(r.err).toContain("limits.max_turns");
  });

  it("init writes a config once; --version and --help work", async () => {
    const dir = tmp();
    const home = tmp();
    expect((await run(["init"], dir, home)).code).toBe(0);
    expect(existsSync(join(dir, ".ibidem/config.toml"))).toBe(true);
    expect((await run(["init"], dir, home)).code).toBe(1);
    expect((await run(["--version"], dir, home)).out.trim()).toBe("0.1.0");
    expect((await run(["--help"], dir, home)).out).toContain("Exit codes");
  });
});
