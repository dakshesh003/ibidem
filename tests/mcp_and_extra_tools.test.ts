import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { createArchiveDispatcher } from "../src/mcp/archive-server.js";
import {
  connectHttpMcp,
  connectStdioMcp,
  mcpToolToIbidemTool,
  scrubbedMcpEnv,
} from "../src/mcp/client.js";
import {
  diffFilesTool,
  mcpInspectTool,
  projectTreeTool,
  symbolOutlineTool,
} from "../src/tools/hermes_extra.js";
import { tmp } from "./helpers.js";

describe("MCP client, archive server, and extra harness tools", () => {
  it("scrubs secrets from child MCP environments", () => {
    const clean = scrubbedMcpEnv(
      { PATH: "/usr/bin", OPENROUTER_API_KEY: "secret", CUSTOM_TOKEN: "tok", HOME: "/tmp" },
      "OPENROUTER_API_KEY",
    );
    expect(clean.PATH).toBe("/usr/bin");
    expect(clean.OPENROUTER_API_KEY).toBeUndefined();
    expect(clean.CUSTOM_TOKEN).toBeUndefined();
  });

  it("connects to a Streamable HTTP MCP server, lists tools, and executes tools/call", async () => {
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        const msg = JSON.parse(raw) as { id?: number; method: string; params?: { name?: string } };
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { capabilities: {} } }));
          return;
        }
        if (msg.method === "tools/list") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.end(
            `data: ${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  { name: "lookup", description: "Lookup item", inputSchema: { type: "object" } },
                ],
              },
            })}\n\n`,
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: `called:${msg.params?.name}` }] },
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const conn = await connectHttpMcp("archive", `http://127.0.0.1:${port}/mcp`);
      const list = await conn.listTools();
      expect(list[0]?.name).toBe("lookup");
      const ibTool = mcpToolToIbidemTool(conn, list[0]!);
      expect(ibTool.name).toBe("archive.lookup");
      expect(ibTool.permission).toBe("network");
      const out = await conn.callTool("lookup", {});
      expect(out).toBe("called:lookup");
      await conn.close();
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("archive MCP server disables network by default and caches when enabled", async () => {
    const off = createArchiveDispatcher({ allowNetwork: false });
    const denied = await off({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "archive_search", arguments: { query: "london fire" } },
    });
    expect((denied?.result as { isError?: boolean }).isError).toBe(true);

    let fetches = 0;
    const on = createArchiveDispatcher({
      allowNetwork: true,
      rateLimitMs: 0,
      fetchFn: async () => {
        fetches++;
        return new Response(JSON.stringify({ response: { docs: [{ identifier: "pepys_1666" }] } }));
      },
    });
    await on({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "archive_search", arguments: { query: "pepys" } },
    });
    const second = await on({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "archive_search", arguments: { query: "pepys" } },
    });
    expect(fetches).toBe(1);
    expect(JSON.stringify(second)).toContain("pepys_1666");

    const cliPath = new URL("../src/cli.ts", import.meta.url).pathname;
    const tsxUrl = import.meta.resolve("tsx");
    const stdioConn = await connectStdioMcp("archive", process.execPath, [
      "--import",
      tsxUrl,
      cliPath,
      "mcp-archive",
    ]);
    try {
      const tools = await stdioConn.listTools();
      expect(tools.map((t) => t.name)).toContain("archive_search");
    } finally {
      await stdioConn.close();
    }
  });

  it("runs symbol_outline, diff_files, project_tree, and mcp_inspect", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "a.ts"), "export function alpha() {}\nexport class Beta {}\n");
    writeFileSync(
      join(dir, "b.ts"),
      "export function alpha() { return 1; }\nexport class Beta {}\n",
    );
    const { config } = loadConfig({ cwd: dir, home: tmp() });
    const ctx = {
      cwd: dir,
      config,
      sandbox: {
        name: "local",
        exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
      },
    };
    const outline = await symbolOutlineTool.run({ path: "a.ts" }, ctx);
    expect(outline).toContain("L1 [fn] alpha");
    expect(outline).toContain("L2 [class] Beta");

    const diff = await diffFilesTool.run({ path_a: "a.ts", path_b: "b.ts" }, ctx);
    expect(diff).toContain("-export function alpha() {}");
    expect(diff).toContain("+export function alpha() { return 1; }");

    const tree = await projectTreeTool.run({}, ctx);
    expect(tree).toContain("a.ts");

    const mcp = await mcpInspectTool.run({}, ctx);
    expect(JSON.parse(mcp)).toEqual({ enabled: false, servers: [] });
  });
});
