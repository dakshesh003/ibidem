import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DATA_DIR } from "../constants.js";
import { isInside, realish } from "../core/permissions.js";
import { defineTool, type Tool } from "../core/tools.js";
import { Session, listSessions } from "../core/session.js";
import { ExperienceLibrary } from "../evolve/library.js";

const MAX_MEMORY_CHARS = 8000;

function memoryFilePath(
  cwd: string,
  scope: "project" | "user",
  target: "memory" | "user_profile",
): string {
  const base =
    scope === "user" ? join(homedir(), DATA_DIR, "memory") : join(cwd, DATA_DIR, "memory");
  return join(base, target === "user_profile" ? "USER.md" : "MEMORY.md");
}

function readMemoryEntries(file: string): string[] {
  if (!existsSync(file)) return [];
  const raw = readFileSync(file, "utf8").trim();
  if (!raw) return [];
  return raw
    .split("\n§\n")
    .map((s) => s.trim())
    .filter(Boolean);
}

function writeMemoryEntries(file: string, entries: string[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const text = entries.join("\n§\n");
  if (text.length > MAX_MEMORY_CHARS) {
    throw new Error(
      `Memory store limit (${MAX_MEMORY_CHARS} chars) exceeded; remove or condense old entries first.`,
    );
  }
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, text ? `${text}\n` : "", "utf8");
  renameSync(tmp, file);
}

function assertCleanMemoryEntry(val: string): void {
  if (val.includes("\n§\n") || /^§$/m.test(val)) {
    throw new Error('Memory entry cannot contain the "\\n§\\n" delimiter sequence.');
  }
}

export const memoryTool = defineTool<{
  action: "read" | "add" | "replace" | "remove" | "list";
  scope?: "project" | "user";
  target?: "memory" | "user_profile";
  content?: string;
  match?: string;
}>({
  name: "memory",
  description:
    "Curate persistent cross-session memory notes or user preferences (.ibidem/memory/). Supports read, list, add, replace, remove.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["read", "add", "replace", "remove", "list"] },
      scope: { type: "string", enum: ["project", "user"] },
      target: { type: "string", enum: ["memory", "user_profile"] },
      content: { type: "string" },
      match: { type: "string" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  // Uses "write" permission so write = "deny" blocks mutations to persistent memory stores.
  permission: "write",
  async run(a, ctx) {
    const scope = a.scope ?? "project";
    const target = a.target ?? "memory";
    const file = memoryFilePath(ctx.cwd, scope, target);
    const entries = readMemoryEntries(file);

    if (a.action === "read" || a.action === "list") {
      if (!entries.length) return `No ${scope} ${target} entries stored yet.`;
      return entries.map((e, i) => `[${i + 1}] ${e}`).join("\n");
    }
    if (a.action === "add") {
      const val = a.content?.trim();
      if (!val) throw new Error("content is required for action=add");
      assertCleanMemoryEntry(val);
      if (entries.includes(val)) return "Memory entry already present (unchanged).";
      entries.push(val);
      writeMemoryEntries(file, entries);
      return `Saved ${scope} ${target} entry (${entries.length} total).`;
    }
    const needle = a.match?.trim();
    if (!needle) throw new Error(`match substring is required for action=${a.action}`);
    const matches = entries.filter((e) => e.toLowerCase().includes(needle.toLowerCase()));
    if (matches.length === 0) throw new Error(`No entry matching "${needle}".`);
    if (matches.length > 1)
      throw new Error(`Multiple (${matches.length}) entries match "${needle}"; be more specific.`);
    const idx = entries.indexOf(matches[0]!);
    if (a.action === "remove") {
      entries.splice(idx, 1);
      writeMemoryEntries(file, entries);
      return `Removed entry (${entries.length} remaining).`;
    }
    const nextVal = a.content?.trim();
    if (!nextVal) throw new Error("content is required for action=replace");
    assertCleanMemoryEntry(nextVal);
    entries[idx] = nextVal;
    writeMemoryEntries(file, entries);
    return `Updated memory entry #${idx + 1}.`;
  },
});

interface TodoItem {
  id: string;
  task: string;
  status: "pending" | "in_progress" | "done";
}

export const todoListTool = defineTool<{
  action: "view" | "set" | "update" | "clear";
  items?: TodoItem[];
  id?: string;
  status?: "pending" | "in_progress" | "done";
}>({
  name: "todo_list",
  description:
    "Track multi-step plan progress persistently in .ibidem/todo.json (view, set full list, update single item status, or clear).",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["view", "set", "update", "clear"] },
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", minLength: 1 },
            task: { type: "string", minLength: 1 },
            status: { type: "string", enum: ["pending", "in_progress", "done"] },
          },
          required: ["id", "task", "status"],
          additionalProperties: false,
        },
      },
      id: { type: "string" },
      status: { type: "string", enum: ["pending", "in_progress", "done"] },
    },
    required: ["action"],
    additionalProperties: false,
  },
  // Uses "write" permission so write = "deny" blocks persistent todo mutations.
  permission: "write",
  async run(a, ctx) {
    const file = join(ctx.cwd, DATA_DIR, "todo.json");
    const readItems = (): TodoItem[] =>
      existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as TodoItem[]) : [];
    const writeItems = (items: TodoItem[]) => {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      writeFileSync(tmp, JSON.stringify(items, null, 2), "utf8");
      renameSync(tmp, file);
    };

    if (a.action === "view") {
      const items = readItems();
      return items.length
        ? items.map((t) => `[${t.status}] (${t.id}) ${t.task}`).join("\n")
        : "Todo list is empty.";
    }
    if (a.action === "clear") {
      writeItems([]);
      return "Cleared todo list.";
    }
    if (a.action === "set") {
      if (!a.items) throw new Error("items is required for action=set");
      writeItems(a.items);
      return `Saved ${a.items.length} todo item(s).`;
    }
    if (!a.id || !a.status) throw new Error("id and status are required for action=update");
    const items = readItems();
    const hit = items.find((t) => t.id === a.id);
    if (!hit) throw new Error(`Todo id "${a.id}" not found.`);
    hit.status = a.status;
    writeItems(items);
    return `Marked "${hit.id}" as ${a.status}.`;
  },
});

export const sessionSearchTool = defineTool<{
  query: string;
  limit?: number;
}>({
  name: "session_search",
  description:
    "Search across saved JSONL session histories in .ibidem/sessions/ to recall prior findings, decisions, or file paths.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 30 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  permission: "read",
  async run(a, ctx) {
    const sessionDir = resolve(ctx.cwd, ctx.config.session.dir);
    const sessions = listSessions(sessionDir);
    if (!sessions.length) return "No saved sessions found.";
    const needle = a.query.toLowerCase();
    const max = a.limit ?? 10;
    const hits: Array<{ sessionId: string; role: string; snippet: string }> = [];

    for (const s of [...sessions].reverse()) {
      let opened: Session;
      try {
        opened = Session.open(sessionDir, s.id);
      } catch {
        continue;
      }
      for (const m of opened.messages()) {
        if (m.role === "system") continue;
        const text = typeof m.content === "string" ? m.content : "";
        const idx = text.toLowerCase().indexOf(needle);
        if (idx !== -1) {
          const start = Math.max(0, idx - 60);
          const snippet = text
            .slice(start, idx + needle.length + 140)
            .replace(/\s+/g, " ")
            .trim();
          hits.push({ sessionId: s.id, role: m.role, snippet });
          if (hits.length >= max) break;
        }
      }
      if (hits.length >= max) break;
    }
    return hits.length
      ? JSON.stringify(hits, null, 2)
      : `No saved session messages matched "${a.query}".`;
  },
});

export const skillsListTool = defineTool<Record<string, never>>({
  name: "skills_list",
  description:
    "List available reusable skills from the active profile's Harness^2 Experience Library.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  permission: "read",
  async run(_a, ctx) {
    const lib = new ExperienceLibrary(ctx.cwd, ctx.config.agent.profile);
    const tree = lib.readTree();
    const slugs = Object.keys(tree.skills);
    if (!slugs.length) return `No skills registered for profile "${ctx.config.agent.profile}".`;
    return slugs.map((s) => `- ${s}`).join("\n");
  },
});

export const skillViewTool = defineTool<{ slug: string }>({
  name: "skill_view",
  description: "Read the full SKILL.md procedure for a named skill in the Experience Library.",
  parameters: {
    type: "object",
    properties: { slug: { type: "string", minLength: 1 } },
    required: ["slug"],
    additionalProperties: false,
  },
  permission: "read",
  async run(a, ctx) {
    const lib = new ExperienceLibrary(ctx.cwd, ctx.config.agent.profile);
    const tree = lib.readTree();
    const body = tree.skills[a.slug];
    if (!body) throw new Error(`Skill "${a.slug}" not found. Run skills_list first.`);
    return body;
  },
});

export const skillManageTool = defineTool<{
  action: "save" | "delete";
  slug: string;
  description?: string;
  trigger_when?: string;
  body?: string;
}>({
  name: "skill_manage",
  description:
    "Create, update, or remove a validated SKILL.md procedure in the profile's Experience Library and register its trigger cue in guardrails.md.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["save", "delete"] },
      slug: { type: "string", minLength: 1 },
      description: { type: "string" },
      trigger_when: { type: "string" },
      body: { type: "string" },
    },
    required: ["action", "slug"],
    additionalProperties: false,
  },
  permission: "write",
  async run(a, ctx) {
    const lib = new ExperienceLibrary(ctx.cwd, ctx.config.agent.profile);
    const tree = lib.readTree();
    if (a.action === "delete") {
      if (!(a.slug in tree.skills)) throw new Error(`Skill "${a.slug}" does not exist.`);
      delete tree.skills[a.slug];
      tree.guardrails = tree.guardrails
        .split("\n")
        .filter((ln) => !ln.includes(`"${a.slug}"`) && !ln.includes(`\`${a.slug}\``))
        .join("\n")
        .trim();
      lib.writeTree(tree, ctx.config.evolve.max_guardrail_chars);
      lib.rebuildIndex();
      return `Deleted skill "${a.slug}".`;
    }
    if (!a.description || !a.body) {
      throw new Error("description and body are required when saving a skill");
    }
    const cleanSlug = a.slug.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    tree.skills[cleanSlug] = [
      "---",
      `name: ${cleanSlug}`,
      `description: ${a.description.trim()}`,
      "---",
      "",
      a.body.trim(),
    ].join("\n");
    if (!tree.guardrails.includes(cleanSlug)) {
      const cue = (a.trigger_when ?? a.description).trim();
      const line = `- When ${cue}, load \`${cleanSlug}\` via \`skill_view\`.`;
      tree.guardrails = tree.guardrails.trim() ? `${tree.guardrails.trim()}\n${line}` : line;
    }
    lib.writeTree(tree, ctx.config.evolve.max_guardrail_chars);
    lib.rebuildIndex();
    return `Saved validated skill "${cleanSlug}".`;
  },
});

export const delegateTaskTool = defineTool<{
  task: string;
  max_turns?: number;
}>({
  name: "delegate_task",
  description:
    "Delegate a bounded, self-contained subtask to an isolated child subagent loop with restricted recursion depth and return its concise report.",
  parameters: {
    type: "object",
    properties: {
      task: { type: "string", minLength: 1 },
      max_turns: { type: "integer", minimum: 1, maximum: 20 },
    },
    required: ["task"],
    additionalProperties: false,
  },
  permission: "read",
  async run(a, ctx) {
    if (!ctx.subagentRunner) {
      throw new Error("Subagent delegation is unavailable in this execution context.");
    }
    return ctx.subagentRunner(a.task, {
      ...(a.max_turns ? { maxTurns: a.max_turns } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
  },
});

const CHECKPOINT_ID_RE = /^[A-Za-z0-9._-]+$/;

function isProtectedDataPath(cwd: string, candidateAbs: string): boolean {
  const projData = realish(join(cwd, DATA_DIR)) ?? resolve(cwd, DATA_DIR);
  const userData = realish(join(homedir(), DATA_DIR)) ?? resolve(homedir(), DATA_DIR);
  const candidateReal = realish(candidateAbs);
  if (candidateReal === null) return true;
  return (
    isInside(resolve(cwd, DATA_DIR), candidateAbs) ||
    isInside(projData, candidateReal) ||
    isInside(userData, candidateReal)
  );
}

function validateCheckpointId(id: string): void {
  if (!CHECKPOINT_ID_RE.test(id) || id === "." || id === "..") {
    throw new Error(`Invalid checkpoint_id "${id}"`);
  }
}

function validateCheckpointRelPath(
  rel: string,
  cwd: string,
  checkpointDir: string,
  allowedWritePaths?: readonly string[],
): { abs: string; real: string; storeFile: string } {
  const cwdAbs = resolve(cwd);
  const cwdReal = realish(cwdAbs) ?? cwdAbs;
  const abs = resolve(cwdAbs, rel);
  if (!isInside(cwdAbs, abs)) {
    throw new Error(`Checkpoint path "${rel}" escapes project directory`);
  }
  const filesRoot = resolve(checkpointDir, "files");
  const storeFile = resolve(filesRoot, rel);
  if (!isInside(filesRoot, storeFile) || storeFile === filesRoot) {
    throw new Error(`Checkpoint path "${rel}" escapes archive directory`);
  }
  const real = realish(abs);
  if (real === null) {
    throw new Error(`Cannot safely resolve checkpoint path "${rel}"`);
  }
  if (!isInside(cwdReal, real)) {
    throw new Error(`Checkpoint path "${rel}" escapes project directory via symlink`);
  }
  if (isProtectedDataPath(cwdAbs, abs)) {
    throw new Error(`Checkpoint path "${rel}" cannot access ${DATA_DIR}/`);
  }
  if (allowedWritePaths) {
    const roots = allowedWritePaths
      .map((r) => realish(resolve(cwdAbs, r)))
      .filter((r): r is string => r !== null);
    if (!roots.some((r) => isInside(r, real))) {
      throw new Error(`Checkpoint path "${rel}" is outside allowed write_paths`);
    }
  }
  return { abs, real, storeFile };
}

export const checkpointManageTool = defineTool<{
  action: "save" | "list" | "restore";
  label?: string;
  paths?: string[];
  checkpoint_id?: string;
}>({
  name: "checkpoint_manage",
  description:
    "Snapshot workspace files before risky refactors and restore them on demand (.ibidem/checkpoints/).",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["save", "list", "restore"] },
      label: { type: "string" },
      paths: { type: "array", items: { type: "string", minLength: 1 } },
      checkpoint_id: { type: "string" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  permission: "write",
  paths: (a, ctx) =>
    (a.paths ?? []).map((p) => ({
      path: p,
      access:
        a.action === "save" && !isProtectedDataPath(ctx.cwd, resolve(ctx.cwd, p))
          ? "read"
          : "write",
    })),
  async run(a, ctx) {
    const root = resolve(ctx.cwd, DATA_DIR, "checkpoints");
    if (a.action === "list") {
      if (!existsSync(root)) return "No checkpoints recorded.";
      const dirs = readdirSync(root).sort().reverse();
      return dirs.length ? dirs.join("\n") : "No checkpoints recorded.";
    }
    if (a.action === "save") {
      if (!a.paths?.length) throw new Error("paths array is required for action=save");
      const slug = (a.label ?? "snap").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
      const id = `${new Date().toISOString().replace(/[:.]/g, "-")}_${slug}`;
      validateCheckpointId(id);
      const dir = resolve(root, id);
      if (!isInside(root, dir) || dir === root) throw new Error(`Invalid checkpoint_id "${id}"`);

      const plan = a.paths.map((rel) => {
        const { abs, storeFile } = validateCheckpointRelPath(rel, ctx.cwd, dir);
        const existed = existsSync(abs);
        if (existed && !statSync(abs).isFile()) {
          throw new Error(`Checkpoint only supports regular files: "${rel}"`);
        }
        return { rel, abs, storeFile, existed };
      });

      mkdirSync(dir, { recursive: true });
      const manifest: Array<{ path: string; existed: boolean }> = [];
      for (const item of plan) {
        manifest.push({ path: item.rel, existed: item.existed });
        if (item.existed) {
          mkdirSync(dirname(item.storeFile), { recursive: true });
          writeFileSync(item.storeFile, readFileSync(item.abs));
        }
      }
      const manTmp = join(
        dir,
        `manifest.json.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
      );
      writeFileSync(manTmp, JSON.stringify(manifest, null, 2), "utf8");
      renameSync(manTmp, join(dir, "manifest.json"));
      return `Saved checkpoint ${id} (${manifest.length} path(s)).`;
    }

    if (!a.checkpoint_id) throw new Error("checkpoint_id is required for action=restore");
    validateCheckpointId(a.checkpoint_id);
    const dir = resolve(root, a.checkpoint_id);
    if (!isInside(root, dir) || dir === root) {
      throw new Error(`Invalid checkpoint_id "${a.checkpoint_id}"`);
    }
    const manFile = join(dir, "manifest.json");
    if (!existsSync(manFile)) throw new Error(`Checkpoint "${a.checkpoint_id}" not found.`);
    const rawManifest = JSON.parse(readFileSync(manFile, "utf8")) as unknown;
    if (!Array.isArray(rawManifest)) throw new Error("Corrupt checkpoint manifest.");

    const validated = rawManifest.map((raw) => {
      if (
        typeof raw !== "object" ||
        raw === null ||
        typeof (raw as { path?: unknown }).path !== "string" ||
        !(raw as { path: string }).path ||
        typeof (raw as { existed?: unknown }).existed !== "boolean"
      ) {
        throw new Error("Corrupt checkpoint manifest entry.");
      }
      const item = raw as { path: string; existed: boolean };
      const { abs, storeFile } = validateCheckpointRelPath(
        item.path,
        ctx.cwd,
        dir,
        ctx.config.permissions.write_paths,
      );
      if (item.existed) {
        if (!existsSync(storeFile) || !statSync(storeFile).isFile()) {
          throw new Error(`Missing checkpoint payload for "${item.path}"`);
        }
      } else if (existsSync(abs) && !statSync(abs).isFile()) {
        throw new Error(`Refusing to remove non-file path "${item.path}"`);
      }
      return { item, abs, storeFile };
    });

    for (const { item, abs, storeFile } of validated) {
      if (item.existed) {
        mkdirSync(dirname(abs), { recursive: true });
        const tmp = `${abs}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
        writeFileSync(tmp, readFileSync(storeFile));
        renameSync(tmp, abs);
      } else if (existsSync(abs)) {
        rmSync(abs, { force: true });
      }
    }
    return `Restored checkpoint ${a.checkpoint_id} (${validated.length} path(s)).`;
  },
});

export const hermesAgenticTools: Tool[] = [
  memoryTool,
  todoListTool,
  sessionSearchTool,
  skillsListTool,
  skillViewTool,
  skillManageTool,
  delegateTaskTool,
  checkpointManageTool,
];
