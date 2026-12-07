import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Seen {
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}
export type Responder = (n: number, seen: Seen) => { status: number; body: unknown };

/** A tiny OpenAI-compatible server so the real fetch code path is exercised. */
export async function fakeServer(
  respond: Responder,
): Promise<{ url: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => (raw += c.toString()));
    req.on("end", () => {
      const s: Seen = {
        headers: req.headers,
        body: JSON.parse(raw || "{}") as Record<string, unknown>,
      };
      seen.push(s);
      const r = respond(seen.length - 1, s);
      res.writeHead(r.status, { "content-type": "application/json" });
      res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    seen,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export const chatOk = (
  message: Record<string, unknown>,
  usage: Record<string, number> | null = { prompt_tokens: 7, completion_tokens: 3 },
) => ({
  status: 200,
  body: {
    choices: [{ message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
    ...(usage ? { usage } : {}),
  },
});
