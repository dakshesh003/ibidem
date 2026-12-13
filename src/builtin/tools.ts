import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";

// Keep this list short. Everything else is an extension or an MCP server.

const BINARY_HINT =
  "This looks like a binary file (PDF, image, archive...). Convert it to text first with an ingest workflow or extension.";

function looksBinary(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(8000);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } finally {
    closeSync(fd);
  }
}

const read = defineTool<{ path: string; range?: [number, number] }>({
  name: "read",
  description:
    "Read a UTF-8 text file. Optional range [first, last] gives 1-based inclusive line numbers. Large files need a range.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      range: { type: "array", items: { type: "integer", minimum: 1 }, minItems: 2, maxItems: 2 },
    },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path, access: "read" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    const st = statSync(abs);
    if (!st.isFile()) throw new Error(`not a regular file: ${a.path}`);
    if (!a.range && st.size > ctx.config.limits.max_read_bytes)
      throw new Error(`file is ${st.size} bytes; pass a range to read part of it`);
    if (looksBinary(abs)) throw new Error(BINARY_HINT);
    const text = readFileSync(abs, "utf8");
    if (!a.range) return text;
    const [first, last] = a.range;
    if (last < first) throw new Error("range must be [first, last] with last >= first");
    const lines = text.split("\n");
    const slice = lines.slice(first - 1, last).join("\n");
    return `[lines ${first}-${Math.min(last, lines.length)} of ${lines.length}]\n${slice}`;
  },
});

const write = defineTool<{ path: string; content: string }>({
  name: "write",
  description:
    "Create or overwrite a text file. Parent folders are created. Prefer edit for small changes.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", minLength: 1 }, content: { type: "string" } },
    required: ["path", "content"],
    additionalProperties: false,
  },
  permission: "write",
  paths: (a) => [{ path: a.path, access: "write" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    mkdirSync(dirname(abs), { recursive: true });
    // Write-then-rename so a crash never leaves a half-written research file.
    const tmp = `${abs}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, a.content, "utf8");
    renameSync(tmp, abs);
    return `Wrote ${Buffer.byteLength(a.content)} bytes to ${a.path}`;
  },
});

const edit = defineTool<{ path: string; old: string; new: string }>({
  name: "edit",
  description:
    "Replace exactly one occurrence of `old` with `new` in a file. Fails if `old` is missing or appears more than once; include more surrounding text to make it unique.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      old: { type: "string", minLength: 1 },
      new: { type: "string" },
    },
    required: ["path", "old", "new"],
    additionalProperties: false,
  },
  permission: "write",
  paths: (a) => [{ path: a.path, access: "write" }],
  async run(a, ctx) {
    const abs = resolve(ctx.cwd, a.path);
    const text = readFileSync(abs, "utf8");
    const count = text.split(a.old).length - 1;
    if (count === 0)
      throw new Error("`old` text not found (it must match exactly, including whitespace)");
    if (count > 1)
      throw new Error(
        `\`old\` text appears ${count} times; add surrounding context to make it unique`,
      );
    const tmp = `${abs}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    // split/join instead of String.replace so "$&" in `new` is not treated as a pattern.
    writeFileSync(tmp, text.split(a.old).join(a.new), "utf8");
    renameSync(tmp, abs);
    return `Edited ${a.path}`;
  },
});

const bash = defineTool<{ cmd: string; timeout?: number }>({
  name: "bash",
  description:
    "Run a shell command in the sandbox (working directory = project). Output is captured and truncated. `timeout` is in seconds.",
  parameters: {
    type: "object",
    properties: {
      cmd: { type: "string", minLength: 1 },
      timeout: { type: "number", exclusiveMinimum: 0 },
    },
    required: ["cmd"],
    additionalProperties: false,
  },
  permission: "bash",
  async run(a, ctx) {
    const { default_timeout_seconds: def, max_timeout_seconds: max } = ctx.config.sandbox;
    const seconds = Math.min(a.timeout ?? def, max);
    const r = await ctx.sandbox.exec(a.cmd, { timeoutMs: seconds * 1000 });
    const head = r.timedOut ? `TIMED OUT after ${seconds}s` : `exit code: ${r.exitCode ?? "none"}`;
    return `${head}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
  },
});

export const builtinTools: Tool[] = [read, write, edit, bash];
