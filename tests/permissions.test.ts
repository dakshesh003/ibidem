import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { Permissions } from "../src/core/permissions.js";
import { project, tmp } from "./helpers.js";

const [read, write, , bash] = builtinTools;
const ctxOf = (p: ReturnType<typeof project>) => ({
  cwd: p.dir,
  config: p.config,
  sandbox: { name: "x", exec: () => Promise.reject(new Error("no")) },
});

describe("permissions", () => {
  it("defaults: reads auto, writes ask, bash ask", () => {
    const p = project();
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    const c = ctxOf(p);
    expect(perm.check(read!, { path: "a.txt" }, c).action).toBe("allow");
    expect(perm.check(write!, { path: "a.txt", content: "" }, c).action).toBe("ask");
    expect(perm.check(bash!, { cmd: "ls" }, c).action).toBe("ask");
  });

  it("denies paths outside the allow-list, in every mode", () => {
    const p = project({ permissions: { read: "auto", write: "auto" } });
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home, yolo: true });
    const c = ctxOf(p);
    expect(perm.check(read!, { path: "/etc/passwd" }, c).action).toBe("deny");
    expect(perm.check(read!, { path: "../outside.txt" }, c).action).toBe("deny");
    expect(perm.check(write!, { path: "../outside.txt", content: "" }, c).action).toBe("deny");
  });

  it("is not fooled by a sibling directory sharing a name prefix", () => {
    const p = project();
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    expect(perm.check(read!, { path: `${p.dir}-evil/x` }, ctxOf(p)).action).toBe("deny");
  });

  it("is not fooled by a symlink pointing outside the project", () => {
    const p = project({ permissions: { write: "auto" } });
    const outside = tmp();
    writeFileSync(join(outside, "secret.txt"), "s");
    symlinkSync(outside, join(p.dir, "link"));
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    const c = ctxOf(p);
    expect(perm.check(read!, { path: "link/secret.txt" }, c).action).toBe("deny");
    expect(perm.check(write!, { path: "link/new.txt", content: "x" }, c).action).toBe("deny");
  });

  it("denies a dangling symlink instead of guessing", () => {
    const p = project({ permissions: { write: "auto" } });
    symlinkSync(join(tmp(), "gone"), join(p.dir, "dangling"));
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    expect(perm.check(write!, { path: "dangling", content: "x" }, ctxOf(p)).action).toBe("deny");
  });

  it("never lets the agent write inside the data directories, but it may read them", () => {
    const p = project({ permissions: { write: "auto" } });
    mkdirSync(join(p.home, ".ibidem"), { recursive: true });
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    const c = ctxOf(p);
    expect(perm.check(write!, { path: ".ibidem/config.toml", content: "x" }, c).action).toBe(
      "deny",
    );
    expect(perm.check(write!, { path: ".ibidem/extensions/evil.js", content: "x" }, c).action).toBe(
      "deny",
    );
    expect(perm.check(read!, { path: ".ibidem/config.toml" }, c).action).toBe("allow");
  });

  it("per-tool override beats the class default", () => {
    const p = project({ permissions: { tools: { edit: "auto", write: "deny" } } });
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    const c = ctxOf(p);
    expect(perm.check(builtinTools[2]!, { path: "a", old: "x", new: "y" }, c).action).toBe("allow");
    expect(perm.check(write!, { path: "a", content: "" }, c).action).toBe("deny");
  });

  it("yolo turns ask into allow; remember does the same for one tool", () => {
    const p = project();
    const c = ctxOf(p);
    const yolo = new Permissions(p.config.permissions, p.dir, { home: p.home, yolo: true });
    expect(yolo.check(bash!, { cmd: "ls" }, c)).toEqual({ action: "allow", by: "yolo" });
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    perm.remember("bash");
    expect(perm.check(bash!, { cmd: "ls" }, c)).toEqual({ action: "allow", by: "remembered" });
    expect(perm.check(write!, { path: "a", content: "" }, c).action).toBe("ask");
  });
});
