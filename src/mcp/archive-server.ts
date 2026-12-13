import { createInterface } from "node:readline";

export interface ArchiveServerOptions {
  allowNetwork?: boolean;
  rateLimitMs?: number;
  fetchFn?: typeof fetch;
}

interface JsonRpcReq {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

const TOOLS = [
  {
    name: "archive_search",
    description:
      "Search Internet Archive collections for historical texts, newspapers, or manuscripts.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        rows: { type: "integer", minimum: 1, maximum: 25 },
      },
      required: ["query"],
    },
  },
  {
    name: "archive_item",
    description: "Fetch metadata and file manifest for an Internet Archive item identifier.",
    inputSchema: {
      type: "object",
      properties: { identifier: { type: "string", minLength: 1 } },
      required: ["identifier"],
    },
  },
  {
    name: "openlibrary_search",
    description: "Search Open Library bibliographic catalog by title, author, or subject.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1 },
        limit: { type: "integer", minimum: 1, maximum: 25 },
      },
      required: ["query"],
    },
  },
];

export function createArchiveDispatcher(opts: ArchiveServerOptions = {}) {
  const allowNetwork = opts.allowNetwork ?? process.env.IBIDEM_ARCHIVE_NETWORK === "1";
  const rateLimitMs = opts.rateLimitMs ?? 350;
  const fetchFn = opts.fetchFn ?? fetch;
  const cache = new Map<string, string>();
  let lastFetchAt = 0;

  async function cachedGet(url: string): Promise<string> {
    const hit = cache.get(url);
    if (hit !== undefined) return hit;
    if (!allowNetwork) {
      throw new Error(
        "Archive network access is disabled by default. Pass --network or set the archive network env flag to 1.",
      );
    }
    const wait = rateLimitMs - (Date.now() - lastFetchAt);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastFetchAt = Date.now();
    const res = await fetchFn(url, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    const body = await res.text();
    cache.set(url, body);
    return body;
  }

  return async function dispatch(req: JsonRpcReq): Promise<Record<string, unknown> | null> {
    if (req.id === undefined || req.id === null) return null;
    try {
      if (req.method === "initialize") {
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "ibidem-archive", version: "0.1.0" },
          },
        };
      }
      if (req.method === "tools/list") {
        return { jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } };
      }
      if (req.method === "tools/call") {
        const strArg = (v: unknown) => (typeof v === "string" ? v : "");
        const name = strArg(req.params?.name);
        const args = (req.params?.arguments as Record<string, unknown> | undefined) ?? {};
        let out = "";
        if (name === "archive_search") {
          const q = encodeURIComponent(strArg(args.query));
          const rows = Number(args.rows ?? 5);
          out = await cachedGet(
            `https://archive.org/advancedsearch.php?q=${q}&rows=${rows}&output=json`,
          );
        } else if (name === "archive_item") {
          const id = encodeURIComponent(strArg(args.identifier));
          out = await cachedGet(`https://archive.org/metadata/${id}`);
        } else if (name === "openlibrary_search") {
          const q = encodeURIComponent(strArg(args.query));
          const limit = Number(args.limit ?? 5);
          out = await cachedGet(`https://openlibrary.org/search.json?q=${q}&limit=${limit}`);
        } else {
          return {
            jsonrpc: "2.0",
            id: req.id,
            error: { code: -32601, message: `Unknown tool: ${name}` },
          };
        }
        return {
          jsonrpc: "2.0",
          id: req.id,
          result: { content: [{ type: "text", text: out.slice(0, 20000) }] },
        };
      }
      return {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Method not found: ${String(req.method ?? "")}` },
      };
    } catch (e) {
      return {
        jsonrpc: "2.0",
        id: req.id,
        result: {
          isError: true,
          content: [{ type: "text", text: `Error: ${(e as Error).message}` }],
        },
      };
    }
  };
}

export function runArchiveStdioServer(opts: ArchiveServerOptions = {}): Promise<void> {
  const dispatch = createArchiveDispatcher(opts);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending: Array<Promise<void>> = [];
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: JsonRpcReq;
    try {
      req = JSON.parse(trimmed) as JsonRpcReq;
    } catch {
      return;
    }
    const p = dispatch(req).then((resp) => {
      if (resp) process.stdout.write(JSON.stringify(resp) + "\n");
    });
    pending.push(p);
  });
  return new Promise((resolve) => {
    rl.on("close", () => {
      void Promise.all(pending).then(() => resolve());
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runArchiveStdioServer({ allowNetwork: process.argv.includes("--network") });
}
