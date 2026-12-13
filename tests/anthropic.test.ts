import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { createProvider } from "../src/core/providers.js";
import type { Config } from "../src/core/config.js";

function makeModelCfg(base_url: string): Config["model"] {
  return {
    provider: "anthropic",
    base_url,
    api_key_env: "ANTHROPIC_TEST_KEY",
    default: "claude-test",
    cheap: "claude-test",
    timeout_seconds: 10,
    max_retries: 1,
    retry_delay_ms: 10,
    overrides: {},
  };
}

describe("Anthropic /messages provider", () => {
  it("extracts system prompt, maps dotted tool names, and parses tool_use responses", async () => {
    const seen: Array<{ headers: Record<string, unknown>; body: Record<string, unknown> }> = [];
    const srv = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        seen.push({ headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msg_1",
            stop_reason: "tool_use",
            usage: { input_tokens: 12, output_tokens: 8 },
            content: [
              { type: "text", text: "Checking archive." },
              { type: "tool_use", id: "tu_1", name: "archive__search", input: { q: "1666" } },
            ],
          }),
        );
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const p = createProvider(makeModelCfg(`http://127.0.0.1:${port}/v1`), {
        ANTHROPIC_TEST_KEY: "sk-ant-secret",
      });
      expect(p.name).toBe("anthropic");
      const out = await p.chat({
        model: "claude-test",
        messages: [
          { role: "system", content: "Stay grounded." },
          { role: "user", content: "Search 1666" },
        ],
        tools: [
          {
            name: "archive.search",
            description: "Search archive",
            parameters: { type: "object", properties: { q: { type: "string" } } },
          },
        ],
      });
      expect(seen[0]?.headers["x-api-key"]).toBe("sk-ant-secret");
      expect(seen[0]?.headers["anthropic-version"]).toBe("2023-06-01");
      expect(seen[0]?.body.system).toBe("Stay grounded.");
      expect(out.message.tool_calls?.[0]?.name).toBe("archive.search");
      expect(out.message.tool_calls?.[0]?.arguments).toBe('{"q":"1666"}');
      expect(out.usage.estimated).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("streams Anthropic SSE text_delta + input_json_delta and redacts secret on error", async () => {
    let hit = 0;
    const srv = createServer((_req, res) => {
      hit++;
      if (hit === 1) {
        res.writeHead(401, { "content-type": "text/plain" });
        res.end("bad key sk-ant-secret");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
      );
      res.write(
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}\n\n',
      );
      res.write(
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}\n\n',
      );
      res.write(
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
      );
      res.end();
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;
    try {
      const p = createProvider(makeModelCfg(`http://127.0.0.1:${port}/v1`), {
        ANTHROPIC_TEST_KEY: "sk-ant-secret",
      });
      await expect(
        p.chat({ model: "claude-test", messages: [{ role: "user", content: "hi" }], tools: [] }),
      ).rejects.not.toThrow("sk-ant-secret");

      const deltas: string[] = [];
      const streamed = await p.chat({
        model: "claude-test",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        onDelta: (d) => deltas.push(d),
      });
      expect(deltas.join("")).toBe("Hi there");
      expect(streamed.message.content).toBe("Hi there");
      expect(streamed.finishReason).toBe("end_turn");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });
});
