import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Config } from "../core/config.js";
import { defineTool, type Tool, type ToolRegistry } from "../core/tools.js";

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpConnection {
  serverName: string;
  transport: "stdio" | "http";
  listTools(): Promise<McpToolDef[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Strip sensitive API keys/tokens before spawning an untrusted or external MCP subprocess. */
export function scrubbedMcpEnv(
  env: NodeJS.ProcessEnv = process.env,
  secretEnvName?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k === secretEnvName) continue;
    if (/(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)$/i.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function formatCallResult(res: unknown): string {
  if (!isObj(res)) return typeof res === "string" ? res : JSON.stringify(res ?? "");
  const content = res.content;
  if (Array.isArray(content)) {
    const parts = content.map((c) => {
      if (isObj(c) && typeof c.text === "string") return c.text;
      return JSON.stringify(c);
    });
    const text = parts.join("\n");
    if (res.isError === true) throw new Error(text || "MCP tool returned an error");
    return text;
  }
  return JSON.stringify(res);
}

export async function connectStdioMcp(
  serverName: string,
  command: string,
  args: string[] = [],
  opts: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<McpConnection> {
  const child: ChildProcessWithoutNullStreams = spawn(command, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: opts.env ?? scrubbedMcpEnv(),
  });
  let nextId = 1;
  let buf = "";
  let stderrTail = "";
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  const timeoutMs = opts.timeoutMs ?? 15_000;

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1000);
  });
  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isObj(msg) || typeof msg.id !== "number") continue;
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (isObj(msg.error)) {
        const errMsg =
          typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
        p.reject(new Error(errMsg));
      } else {
        p.resolve(msg.result);
      }
    }
  });
  child.on("exit", (code) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new Error(`MCP server "${serverName}" exited (${code ?? "signal"}): ${stderrTail}`));
    }
  });

  const rpc = (method: string, params?: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${serverName}.${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "ibidem", version: "0.1.0" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  return {
    serverName,
    transport: "stdio",
    async listTools() {
      const res = await rpc("tools/list", {});
      return isObj(res) && Array.isArray(res.tools) ? (res.tools as McpToolDef[]) : [];
    },
    async callTool(name, toolArgs) {
      const res = await rpc("tools/call", { name, arguments: toolArgs });
      return formatCallResult(res);
    },
    async close() {
      for (const [, p] of pending) clearTimeout(p.timer);
      pending.clear();
      if (!child.killed) child.kill("SIGTERM");
    },
  };
}

function parseSseJsonRpc(text: string, expectedId: number): unknown {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const msg = JSON.parse(payload) as unknown;
      if (isObj(msg) && msg.id === expectedId) return msg;
    } catch {
      /* ignore partial line */
    }
  }
  return undefined;
}

export async function connectHttpMcp(
  serverName: string,
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; fetchFn?: typeof fetch } = {},
): Promise<McpConnection> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  let nextId = 1;
  let sessionId: string | undefined;

  const rpc = async (method: string, params?: unknown, notify = false): Promise<unknown> => {
    const id = notify ? undefined : nextId++;
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...opts.headers,
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const res = await fetchFn(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        ...(id !== undefined ? { id } : {}),
        method,
        ...(params !== undefined ? { params } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    if (!res.ok) throw new Error(`MCP HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    if (notify) return undefined;
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    const msg = ct.includes("text/event-stream")
      ? parseSseJsonRpc(text, id!)
      : (JSON.parse(text) as unknown);
    if (!isObj(msg)) throw new Error(`Invalid MCP HTTP response from ${serverName}`);
    if (isObj(msg.error)) {
      const errMsg =
        typeof msg.error.message === "string" ? msg.error.message : JSON.stringify(msg.error);
      throw new Error(errMsg);
    }
    return msg.result;
  };

  await rpc("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "ibidem", version: "0.1.0" },
  });
  await rpc("notifications/initialized", undefined, true).catch(() => undefined);

  return {
    serverName,
    transport: "http",
    async listTools() {
      const res = await rpc("tools/list", {});
      return isObj(res) && Array.isArray(res.tools) ? (res.tools as McpToolDef[]) : [];
    },
    async callTool(name, toolArgs) {
      const res = await rpc("tools/call", { name, arguments: toolArgs });
      return formatCallResult(res);
    },
    async close() {
      /* stateless HTTP */
    },
  };
}

export function mcpToolToIbidemTool(conn: McpConnection, def: McpToolDef): Tool {
  const fullName = `${conn.serverName}.${def.name}`;
  return defineTool<Record<string, unknown>>({
    name: fullName,
    description: def.description || `MCP tool ${fullName}`,
    parameters: def.inputSchema ?? { type: "object", properties: {} },
    permission: conn.transport === "http" ? "network" : "bash",
    async run(args) {
      return await conn.callTool(def.name, args);
    },
  });
}

export async function connectConfiguredMcpServers(
  config: Config,
  registry: ToolRegistry,
): Promise<{ connected: string[]; errors: string[]; closeAll: () => Promise<void> }> {
  if (!config.mcp.enabled) {
    return { connected: [], errors: [], closeAll: async () => undefined };
  }
  const conns: McpConnection[] = [];
  const connected: string[] = [];
  const errors: string[] = [];
  const env = scrubbedMcpEnv(process.env, config.model.api_key_env);

  for (const [name, srv] of Object.entries(config.mcp.servers)) {
    try {
      const timeoutMs = (srv.timeout_seconds ?? 20) * 1000;
      const conn =
        srv.transport === "stdio"
          ? await connectStdioMcp(name, srv.command ?? "", srv.args ?? [], { env, timeoutMs })
          : await connectHttpMcp(name, srv.url ?? "", {
              ...(srv.headers ? { headers: srv.headers } : {}),
              timeoutMs,
            });
      conns.push(conn);
      const defs = await conn.listTools();
      for (const def of defs) registry.register(mcpToolToIbidemTool(conn, def));
      connected.push(`${name} (${defs.length} tools)`);
    } catch (e) {
      errors.push(`${name}: ${(e as Error).message}`);
    }
  }
  return {
    connected,
    errors,
    async closeAll() {
      await Promise.all(conns.map((c) => c.close()));
    },
  };
}
