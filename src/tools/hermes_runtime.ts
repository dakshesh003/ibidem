import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { cpus, freemem, platform, totalmem } from "node:os";
import { join } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";
import { bgProcessManager, runProcess, safeEnv } from "../sandbox/proc.js";
import { shQuote } from "./shared.js";

const MAX_HTTP_TEXT_BYTES = 2 * 1024 * 1024;

async function readResponseTextCapped(
  res: Response,
  maxBytes = MAX_HTTP_TEXT_BYTES,
): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader() as {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const executeCodeTool = defineTool<{
  language: "python" | "javascript";
  code: string;
  timeout?: number;
}>({
  name: "execute_code",
  description:
    "Execute a Python or Node.js script directly in the sandbox without shell-quoting issues. Temporary script is deleted after execution.",
  parameters: {
    type: "object",
    properties: {
      language: { type: "string", enum: ["python", "javascript"] },
      code: { type: "string", minLength: 1 },
      timeout: { type: "number", exclusiveMinimum: 0 },
    },
    required: ["language", "code"],
    additionalProperties: false,
  },
  permission: "bash",
  async run(a, ctx) {
    const ext = a.language === "python" ? "py" : "mjs";
    const tmpName = `.ibidem_exec_${process.pid}_${Date.now()}_${randomBytes(4).toString("hex")}.${ext}`;
    const tmpPath = join(ctx.cwd, tmpName);
    const { default_timeout_seconds: def, max_timeout_seconds: max } = ctx.config.sandbox;
    const sec = Math.min(a.timeout ?? def, max);
    writeFileSync(tmpPath, a.code, "utf8");
    const t0 = Date.now();
    try {
      const runner = a.language === "python" ? "python3" : "node";
      const r = await ctx.sandbox.exec(`${runner} ${shQuote(tmpName)}`, {
        timeoutMs: sec * 1000,
      });
      const dt = ((Date.now() - t0) / 1000).toFixed(2);
      const head = r.timedOut
        ? `TIMED OUT after ${sec}s`
        : `exit code: ${r.exitCode ?? "none"} (${dt}s)`;
      return `${head}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`;
    } finally {
      if (existsSync(tmpPath)) {
        try {
          unlinkSync(tmpPath);
        } catch {
          /* ignore */
        }
      }
    }
  },
});

export const processManageTool = defineTool<{
  action: "start" | "list" | "status" | "send_input" | "kill";
  cmd?: string;
  id?: string;
  input?: string;
  tail_lines?: number;
}>({
  name: "process_manage",
  description:
    "Start and manage long-running background processes (dev servers, builds, training jobs): start, list, status, send_input, or kill.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["start", "list", "status", "send_input", "kill"] },
      cmd: { type: "string" },
      id: { type: "string" },
      input: { type: "string" },
      tail_lines: { type: "integer", minimum: 1, maximum: 500 },
    },
    required: ["action"],
    additionalProperties: false,
  },
  permission: "bash",
  async run(a, ctx) {
    if (a.action === "list") {
      const jobs = bgProcessManager.list();
      return jobs.length ? JSON.stringify(jobs, null, 2) : "No background jobs.";
    }
    if (a.action === "start") {
      if (ctx.config.sandbox.backend !== "local") {
        throw new Error(
          `process_manage start requires sandbox.backend = "local" (current: "${ctx.config.sandbox.backend}").`,
        );
      }
      if (!a.cmd) throw new Error("cmd is required for action=start");
      const info = bgProcessManager.start(a.cmd, ctx.cwd);
      return JSON.stringify(info, null, 2);
    }
    if (!a.id) throw new Error(`id is required for action=${a.action}`);
    if (a.action === "status") {
      return JSON.stringify(bgProcessManager.status(a.id, a.tail_lines ?? 60), null, 2);
    }
    if (a.action === "send_input") {
      if (a.input === undefined) throw new Error("input is required for action=send_input");
      bgProcessManager.sendInput(a.id, a.input);
      return `Delivered input to ${a.id}.`;
    }
    return JSON.stringify(bgProcessManager.kill(a.id), null, 2);
  },
});

export const gitInspectTool = defineTool<{
  action: "status" | "diff" | "log" | "show" | "branch" | "blame";
  ref?: string;
  path?: string;
  limit?: number;
}>({
  name: "git_inspect",
  description:
    "Read-only structured Git inspection (status, diff, log, show, branch, blame) without invoking an interactive shell.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["status", "diff", "log", "show", "branch", "blame"] },
      ref: { type: "string" },
      path: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    required: ["action"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => (a.path ? [{ path: a.path, access: "read" }] : []),
  async run(a, ctx) {
    if (a.ref?.startsWith("-")) throw new Error("ref cannot start with '-'");
    if (a.path?.startsWith("-")) throw new Error("path cannot start with '-'");
    const args: string[] = [];
    const lim = String(a.limit ?? 15);
    switch (a.action) {
      case "status":
        args.push("status", "--short", "--branch");
        break;
      case "branch":
        args.push("branch", "-vv");
        break;
      case "log":
        args.push("log", `--max-count=${lim}`, "--oneline", "--decorate");
        if (a.ref) args.push(a.ref);
        break;
      case "diff":
        args.push("diff");
        if (a.ref) args.push(a.ref);
        break;
      case "show":
        args.push("show", "--stat", a.ref ?? "HEAD");
        break;
      case "blame":
        if (!a.path) throw new Error("path is required for action=blame");
        args.push("blame", "-L", `1,${lim}`);
        break;
    }
    if (a.path) args.push("--", a.path);
    const r = await runProcess("git", ["-c", "core.fsmonitor=false", ...args], {
      cwd: ctx.cwd,
      env: safeEnv(ctx.cwd),
      timeoutMs: 10_000,
    });
    if (r.exitCode !== 0 && !r.stdout) {
      throw new Error(r.stderr.trim() || `git ${a.action} failed with exit ${r.exitCode}`);
    }
    return (r.stdout || r.stderr || "(no output)").trim();
  },
});

export const sandboxEnvTool = defineTool<Record<string, never>>({
  name: "sandbox_env",
  description:
    "Inspect available runtimes (python3, node, rg, git, lean, pdflatex, duckdb, semgrep, docker), CPU/memory, and sandbox backend health.",
  parameters: {
    type: "object",
    properties: {},
    additionalProperties: false,
  },
  permission: "read",
  async run(_a, ctx) {
    const bins = [
      "python3",
      "node",
      "rg",
      "git",
      "lean",
      "pdflatex",
      "duckdb",
      "semgrep",
      "docker",
    ];
    const env = safeEnv(ctx.cwd);
    const checks = await Promise.all(
      bins.map(async (b) => {
        const r = await runProcess("which", [b], {
          cwd: ctx.cwd,
          env,
          timeoutMs: 2500,
        });
        return [b, r.exitCode === 0 ? r.stdout.trim() : null] as const;
      }),
    );
    let dockerDaemonOk: boolean | null = null;
    if (ctx.config.sandbox.backend === "docker") {
      const info = await runProcess("docker", ["info"], {
        cwd: ctx.cwd,
        env: { PATH: process.env.PATH, HOME: process.env.HOME },
        timeoutMs: 3000,
      });
      dockerDaemonOk = info.exitCode === 0;
    }
    return JSON.stringify(
      {
        platform: platform(),
        cpus: cpus().length,
        free_mem_mb: Math.round(freemem() / 1_048_576),
        total_mem_mb: Math.round(totalmem() / 1_048_576),
        sandbox_backend: ctx.config.sandbox.backend,
        ...(dockerDaemonOk !== null
          ? {
              docker_daemon_reachable: dockerDaemonOk,
              ...(dockerDaemonOk
                ? {}
                : {
                    hint: "Docker unreachable; run with --set sandbox.backend=local for local exec.",
                  }),
            }
          : {}),
        binaries: Object.fromEntries(checks),
      },
      null,
      2,
    );
  },
});

export const webSearchTool = defineTool<{
  query: string;
  limit?: number;
  source?: "auto" | "ddg" | "wikipedia";
}>({
  name: "web_search",
  description:
    "Search the web via DuckDuckGo HTML or Wikipedia OpenSearch and return structured titles, URLs, and snippets.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1 },
      limit: { type: "integer", minimum: 1, maximum: 20 },
      source: { type: "string", enum: ["auto", "ddg", "wikipedia"] },
    },
    required: ["query"],
    additionalProperties: false,
  },
  permission: "network",
  async run(a) {
    const limit = a.limit ?? 8;
    const source = a.source ?? "auto";
    if (source === "ddg" || source === "auto") {
      try {
        const res = await fetch(
          `https://html.duckduckgo.com/html/?q=${encodeURIComponent(a.query)}`,
          {
            headers: { "user-agent": "Mozilla/5.0 (compatible; ibidem-agent/0.1)" },
            signal: AbortSignal.timeout(12_000),
          },
        );
        if (res.ok) {
          const html = await readResponseTextCapped(res);
          const results: Array<{ title: string; url: string; snippet: string }> = [];
          const rx = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
          let m: RegExpExecArray | null;
          while ((m = rx.exec(html)) && results.length < limit) {
            const rawUrl = m[1] ?? "";
            const title = stripHtmlTags(m[2] ?? "");
            const after = html.slice(m.index, m.index + 900);
            const snipM = /class="result__snippet"[^>]*>([\s\S]*?)<\/a>/i.exec(after);
            const snippet = stripHtmlTags(snipM?.[1] ?? "");
            let decodedUrl = rawUrl;
            if (rawUrl.includes("uddg=")) {
              const enc = rawUrl.split("uddg=")[1]?.split("&")[0];
              if (enc) {
                try {
                  decodedUrl = decodeURIComponent(enc);
                } catch {
                  decodedUrl = enc;
                }
              }
            }
            if (title && decodedUrl) results.push({ title, url: decodedUrl, snippet });
          }
          if (results.length > 0) {
            return JSON.stringify({ source: "duckduckgo", query: a.query, results }, null, 2);
          }
        }
      } catch {
        if (source === "ddg") throw new Error("DuckDuckGo search failed");
      }
    }

    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(a.query)}&limit=${limit}&format=json`;
    const wRes = await fetch(wikiUrl, {
      headers: { "user-agent": "ibidem-agent/0.1" },
      signal: AbortSignal.timeout(12_000),
    });
    if (!wRes.ok) throw new Error(`Web search failed: HTTP ${wRes.status}`);
    const data = (await wRes.json()) as [string, string[], string[], string[]];
    const titles = data[1] ?? [];
    const snippets = data[2] ?? [];
    const urls = data[3] ?? [];
    const results = titles.map((title, idx) => ({
      title,
      url: urls[idx] ?? "",
      snippet: snippets[idx] ?? "",
    }));
    return JSON.stringify({ source: "wikipedia", query: a.query, results }, null, 2);
  },
});

export const webExtractTool = defineTool<{
  url: string;
  max_chars?: number;
  include_links?: boolean;
}>({
  name: "web_extract",
  description:
    "Fetch a webpage or JSON endpoint over HTTP(S) and extract clean readable text and optional hyperlinks.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 8 },
      max_chars: { type: "integer", minimum: 200, maximum: 50000 },
      include_links: { type: "boolean" },
    },
    required: ["url"],
    additionalProperties: false,
  },
  permission: "network",
  async run(a) {
    if (!/^https?:\/\//i.test(a.url)) throw new Error("url must start with http:// or https://");
    const res = await fetch(a.url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; ibidem-agent/0.1)" },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${a.url}`);
    const ct = res.headers.get("content-type") ?? "";
    const raw = await readResponseTextCapped(res);
    const max = a.max_chars ?? 12_000;
    if (ct.includes("application/json")) {
      return raw.slice(0, max);
    }
    const text = stripHtmlTags(raw).slice(0, max);
    if (!a.include_links) return text;
    const links: string[] = [];
    const lrx = /href="(https?:\/\/[^"]{8,200})"/gi;
    let m: RegExpExecArray | null;
    while ((m = lrx.exec(raw)) && links.length < 25) {
      if (!links.includes(m[1]!)) links.push(m[1]!);
    }
    return `${text}\n\n--- Links (${links.length}) ---\n${links.join("\n")}`;
  },
});

export const httpRequestTool = defineTool<{
  url: string;
  method?: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  timeout_seconds?: number;
}>({
  name: "http_request",
  description:
    "Perform a structured HTTP REST/API request and return status, headers, and body preview.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", minLength: 8 },
      method: { type: "string", enum: ["GET", "POST", "PUT", "DELETE", "HEAD"] },
      headers: { type: "object", additionalProperties: { type: "string" } },
      body: { type: "string" },
      timeout_seconds: { type: "number", minimum: 1, maximum: 60 },
    },
    required: ["url"],
    additionalProperties: false,
  },
  permission: "network",
  async run(a) {
    if (!/^https?:\/\//i.test(a.url)) throw new Error("url must start with http:// or https://");
    const res = await fetch(a.url, {
      method: a.method ?? "GET",
      ...(a.headers ? { headers: a.headers } : {}),
      ...(a.body !== undefined ? { body: a.body } : {}),
      signal: AbortSignal.timeout((a.timeout_seconds ?? 15) * 1000),
    });
    const text = a.method === "HEAD" ? "" : await readResponseTextCapped(res);
    const hdrs: Record<string, string> = {};
    for (const k of ["content-type", "content-length", "location", "etag"]) {
      const val = res.headers.get(k);
      if (val) hdrs[k] = val;
    }
    return JSON.stringify(
      {
        status: res.status,
        ok: res.ok,
        headers: hdrs,
        body: text.slice(0, 12_000),
      },
      null,
      2,
    );
  },
});

export const hermesRuntimeTools: Tool[] = [
  executeCodeTool,
  processManageTool,
  gitInspectTool,
  sandboxEnvTool,
  webSearchTool,
  webExtractTool,
  httpRequestTool,
];
