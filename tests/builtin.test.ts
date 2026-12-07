import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { LocalSandbox } from "../src/sandbox/local.js";
import { project } from "./helpers.js";

const byName = Object.fromEntries(builtinTools.map((t) => [t.name, t]));
const run = (p: ReturnType<typeof project>, tool: string, args: unknown) =>
  byName[tool]!.run(args, { cwd: p.dir, config: p.config, sandbox: new LocalSandbox(p.dir) });

describe("read", () => {
  it("returns the file, or a numbered range", async () => {
    const p = project();
    writeFileSync(join(p.dir, "a.txt"), "one\ntwo\nthree\nfour");
    expect(await run(p, "read", { path: "a.txt" })).toBe("one\ntwo\nthree\nfour");
    expect(await run(p, "read", { path: "a.txt", range: [2, 3] })).toBe(
      "[lines 2-3 of 4]\ntwo\nthree",
    );
    await expect(run(p, "read", { path: "a.txt", range: [3, 2] })).rejects.toThrow("last >= first");
  });
  it("refuses binary files with a helpful message", async () => {
    const p = project();
    writeFileSync(join(p.dir, "x.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]));
    await expect(run(p, "read", { path: "x.pdf" })).rejects.toThrow("binary");
  });
  it("refuses oversized files unless a range is given", async () => {
    const p = project({ limits: { max_read_bytes: 10 } });
    writeFileSync(join(p.dir, "big.txt"), "a\nb\nc\nd\ne\nf\ng\nh");
    await expect(run(p, "read", { path: "big.txt" })).rejects.toThrow("pass a range");
    expect(await run(p, "read", { path: "big.txt", range: [1, 2] })).toContain("a\nb");
  });
});

describe("write and edit", () => {
  it("write creates parent folders and overwrites", async () => {
    const p = project();
    await run(p, "write", { path: "notes/deep/a.md", content: "hello" });
    expect(readFileSync(join(p.dir, "notes/deep/a.md"), "utf8")).toBe("hello");
    await run(p, "write", { path: "notes/deep/a.md", content: "bye" });
    expect(readFileSync(join(p.dir, "notes/deep/a.md"), "utf8")).toBe("bye");
  });
  it("edit replaces exactly one occurrence", async () => {
    const p = project();
    writeFileSync(join(p.dir, "a.txt"), "alpha beta gamma");
    await run(p, "edit", { path: "a.txt", old: "beta", new: "BETA" });
    expect(readFileSync(join(p.dir, "a.txt"), "utf8")).toBe("alpha BETA gamma");
  });
  it("edit fails on zero or multiple matches and changes nothing", async () => {
    const p = project();
    writeFileSync(join(p.dir, "a.txt"), "x x");
    await expect(run(p, "edit", { path: "a.txt", old: "x", new: "y" })).rejects.toThrow("2 times");
    await expect(run(p, "edit", { path: "a.txt", old: "zzz", new: "y" })).rejects.toThrow(
      "not found",
    );
    expect(readFileSync(join(p.dir, "a.txt"), "utf8")).toBe("x x");
  });
  it("edit treats $-patterns in the replacement literally", async () => {
    const p = project();
    writeFileSync(join(p.dir, "a.txt"), "cost: X");
    await run(p, "edit", { path: "a.txt", old: "X", new: "$& and $1" });
    expect(readFileSync(join(p.dir, "a.txt"), "utf8")).toBe("cost: $& and $1");
  });
  it("leaves no temp files behind", async () => {
    const p = project();
    mkdirSync(join(p.dir, "d"));
    await run(p, "write", { path: "d/a.txt", content: "x" });
    expect(existsSync(join(p.dir, "d", `a.txt.tmp-${process.pid}`))).toBe(false);
  });
});

describe("bash (local sandbox)", () => {
  it("captures stdout, stderr and exit code in the project directory", async () => {
    const p = project();
    const out = await run(p, "bash", { cmd: "pwd; echo err >&2; exit 3" });
    expect(out).toContain("exit code: 3");
    expect(out).toContain(p.dir);
    expect(out).toContain("err");
  });
  it("kills a command that exceeds its timeout", async () => {
    const p = project();
    const t0 = Date.now();
    const out = await run(p, "bash", { cmd: "sleep 5", timeout: 0.3 });
    expect(out).toContain("TIMED OUT");
    expect(Date.now() - t0).toBeLessThan(3000);
  });
  it("does not leak the API key into commands", async () => {
    const p = project();
    process.env.LLM_API_KEY = "super-secret-key";
    try {
      expect(await run(p, "bash", { cmd: "echo [$LLM_API_KEY]" })).toContain("[]");
    } finally {
      delete process.env.LLM_API_KEY;
    }
  });
  it("clamps a requested timeout to sandbox.max_timeout_seconds", async () => {
    const p = project({ sandbox: { max_timeout_seconds: 0.3 } });
    expect(await run(p, "bash", { cmd: "sleep 5", timeout: 9999 })).toContain(
      "TIMED OUT after 0.3s",
    );
  });
});
