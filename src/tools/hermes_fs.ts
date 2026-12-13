import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";
import { runProcess, safeEnv } from "../sandbox/proc.js";
import { walkProjectFiles } from "./shared.js";

function globToRegex(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "__DOUBLESTAR_SLASH__")
    .replace(/\*\*/g, "__DOUBLESTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/__DOUBLESTAR_SLASH__/g, "(?:.*/)?")
    .replace(/__DOUBLESTAR__/g, ".*");
  // All special regex characters were escaped above before re-expanding glob tokens.
  // eslint-disable-next-line security/detect-non-literal-regexp
  return new RegExp(`^${esc}$`);
}

function compileUserRegex(pattern: string, flags: string): RegExp {
  if (pattern.length > 500) {
    throw new Error("pattern exceeds maximum length of 500 characters");
  }
  try {
    // User-requested search regex bounded by length check; used only for line-by-line matching.
    // eslint-disable-next-line security/detect-non-literal-regexp
    return new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(`invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function readTextFileGuarded(abs: string, rel: string, maxBytes: number): string {
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`not a regular file: ${rel}`);
  if (st.size > maxBytes) {
    throw new Error(`file "${rel}" is ${st.size} bytes (exceeds limit ${maxBytes})`);
  }
  return readFileSync(abs, "utf8");
}

function normalizeWs(line: string): string {
  return line.replace(/\s+/g, " ").trim();
}

function applyFuzzyReplace(text: string, oldBlock: string, newBlock: string): string {
  const exactCount = text.split(oldBlock).length - 1;
  if (exactCount === 1) return text.split(oldBlock).join(newBlock);
  if (exactCount > 1) {
    throw new Error(`old block matches ${exactCount} times; provide more surrounding lines`);
  }
  const srcLines = text.split("\n");
  const oldLines = oldBlock.split("\n");
  if (oldLines.length === 0) throw new Error("old block cannot be empty");
  const hits: number[] = [];
  for (let i = 0; i <= srcLines.length - oldLines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (normalizeWs(srcLines[i + j] ?? "") !== normalizeWs(oldLines[j] ?? "")) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (hits.length === 0) throw new Error("old block not found (exact or whitespace-normalized)");
  if (hits.length > 1) {
    throw new Error(`whitespace-normalized old block matched ${hits.length} regions; add context`);
  }
  const start = hits[0]!;
  const indentMatch = /^(\s*)/.exec(srcLines[start] ?? "");
  const origIndent = indentMatch?.[1] ?? "";
  const oldFirstIndent = /^(\s*)/.exec(oldLines[0] ?? "")?.[1] ?? "";
  const patched = newBlock.split("\n").map((ln, idx) => {
    if (idx === 0 && origIndent && oldFirstIndent !== origIndent && !ln.startsWith(origIndent)) {
      return origIndent + ln.trimStart();
    }
    return ln;
  });
  return [...srcLines.slice(0, start), ...patched, ...srcLines.slice(start + oldLines.length)].join(
    "\n",
  );
}

export const patchTool = defineTool<{
  path: string;
  edits: Array<{ old: string; new: string }>;
}>({
  name: "patch",
  description:
    "Apply one or more search-and-replace hunks to a file atomically with whitespace-tolerant fuzzy matching.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      edits: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            old: { type: "string", minLength: 1 },
            new: { type: "string" },
          },
          required: ["old", "new"],
          additionalProperties: false,
        },
      },
    },
    required: ["path", "edits"],
    additionalProperties: false,
  },
  permission: "write",
  paths: (a) => [{ path: a.path, access: "write" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    let content = readTextFileGuarded(abs, a.path, ctx.config.limits.max_read_bytes);
    for (const h of a.edits) {
      content = applyFuzzyReplace(content, h.old, h.new);
    }
    const tmp = `${abs}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, abs);
    return `Patched ${a.path} (${a.edits.length} hunk${a.edits.length === 1 ? "" : "s"}).`;
  },
});

export const searchFilesTool = defineTool<{
  pattern: string;
  path?: string;
  glob?: string;
  case_insensitive?: boolean;
  context_lines?: number;
  max_results?: number;
}>({
  name: "search_files",
  description:
    "Fast regex search across workspace files (uses ripgrep when installed, native fallback otherwise).",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", minLength: 1 },
      path: { type: "string" },
      glob: { type: "string" },
      case_insensitive: { type: "boolean" },
      context_lines: { type: "integer", minimum: 0, maximum: 6 },
      max_results: { type: "integer", minimum: 1, maximum: 200 },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path ?? ".", access: "read" }],
  async run(a, ctx) {
    const target = a.path ? resolve(ctx.cwd, a.path) : ctx.cwd;
    const cap = a.max_results ?? 60;
    const rgArgs = ["-n", "--no-heading", "--color", "never"];
    if (a.case_insensitive) rgArgs.push("-i");
    if (a.context_lines) rgArgs.push("-C", String(a.context_lines));
    if (a.glob) rgArgs.push(`--glob=${a.glob}`);
    rgArgs.push("-H", "-m", String(cap), "-e", a.pattern, "--", target);

    const rg = await runProcess("rg", rgArgs, {
      cwd: ctx.cwd,
      env: safeEnv(ctx.cwd),
      timeoutMs: 10_000,
    });
    if (rg.exitCode === 0 || rg.exitCode === 1) {
      const lines = rg.stdout.trim().split("\n").filter(Boolean);
      if (!lines.length) return `No matches for /${a.pattern}/`;
      const relLines = lines
        .slice(0, cap)
        .map((ln) => (ln.startsWith(`${ctx.cwd}/`) ? ln.slice(ctx.cwd.length + 1) : ln));
      return `Matches (${Math.min(lines.length, cap)} lines shown):\n${relLines.join("\n")}`;
    }

    const flags = a.case_insensitive ? "i" : "";
    const rx = compileUserRegex(a.pattern, flags);
    const globRx = a.glob ? globToRegex(a.glob) : null;
    const st = statSync(target);
    const isSingleFile = st.isFile();
    if (!isSingleFile && !st.isDirectory()) {
      throw new Error(`not a file or directory: ${a.path ?? "."}`);
    }
    const files = isSingleFile ? [""] : walkProjectFiles(target, { maxFiles: 800 });
    const hits: string[] = [];
    for (const rel of files) {
      const fullPath = isSingleFile ? target : join(target, rel);
      const shownRel = relative(ctx.cwd, fullPath) || basename(fullPath);
      if (
        globRx &&
        !globRx.test(shownRel) &&
        (a.glob?.includes("/") || !globRx.test(basename(shownRel)))
      ) {
        continue;
      }
      let text: string;
      try {
        if (statSync(fullPath).size > ctx.config.limits.max_read_bytes) continue;
        text = readFileSync(fullPath, "utf8");
      } catch {
        continue;
      }
      if (text.includes("\0")) continue;
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (rx.test(lines[i]!)) {
          hits.push(`${shownRel}:${i + 1}:${lines[i]!.trim().slice(0, 160)}`);
          if (hits.length >= cap) break;
        }
      }
      if (hits.length >= cap) break;
    }
    return hits.length
      ? `Matches (${hits.length}):\n${hits.join("\n")}`
      : `No matches for /${a.pattern}/`;
  },
});

export const globFilesTool = defineTool<{
  pattern: string;
  path?: string;
  sort_by?: "name" | "mtime";
  max_results?: number;
}>({
  name: "glob_files",
  description:
    "Find file paths matching a glob pattern (e.g. '**/*.ts', 'src/*.py'), skipping .git/node_modules.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", minLength: 1 },
      path: { type: "string" },
      sort_by: { type: "string", enum: ["name", "mtime"] },
      max_results: { type: "integer", minimum: 1, maximum: 500 },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path ?? ".", access: "read" }],
  async run(a, ctx) {
    const root = a.path ? resolve(ctx.cwd, a.path) : ctx.cwd;
    const cleanGlob = a.pattern.startsWith("./") ? a.pattern.slice(2) : a.pattern;
    const rx = globToRegex(cleanGlob);
    const files = walkProjectFiles(root, { maxFiles: 2000 }).filter(
      (f) => rx.test(f) || (!cleanGlob.includes("/") && rx.test(basename(f))),
    );
    if (a.sort_by === "mtime") {
      files.sort((x, y) => {
        const mx = statSync(join(root, x)).mtimeMs;
        const my = statSync(join(root, y)).mtimeMs;
        return my - mx;
      });
    } else {
      files.sort();
    }
    const capped = files.slice(0, a.max_results ?? 150);
    return capped.length ? capped.join("\n") : `No files matched "${a.pattern}".`;
  },
});

export const listDirTool = defineTool<{
  path?: string;
  depth?: number;
  show_hidden?: boolean;
  max_entries?: number;
}>({
  name: "list_dir",
  description: "Inspect directory contents and tree structure with file sizes and types.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      depth: { type: "integer", minimum: 1, maximum: 4 },
      show_hidden: { type: "boolean" },
      max_entries: { type: "integer", minimum: 1, maximum: 400 },
    },
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path ?? ".", access: "read" }],
  async run(a, ctx) {
    const root = a.path ? resolve(ctx.cwd, a.path) : ctx.cwd;
    if (!existsSync(root)) throw new Error(`Directory not found: ${a.path ?? "."}`);
    const maxDepth = a.depth ?? 2;
    const maxEntries = a.max_entries ?? 200;
    const out: string[] = [];
    const walk = (dir: string, level: number, prefix: string): void => {
      if (out.length >= maxEntries || level > maxDepth) return;
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => (a.show_hidden ? true : !e.name.startsWith(".")))
        .filter((e) => e.name !== "node_modules" && e.name !== ".git")
        .sort(
          (x, y) =>
            Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name),
        );
      for (const ent of entries) {
        if (out.length >= maxEntries) break;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) {
          out.push(`${prefix}${ent.name}/`);
          walk(full, level + 1, `${prefix}  `);
        } else {
          let sz = "";
          try {
            sz = ` (${statSync(full).size} B)`;
          } catch {
            /* ignore */
          }
          out.push(`${prefix}${ent.name}${sz}`);
        }
      }
    };
    walk(root, 1, "");
    return out.length ? out.join("\n") : "(empty directory)";
  },
});

export const fileInfoTool = defineTool<{ path: string }>({
  name: "file_info",
  description: "Return size, line count, SHA-256 prefix, mtime, and encoding check for a file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", minLength: 1 } },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path, access: "read" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    const st = statSync(abs);
    if (!st.isFile())
      return JSON.stringify({ path: a.path, directory: st.isDirectory(), size: st.size }, null, 2);
    if (st.size > ctx.config.limits.max_read_bytes) {
      throw new Error(
        `file "${a.path}" is ${st.size} bytes (exceeds limit ${ctx.config.limits.max_read_bytes})`,
      );
    }
    const buf = readFileSync(abs);
    const binary = buf.subarray(0, 8000).includes(0);
    const lines = binary ? null : buf.toString("utf8").split("\n").length;
    const sha256 = createHash("sha256").update(buf).digest("hex").slice(0, 16);
    return JSON.stringify(
      {
        path: a.path,
        bytes: st.size,
        lines,
        binary,
        sha256_prefix: sha256,
        modified: st.mtime.toISOString(),
      },
      null,
      2,
    );
  },
});

export const headTailTool = defineTool<{
  path: string;
  mode?: "head" | "tail";
  lines?: number;
}>({
  name: "head_tail",
  description:
    "Quickly inspect the first or last N lines of a large file or log without reading all of it.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      mode: { type: "string", enum: ["head", "tail"] },
      lines: { type: "integer", minimum: 1, maximum: 500 },
    },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path, access: "read" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    const text = readTextFileGuarded(abs, a.path, ctx.config.limits.max_read_bytes);
    const all = text.split("\n");
    const n = a.lines ?? 50;
    const mode = a.mode ?? "head";
    const slice = mode === "tail" ? all.slice(-n) : all.slice(0, n);
    return `[${mode} ${slice.length} of ${all.length} lines · ${a.path}]\n${slice.join("\n")}`;
  },
});

function walkJsonPath(root: unknown, query: string): unknown {
  if (!query || query === ".") return root;
  const tokens = query
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  let cur: unknown = root;
  for (const tok of tokens) {
    if (Array.isArray(cur)) {
      const idx = Number(tok);
      if (!Number.isInteger(idx)) return undefined;
      cur = cur[idx];
    } else if (cur !== null && typeof cur === "object" && Object.hasOwn(cur, tok)) {
      cur = (cur as Record<string, unknown>)[tok];
    } else {
      return undefined;
    }
  }
  return cur;
}

export const jsonJqTool = defineTool<{
  path: string;
  query?: string;
  keys_only?: boolean;
  limit?: number;
}>({
  name: "json_jq",
  description:
    "Query local JSON or JSONL files by dot/index path, list top keys, or sample records.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      query: { type: "string" },
      keys_only: { type: "boolean" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path, access: "read" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    const raw = readTextFileGuarded(abs, a.path, ctx.config.limits.max_read_bytes).trim();
    const limit = a.limit ?? 25;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const rows = raw
        .split("\n")
        .filter(Boolean)
        .slice(0, limit)
        .map((ln) => JSON.parse(ln) as unknown);
      parsed = rows;
    }
    const target = a.query ? walkJsonPath(parsed, a.query) : parsed;
    if (a.keys_only && target && typeof target === "object" && !Array.isArray(target)) {
      return JSON.stringify(Object.keys(target), null, 2);
    }
    if (Array.isArray(target)) {
      return JSON.stringify(
        { total_items: target.length, sample: target.slice(0, limit) },
        null,
        2,
      );
    }
    return JSON.stringify(target ?? null, null, 2);
  },
});

export const hermesFsTools: Tool[] = [
  patchTool,
  searchFilesTool,
  globFilesTool,
  listDirTool,
  fileInfoTool,
  headTailTool,
  jsonJqTool,
];
