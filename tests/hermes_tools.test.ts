import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { Permissions } from "../src/core/permissions.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import { ExperienceLibrary } from "../src/evolve/library.js";
import { bgProcessManager } from "../src/sandbox/proc.js";
import { getToolsForProfile } from "../src/tools/index.js";
import { makeSubagentRunner } from "../src/tools/subagent.js";
import { call, project, say, scripted, tmp, useTools } from "./helpers.js";

describe("hermes-grade tools & default profile", () => {
  it("defaults config.agent.profile to 'default' and loads 26+ tools", () => {
    const p = project();
    expect(p.config.agent.profile).toBe("default");
    const tools = getToolsForProfile("default", builtinTools);
    expect(tools.length).toBeGreaterThanOrEqual(26);
    const names = new Set(tools.map((t) => t.name));
    for (const req of [
      "patch",
      "search_files",
      "glob_files",
      "list_dir",
      "file_info",
      "head_tail",
      "json_jq",
      "execute_code",
      "process_manage",
      "git_inspect",
      "sandbox_env",
      "web_search",
      "web_extract",
      "http_request",
      "memory",
      "todo_list",
      "session_search",
      "skills_list",
      "skill_view",
      "skill_manage",
      "delegate_task",
      "checkpoint_manage",
    ]) {
      expect(names.has(req)).toBe(true);
    }
  });

  it("supports patch (fuzzy), search_files, glob_files, list_dir, file_info, head_tail, json_jq", async () => {
    const p = project({ permissions: { write: "auto" } });
    mkdirSync(join(p.dir, "src"), { recursive: true });
    writeFileSync(
      join(p.dir, "src/sample.ts"),
      "export function calc(x: number) {\n  return x * 2;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(p.dir, "data.json"),
      JSON.stringify({ meta: { v: 2 }, items: [{ k: "alpha" }, { k: "beta" }] }),
      "utf8",
    );

    const reg = new ToolRegistry();
    for (const t of getToolsForProfile("default", builtinTools)) reg.register(t);
    const ctx = {
      cwd: p.dir,
      config: p.config,
      sandbox: {
        name: "local",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      },
    };

    // Fuzzy whitespace-normalized patch
    const patchRes = await reg.get("patch")!.run(
      {
        path: "src/sample.ts",
        edits: [{ old: "return   x * 2;", new: "  return x * 3;" }],
      },
      ctx,
    );
    expect(patchRes).toContain("Patched src/sample.ts");
    expect(readFileSync(join(p.dir, "src/sample.ts"), "utf8")).toContain("return x * 3;");

    const hits = await reg.get("search_files")!.run({ pattern: "return x \\* 3" }, ctx);
    expect(hits).toContain("src/sample.ts:2");

    const globs = await reg.get("glob_files")!.run({ pattern: "**/*.ts" }, ctx);
    expect(globs).toContain("src/sample.ts");

    const tree = await reg.get("list_dir")!.run({ depth: 2 }, ctx);
    expect(tree).toContain("src/");

    const info = JSON.parse(await reg.get("file_info")!.run({ path: "src/sample.ts" }, ctx)) as {
      lines: number;
      binary: boolean;
    };
    expect(info.lines).toBe(4);
    expect(info.binary).toBe(false);

    const tail = await reg
      .get("head_tail")!
      .run({ path: "src/sample.ts", mode: "tail", lines: 2 }, ctx);
    expect(tail).toContain("}");

    const jq = JSON.parse(
      await reg.get("json_jq")!.run({ path: "data.json", query: "items[1].k" }, ctx),
    ) as string;
    expect(jq).toBe("beta");
  });

  it("supports memory, todo_list, skills, checkpoints, session_search, and delegate_task", async () => {
    const p = project({ permissions: { write: "auto", read: "auto" } });
    writeFileSync(join(p.dir, "note.txt"), "v1", "utf8");
    const sess = Session.create(join(p.dir, ".ibidem/sessions"), { cwd: p.dir });
    sess.append("user", { content: "Check quantum tunneling convergence criteria" });

    const reg = new ToolRegistry();
    for (const t of getToolsForProfile("default", builtinTools)) reg.register(t);
    const permissions = new Permissions(p.config.permissions, p.dir);
    const provider = {
      name: "mock",
      async chat() {
        return {
          message: say("Subagent verified artifact."),
          usage: { inputTokens: 10, outputTokens: 5, estimated: true },
          finishReason: "stop",
        };
      },
    };
    const sandbox = {
      name: "local",
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
    };
    const ctx = {
      cwd: p.dir,
      config: p.config,
      sandbox,
      subagentRunner: makeSubagentRunner({
        provider,
        tools: reg,
        permissions,
        config: p.config,
        cwd: p.dir,
        sandbox,
        model: p.config.model.default,
      }),
    };

    expect(
      await reg
        .get("memory")!
        .run({ action: "add", content: "Always verify with unit tests" }, ctx),
    ).toContain("Saved");
    expect(await reg.get("memory")!.run({ action: "read" }, ctx)).toContain("Always verify");

    await reg
      .get("todo_list")!
      .run({ action: "set", items: [{ id: "t1", task: "Run suite", status: "pending" }] }, ctx);
    await reg.get("todo_list")!.run({ action: "update", id: "t1", status: "done" }, ctx);
    expect(await reg.get("todo_list")!.run({ action: "view" }, ctx)).toContain("[done] (t1)");

    await reg.get("skill_manage")!.run(
      {
        action: "save",
        slug: "quick_check",
        description: "Verify edits quickly",
        body: "## When to Use\nWhen finishing edits\n\n## Procedure\n1. Run tests.",
      },
      ctx,
    );
    expect(await reg.get("skills_list")!.run({}, ctx)).toContain("quick_check");
    expect(await reg.get("skill_view")!.run({ slug: "quick_check" }, ctx)).toContain("Run tests");

    const snap = await reg
      .get("checkpoint_manage")!
      .run({ action: "save", label: "before", paths: ["note.txt"] }, ctx);
    const cpId = /Saved checkpoint (\S+)/.exec(snap)?.[1] ?? "";
    writeFileSync(join(p.dir, "note.txt"), "corrupted", "utf8");
    await reg.get("checkpoint_manage")!.run({ action: "restore", checkpoint_id: cpId }, ctx);
    expect(readFileSync(join(p.dir, "note.txt"), "utf8")).toBe("v1");

    const found = await reg.get("session_search")!.run({ query: "tunneling" }, ctx);
    expect(found).toContain("tunneling");

    const sub = await reg.get("delegate_task")!.run({ task: "Verify helper" }, ctx);
    expect(sub).toContain("Subagent verified artifact.");
  });

  it("enforces checkpoint_manage path traversal, symlink, regular-file, and manifest write_paths guards", async () => {
    const p = project({ permissions: { write: "auto", read: "auto", write_paths: ["src"] } });
    mkdirSync(join(p.dir, "src"), { recursive: true });
    writeFileSync(join(p.dir, "src/ok.ts"), "ok", "utf8");
    writeFileSync(join(p.dir, "outside_write.txt"), "orig", "utf8");
    writeFileSync(join(p.dir, ".ibidem/config.toml"), "secret = '1'\n", "utf8");
    const ext = tmp();
    writeFileSync(join(ext, "ext.txt"), "host", "utf8");
    symlinkSync(join(ext, "ext.txt"), join(p.dir, "src/link.txt"));

    const reg = new ToolRegistry();
    for (const t of getToolsForProfile("default", builtinTools)) reg.register(t);
    const cp = reg.get("checkpoint_manage")!;
    const perm = new Permissions(p.config.permissions, p.dir, { home: p.home });
    const ctx = {
      cwd: p.dir,
      config: p.config,
      sandbox: {
        name: "local",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      },
    };

    // Permissions denies saving .ibidem/config.toml
    expect(perm.check(cp, { action: "save", paths: [".ibidem/config.toml"] }, ctx).action).toBe(
      "deny",
    );
    await expect(cp.run({ action: "save", paths: [".ibidem/config.toml"] }, ctx)).rejects.toThrow(
      ".ibidem",
    );
    await expect(cp.run({ action: "save", paths: ["../escape.txt"] }, ctx)).rejects.toThrow(
      "escapes",
    );
    await expect(cp.run({ action: "save", paths: ["src"] }, ctx)).rejects.toThrow("regular files");
    await expect(cp.run({ action: "save", paths: ["src/link.txt"] }, ctx)).rejects.toThrow(
      "escapes",
    );

    await expect(cp.run({ action: "restore", checkpoint_id: "../../etc" }, ctx)).rejects.toThrow(
      "Invalid checkpoint_id",
    );
    await expect(cp.run({ action: "restore", checkpoint_id: ".." }, ctx)).rejects.toThrow(
      "Invalid checkpoint_id",
    );

    // Poisoned manifest.json with traversal / protected path / write_paths violation
    const badId = "2026-poison";
    const badDir = join(p.dir, ".ibidem/checkpoints", badId);
    mkdirSync(join(badDir, "files"), { recursive: true });
    writeFileSync(join(badDir, "files/pwn.txt"), "pwn", "utf8");
    writeFileSync(
      join(badDir, "manifest.json"),
      JSON.stringify([{ path: "../pwn.txt", existed: true }]),
      "utf8",
    );
    await expect(cp.run({ action: "restore", checkpoint_id: badId }, ctx)).rejects.toThrow(
      "escapes",
    );

    writeFileSync(
      join(badDir, "manifest.json"),
      JSON.stringify([{ path: ".ibidem/config.toml", existed: true }]),
      "utf8",
    );
    await expect(cp.run({ action: "restore", checkpoint_id: badId }, ctx)).rejects.toThrow(
      ".ibidem",
    );

    writeFileSync(join(badDir, "files/outside_write.txt"), "tampered", "utf8");
    writeFileSync(
      join(badDir, "manifest.json"),
      JSON.stringify([{ path: "outside_write.txt", existed: true }]),
      "utf8",
    );
    await expect(cp.run({ action: "restore", checkpoint_id: badId }, ctx)).rejects.toThrow(
      "outside allowed write_paths",
    );
    expect(readFileSync(join(p.dir, "outside_write.txt"), "utf8")).toBe("orig");
  });

  it("blocks flag injection in search_files and git_inspect, handles single-file/root-glob, and guards json_jq", async () => {
    const p = project({ permissions: { read: "auto", write: "auto" } });
    writeFileSync(join(p.dir, "root.ts"), "const flag = '-help-token';\n", "utf8");
    writeFileSync(join(p.dir, "obj.json"), JSON.stringify({ ok: 42 }), "utf8");

    const reg = new ToolRegistry();
    for (const t of getToolsForProfile("default", builtinTools)) reg.register(t);
    const ctx = {
      cwd: p.dir,
      config: p.config,
      sandbox: {
        name: "local",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      },
    };

    // Flag-like pattern and glob must not be parsed as rg CLI flags
    const s1 = await reg
      .get("search_files")!
      .run({ pattern: "-help-token", glob: "*.ts", path: "root.ts" }, ctx);
    expect(s1).toContain("root.ts:1");
    const s2 = await reg.get("search_files")!.run({ pattern: "-help", glob: "--pre=id" }, ctx);
    expect(s2).toContain("No matches");

    // '**/*.ts' matches root files too
    const globs = await reg.get("glob_files")!.run({ pattern: "**/*.ts" }, ctx);
    expect(globs).toContain("root.ts");

    // git_inspect rejects leading '-' on ref and path
    await expect(
      reg.get("git_inspect")!.run({ action: "log", ref: "--upload-pack=evil" }, ctx),
    ).rejects.toThrow("ref cannot start with '-'");
    await expect(
      reg.get("git_inspect")!.run({ action: "diff", path: "--output=evil" }, ctx),
    ).rejects.toThrow("path cannot start with '-'");

    // json_jq prototype properties do not leak
    const proto = JSON.parse(
      await reg.get("json_jq")!.run({ path: "obj.json", query: "constructor.name" }, ctx),
    ) as unknown;
    expect(proto).toBeNull();
  });

  it("persists skill_manage delete across rebuildIndex, enforces memory/todo permissions, and gates process_manage", async () => {
    const p = project({
      permissions: { write: "auto", read: "auto" },
      sandbox: { backend: "docker" },
    });
    const reg = new ToolRegistry();
    for (const t of getToolsForProfile("default", builtinTools)) reg.register(t);
    const ctx = {
      cwd: p.dir,
      config: p.config,
      sandbox: {
        name: "docker",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      },
    };

    // process_manage start fails when sandbox.backend !== "local"
    await expect(
      reg.get("process_manage")!.run({ action: "start", cmd: "echo hi" }, ctx),
    ).rejects.toThrow('requires sandbox.backend = "local"');

    // process_manage in local mode scrubs host secrets and survives send_input after exit
    const localProj = project({ sandbox: { backend: "local" } });
    const prevSecret = process.env.LLM_API_KEY;
    process.env.LLM_API_KEY = "super-secret-value";
    try {
      const lCtx = { cwd: localProj.dir, config: localProj.config, sandbox: ctx.sandbox };
      const started = JSON.parse(
        await reg
          .get("process_manage")!
          .run({ action: "start", cmd: "printf '%s' \"${LLM_API_KEY:-scrubbed}\"" }, lCtx),
      ) as { id: string };
      let status = { info: { running: true }, tail: "" };
      for (let i = 0; i < 100 && status.info.running; i++) {
        await new Promise((r) => setTimeout(r, 50));
        status = JSON.parse(
          await reg.get("process_manage")!.run({ action: "status", id: started.id }, lCtx),
        ) as { info: { running: boolean }; tail: string };
      }
      expect(status.tail).toContain("scrubbed");
      expect(status.tail).not.toContain("super-secret-value");
      expect(status.info.running).toBe(false);
      await expect(
        reg.get("process_manage")!.run({ action: "send_input", id: started.id, input: "x" }, lCtx),
      ).rejects.toThrow("not accepting input");

      // kill() does not mark running=false until the child actually closes
      const longJob = JSON.parse(
        await reg.get("process_manage")!.run({ action: "start", cmd: "sleep 30" }, lCtx),
      ) as { id: string };
      const killed = JSON.parse(
        await reg.get("process_manage")!.run({ action: "kill", id: longJob.id }, lCtx),
      ) as { running: boolean };
      expect(killed.running).toBe(true);
      let afterKill = { info: { running: true } };
      for (let i = 0; i < 100 && afterKill.info.running; i++) {
        await new Promise((r) => setTimeout(r, 50));
        afterKill = JSON.parse(
          await reg.get("process_manage")!.run({ action: "status", id: longJob.id }, lCtx),
        ) as { info: { running: boolean } };
      }
      expect(afterKill.info.running).toBe(false);
    } finally {
      if (prevSecret === undefined) delete process.env.LLM_API_KEY;
      else process.env.LLM_API_KEY = prevSecret;
      bgProcessManager.killAll();
    }

    // skill_manage delete removes directory on disk so rebuildIndex does not bring it back
    await reg.get("skill_manage")!.run(
      {
        action: "save",
        slug: "ephemeral_skill",
        description: "Temporary skill",
        body: "Body",
      },
      ctx,
    );
    expect(existsSync(join(p.dir, ".ibidem/harness/default/skills/ephemeral_skill/SKILL.md"))).toBe(
      true,
    );
    await reg.get("skill_manage")!.run({ action: "delete", slug: "ephemeral_skill" }, ctx);
    expect(existsSync(join(p.dir, ".ibidem/harness/default/skills/ephemeral_skill"))).toBe(false);
    const lib = new ExperienceLibrary(p.dir, "default");
    expect(lib.readTree().skills.ephemeral_skill).toBeUndefined();

    // memory & todo_list require write permission and memory rejects delimiter injection
    const denyWrite = project({ permissions: { write: "deny" } });
    const denyPerm = new Permissions(denyWrite.config.permissions, denyWrite.dir, {
      home: denyWrite.home,
    });
    expect(denyPerm.check(reg.get("memory")!, { action: "add", content: "x" }, ctx).action).toBe(
      "deny",
    );
    expect(denyPerm.check(reg.get("todo_list")!, { action: "clear" }, ctx).action).toBe("deny");
    await expect(
      reg.get("memory")!.run({ action: "add", content: "bad\n§\nentry" }, ctx),
    ).rejects.toThrow("delimiter");

    // delegate_task forwards ctx.signal to subagent loop
    const ac = new AbortController();
    ac.abort();
    const slowSubCtx = {
      ...ctx,
      signal: ac.signal,
      subagentRunner: makeSubagentRunner({
        provider: scripted([useTools(call("skills_list", {}, "s1")), say("done")]),
        tools: reg,
        permissions: new Permissions(p.config.permissions, p.dir, { home: p.home }),
        config: p.config,
        cwd: p.dir,
        sandbox: ctx.sandbox,
        model: p.config.model.default,
      }),
    };
    const abortedSub = await reg.get("delegate_task")!.run({ task: "run" }, slowSubCtx);
    expect(abortedSub).toContain("subagent: aborted");
  });
});
