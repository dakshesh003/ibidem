import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";
import { runProcess, safeEnv } from "../sandbox/proc.js";

const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "__pycache__", ".venv"]);

function extractSymbols(ext: string, lines: string[]): string[] {
  const out: string[] = [];
  const patterns: Array<[RegExp, string]> =
    ext === ".md" || ext === ".markdown"
      ? [[/^(#{1,4}) +(\S.*)$/, "heading"]]
      : ext === ".py"
        ? [
            [/^[ \t]*def +([A-Za-z_]\w*)\(/, "fn"],
            [/^[ \t]*async def +([A-Za-z_]\w*)\(/, "fn"],
            [/^[ \t]*class +([A-Za-z_]\w*)\b/, "class"],
          ]
        : ext === ".lean" || ext === ".v"
          ? [
              [
                /^[ \t]*(theorem|lemma|def|structure|inductive|class|axiom) +([A-Za-z0-9_.']+)/,
                "decl",
              ],
            ]
          : [
              [/^[ \t]*export function +([A-Za-z_$][\w$]*)\(/, "fn"],
              [/^[ \t]*export async function +([A-Za-z_$][\w$]*)\(/, "fn"],
              [/^[ \t]*function +([A-Za-z_$][\w$]*)\(/, "fn"],
              [/^[ \t]*async function +([A-Za-z_$][\w$]*)\(/, "fn"],
              [/^[ \t]*export class +([A-Za-z_$][\w$]*)\b/, "class"],
              [/^[ \t]*class +([A-Za-z_$][\w$]*)\b/, "class"],
              [/^[ \t]*export interface +([A-Za-z_$][\w$]*)\b/, "interface"],
              [/^[ \t]*interface +([A-Za-z_$][\w$]*)\b/, "interface"],
              [/^[ \t]*export type +([A-Za-z_$][\w$]*) *=/, "type"],
              [/^[ \t]*type +([A-Za-z_$][\w$]*) *=/, "type"],
              [/^[ \t]*export const +([A-Za-z_$][\w$]*) *=/, "const"],
            ];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    for (const [rx, kind] of patterns) {
      const m = rx.exec(line);
      if (!m) continue;
      const label = m[2] ? `${m[1]} ${m[2]}` : (m[1] ?? line.trim());
      out.push(`L${i + 1} [${kind}] ${label}`);
      break;
    }
  }
  return out;
}

export const symbolOutlineTool = defineTool<{ path: string; max_items?: number }>({
  name: "symbol_outline",
  description:
    "Extract structural symbols (functions, classes, interfaces, Lean declarations, Markdown headings) with line numbers from a file.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      max_items: { type: "integer", minimum: 1, maximum: 500 },
    },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path, access: "read" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    const lines = readFileSync(abs, "utf8").split("\n");
    const items = extractSymbols(extname(abs).toLowerCase(), lines).slice(0, a.max_items ?? 200);
    return items.length
      ? `${a.path} (${items.length} symbols):\n${items.join("\n")}`
      : `No structural symbols matched in ${a.path} (${lines.length} lines).`;
  },
});

export const diffFilesTool = defineTool<{
  path_a: string;
  path_b?: string;
  context?: number;
}>({
  name: "diff_files",
  description:
    "Compare two files (path_a vs path_b) or diff path_a against git HEAD when path_b is omitted.",
  parameters: {
    type: "object",
    properties: {
      path_a: { type: "string", minLength: 1 },
      path_b: { type: "string", minLength: 1 },
      context: { type: "integer", minimum: 0, maximum: 20 },
    },
    required: ["path_a"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [
    { path: a.path_a, access: "read" },
    ...(a.path_b ? [{ path: a.path_b, access: "read" as const }] : []),
  ],
  async run(a, ctx) {
    const u = a.context ?? 3;
    const args = a.path_b
      ? [
          "diff",
          "--no-index",
          `-U${u}`,
          "--",
          resolve(ctx.cwd, a.path_a),
          resolve(ctx.cwd, a.path_b),
        ]
      : ["diff", `-U${u}`, "HEAD", "--", a.path_a];
    const r = await runProcess("git", args, {
      cwd: ctx.cwd,
      env: safeEnv(ctx.cwd),
      timeoutMs: 10_000,
    });
    if (r.exitCode === 0 && !r.stdout.trim()) return "No differences.";
    return (r.stdout || r.stderr || "No differences.").slice(0, 18000);
  },
});

export const projectTreeTool = defineTool<{
  path?: string;
  max_depth?: number;
  max_entries?: number;
}>({
  name: "project_tree",
  description:
    "Render a bounded directory tree and file-extension summary, skipping node_modules/.git/dist.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string" },
      max_depth: { type: "integer", minimum: 1, maximum: 8 },
      max_entries: { type: "integer", minimum: 10, maximum: 500 },
    },
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path ?? ".", access: "read" }],
  async run(a, ctx) {
    const root = resolve(ctx.cwd, a.path ?? ".");
    const maxDepth = a.max_depth ?? 3;
    const maxEntries = a.max_entries ?? 200;
    const lines: string[] = [];
    const extCounts = new Map<string, number>();

    const walk = (dir: string, depth: number, prefix: string) => {
      if (depth > maxDepth || lines.length >= maxEntries) return;
      const entries = readdirSync(dir, { withFileTypes: true })
        .filter((e) => !IGNORED_DIRS.has(e.name))
        .sort(
          (x, y) =>
            Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name),
        );
      for (const entry of entries) {
        if (lines.length >= maxEntries) break;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          lines.push(`${prefix}${entry.name}/`);
          walk(full, depth + 1, `${prefix}  `);
        } else {
          const st = statSync(full);
          const ext = extname(entry.name) || "(no-ext)";
          extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
          lines.push(`${prefix}${entry.name} (${st.size}B)`);
        }
      }
    };
    walk(root, 1, "");
    const summary = [...extCounts.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 12)
      .map(([ext, n]) => `${ext}:${n}`)
      .join(" ");
    return `Tree of ${relative(ctx.cwd, root) || "."} (${lines.length} shown; ${summary || "empty"}):\n${lines.join("\n")}`;
  },
});

export const mcpInspectTool = defineTool<Record<string, never>>({
  name: "mcp_inspect",
  description: "Inspect configured MCP servers, transport modes, and whether [mcp].enabled is on.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  permission: "read",
  async run(_a, ctx) {
    const servers = Object.entries(ctx.config.mcp.servers).map(([name, s]) => ({
      name,
      transport: s.transport,
      target:
        s.transport === "stdio" ? `${s.command ?? ""} ${(s.args ?? []).join(" ")}`.trim() : s.url,
    }));
    return JSON.stringify({ enabled: ctx.config.mcp.enabled, servers }, null, 2);
  },
});

export const deviceBridgeTool = defineTool<{
  action: "notify" | "open_url" | "clipboard_get";
  title?: string;
  message?: string;
  url?: string;
}>({
  name: "device_bridge",
  description:
    "Termux/Android host OS bridge (termux-notification, termux-open-url, termux-clipboard-get).",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["notify", "open_url", "clipboard_get"] },
      title: { type: "string" },
      message: { type: "string" },
      url: { type: "string" },
    },
    required: ["action"],
    additionalProperties: false,
  },
  permission: "bash",
  async run(a, ctx) {
    if (a.action === "notify") {
      const bin = existsSync("/usr/local/bin/termux-notification")
        ? "/usr/local/bin/termux-notification"
        : "termux-notification";
      const title = a.title ?? "ibidem";
      const content = a.message ?? "Task update";
      const r = await runProcess(bin, ["-t", title, "-c", content, "--priority", "high"], {
        cwd: ctx.cwd,
        env: safeEnv(ctx.cwd),
        timeoutMs: 8000,
      });
      if (r.exitCode !== 0) throw new Error(r.stderr || "termux-notification failed");
      return `Notification dispatched: ${title}`;
    }
    if (a.action === "open_url") {
      if (!a.url || !/^https?:\/\//i.test(a.url)) {
        throw new Error("url must start with http:// or https://");
      }
      const bin = existsSync("/usr/local/bin/termux-open-url")
        ? "/usr/local/bin/termux-open-url"
        : "termux-open-url";
      const r = await runProcess(bin, [a.url], {
        cwd: ctx.cwd,
        env: safeEnv(ctx.cwd),
        timeoutMs: 8000,
      });
      if (r.exitCode !== 0) throw new Error(r.stderr || "termux-open-url failed");
      return `Opened URL: ${a.url}`;
    }
    const r = await runProcess("termux-clipboard-get", [], {
      cwd: ctx.cwd,
      env: safeEnv(ctx.cwd),
      timeoutMs: 8000,
    });
    if (r.exitCode !== 0) throw new Error(r.stderr || "termux-clipboard-get unavailable");
    return r.stdout;
  },
});

export const hermesExtraTools: Tool[] = [
  symbolOutlineTool,
  diffFilesTool,
  projectTreeTool,
  mcpInspectTool,
  deviceBridgeTool,
];
