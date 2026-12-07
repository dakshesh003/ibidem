import { describe, expect, it } from "vitest";
import { createProvider } from "../src/core/providers.js";
import type { ToolSpec } from "../src/core/types.js";
import { chatOk, fakeServer } from "./fakeserver.js";
import { project } from "./helpers.js";

const user = [{ role: "user" as const, content: "hi" }];
const cfg = (url: string, extra: Record<string, unknown> = {}) =>
  project({ model: { base_url: url, max_retries: 2, retry_delay_ms: 1, ...extra } }).config.model;

describe("openai-compatible provider", () => {
  it("parses a plain answer and usage", async () => {
    const s = await fakeServer(() => chatOk({ role: "assistant", content: "hello" }));
    const r = await createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools: [] });
    expect(r.message).toEqual({ role: "assistant", content: "hello" });
    expect(r.usage).toEqual({ inputTokens: 7, outputTokens: 3, estimated: false });
    expect(r.finishReason).toBe("stop");
    expect(s.seen[0]?.body.tools).toBeUndefined();
    await s.close();
  });

  it("parses tool calls, keeping the raw argument string", async () => {
    const args = '{"path": "a.txt",  "range":[1,2]}'; // odd spacing must survive untouched
    const s = await fakeServer(() =>
      chatOk({
        role: "assistant",
        content: null,
        tool_calls: [{ id: "abc", type: "function", function: { name: "read", arguments: args } }],
      }),
    );
    const r = await createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools: [] });
    expect(r.message.tool_calls).toEqual([{ id: "abc", name: "read", arguments: args }]);
    await s.close();
  });

  it("generates ids for servers that omit them, and serialises object arguments", async () => {
    const s = await fakeServer(() =>
      chatOk({
        role: "assistant",
        tool_calls: [
          { function: { name: "read", arguments: { path: "a" } } },
          { function: { name: "bash", arguments: "{}" } },
        ],
      }),
    );
    const r = await createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools: [] });
    expect(r.message.tool_calls?.map((c) => c.id)).toEqual(["call_1_0", "call_1_1"]);
    expect(r.message.tool_calls?.[0]?.arguments).toBe('{"path":"a"}');
    await s.close();
  });

  it("maps dotted tool names (MCP style) to wire-safe names and back", async () => {
    const s = await fakeServer(() =>
      chatOk({
        role: "assistant",
        tool_calls: [{ id: "1", function: { name: "archive__search", arguments: "{}" } }],
      }),
    );
    const tools: ToolSpec[] = [
      { name: "archive.search", description: "d", parameters: { type: "object" } },
    ];
    const r = await createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools });
    const sent = s.seen[0]?.body.tools as Array<{ function: { name: string } }>;
    expect(sent[0]?.function.name).toBe("archive__search");
    expect(r.message.tool_calls?.[0]?.name).toBe("archive.search");
    await s.close();
  });

  it("refuses tool names that collide once made wire-safe", async () => {
    const tools: ToolSpec[] = [
      { name: "a.b", description: "", parameters: {} },
      { name: "a__b", description: "", parameters: {} },
    ];
    await expect(
      createProvider(cfg("http://127.0.0.1:1/v1")).chat({ model: "m", messages: user, tools }),
    ).rejects.toThrow("collide");
  });

  it("sends assistant tool_calls and tool results in the wire format", async () => {
    const s = await fakeServer(() => chatOk({ role: "assistant", content: "ok" }));
    const messages = [
      ...user,
      {
        role: "assistant" as const,
        content: null,
        tool_calls: [{ id: "t", name: "read", arguments: "{}" }],
      },
      { role: "tool" as const, tool_call_id: "t", name: "read", content: "R" },
    ];
    await createProvider(cfg(s.url)).chat({ model: "m", messages, tools: [] });
    const sent = s.seen[0]?.body.messages as Array<Record<string, unknown>>;
    expect(sent[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "t", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    expect(sent[2]).toEqual({ role: "tool", tool_call_id: "t", content: "R" });
    await s.close();
  });

  it("estimates usage when the server reports none", async () => {
    const s = await fakeServer(() => chatOk({ role: "assistant", content: "x".repeat(40) }, null));
    const r = await createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools: [] });
    expect(r.usage.estimated).toBe(true);
    expect(r.usage.outputTokens).toBeGreaterThan(0);
    await s.close();
  });

  it("applies per-model overrides to the request body", async () => {
    const s = await fakeServer(() => chatOk({ role: "assistant", content: "ok" }));
    const c = cfg(s.url, {
      overrides: { m: { temperature: 0.1, max_tokens: 99, extra_body: { num_ctx: 8192 } } },
    });
    await createProvider(c).chat({ model: "m", messages: user, tools: [] });
    expect(s.seen[0]?.body).toEqual({
      ...s.seen[0]?.body,
      temperature: 0.1,
      max_tokens: 99,
      num_ctx: 8192,
      model: "m",
    });
    await createProvider(c).chat({ model: "other", messages: user, tools: [] });
    expect(s.seen[1]?.body.temperature).toBeUndefined();
    await s.close();
  });

  it("sends the Authorization header only when the named env var is set", async () => {
    const s = await fakeServer(() => chatOk({ role: "assistant", content: "ok" }));
    const c = cfg(s.url, { api_key_env: "MY_KEY" });
    await createProvider(c, { MY_KEY: "secret-123" }).chat({
      model: "m",
      messages: user,
      tools: [],
    });
    await createProvider(c, {}).chat({ model: "m", messages: user, tools: [] });
    expect(s.seen[0]?.headers.authorization).toBe("Bearer secret-123");
    expect(s.seen[1]?.headers.authorization).toBeUndefined();
    await s.close();
  });

  it("retries 5xx and 429, then succeeds", async () => {
    const s = await fakeServer((n) =>
      n === 0
        ? { status: 503, body: "busy" }
        : n === 1
          ? { status: 429, body: "slow down" }
          : chatOk({ role: "assistant", content: "ok" }),
    );
    const r = await createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools: [] });
    expect(r.message.content).toBe("ok");
    expect(s.seen).toHaveLength(3);
    await s.close();
  });

  it("gives up after max_retries", async () => {
    const s = await fakeServer(() => ({ status: 500, body: "boom" }));
    await expect(
      createProvider(cfg(s.url, { max_retries: 1 })).chat({
        model: "m",
        messages: user,
        tools: [],
      }),
    ).rejects.toThrow("HTTP 500");
    expect(s.seen).toHaveLength(2);
    await s.close();
  });

  it("does not retry 4xx, and never leaks the key into the error", async () => {
    const s = await fakeServer((_, seen) => ({
      status: 401,
      body: `bad key ${String(seen.headers.authorization)}`,
    }));
    const c = cfg(s.url, { api_key_env: "MY_KEY" });
    let msg = "";
    try {
      await createProvider(c, { MY_KEY: "secret-123" }).chat({
        model: "m",
        messages: user,
        tools: [],
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("HTTP 401");
    expect(msg).not.toContain("secret-123");
    expect(s.seen).toHaveLength(1);
    await s.close();
  });

  it("reports an unreachable server clearly", async () => {
    await expect(
      createProvider(cfg("http://127.0.0.1:1/v1", { max_retries: 0 })).chat({
        model: "m",
        messages: user,
        tools: [],
      }),
    ).rejects.toThrow("request failed");
  });

  it("rejects a response with no message", async () => {
    const s = await fakeServer(() => ({ status: 200, body: { choices: [] } }));
    await expect(
      createProvider(cfg(s.url)).chat({ model: "m", messages: user, tools: [] }),
    ).rejects.toThrow("unexpected response");
    await s.close();
  });
});
