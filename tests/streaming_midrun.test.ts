import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { submit } from "../src/core/loop.js";
import { Permissions } from "../src/core/permissions.js";
import { createOpenAICompatible } from "../src/core/providers.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import type { Message } from "../src/core/types.js";
import { replay } from "../src/replay.js";
import { handleAsyncSlashCommand, type InteractiveState } from "../src/ui/commands.js";
import { createSpinner } from "../src/ui/spinner.js";
import { makeStyle, stripAnsi } from "../src/ui/style.js";
import { handleMidRunSubmission } from "../src/ui/terminal.js";
import { call, deps, project, say, scripted, useTools } from "./helpers.js";

describe("streaming SSE, parallel tools, /btw, and mid-run controls", () => {
  it("streams OpenAI SSE deltas and tool calls via createOpenAICompatible", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
      res.write(
        'data: {"choices":[{"delta":{"content":"world!"},"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":4}}\n\n',
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const p = project();
      const prov = createOpenAICompatible({
        ...p.config.model,
        base_url: `http://127.0.0.1:${port}/v1`,
      });
      const chunks: string[] = [];
      const res = await prov.chat({
        model: p.config.model.default,
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        onDelta: (d) => chunks.push(d),
      });
      expect(chunks).toEqual(["Hello ", "world!"]);
      expect(res.message.content).toBe("Hello world!");
      expect(res.usage.inputTokens).toBe(11);
      expect(res.usage.outputTokens).toBe(4);
      expect(res.usage.estimated).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("executes contiguous read calls concurrently while preserving deterministic log order and absorbs /steer", async () => {
    const p = project({ permissions: { read: "auto" } });
    writeFileSync(join(p.dir, "a.txt"), "alpha", "utf8");
    writeFileSync(join(p.dir, "b.txt"), "beta", "utf8");
    const reg = new ToolRegistry();
    for (const t of builtinTools) reg.register(t);
    const sess = Session.create(null);
    const steers = ["Focus on b.txt too"];
    const provider = scripted([
      useTools(call("read", { path: "a.txt" }, "c1"), call("read", { path: "b.txt" }, "c2")),
      say("Done checking both."),
    ]);

    const res = await submit(
      {
        provider,
        tools: reg,
        permissions: new Permissions(p.config.permissions, p.dir),
        session: sess,
        config: p.config,
        ctx: {
          cwd: p.dir,
          config: p.config,
          sandbox: {
            name: "local",
            exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
          },
        },
        model: p.config.model.default,
        pullSteer: () => steers.splice(0),
      },
      [],
      "Read a and b",
    );

    expect(res.stopReason).toBe("done");
    const order = sess.events
      .filter((e) => e.type === "tool_call" || e.type === "tool_result")
      .map((e) => `${String(e.type)}:${String(e.call_id)}`);
    expect(order).toEqual(["tool_call:c1", "tool_result:c1", "tool_call:c2", "tool_result:c2"]);
    expect(
      sess.events.some(
        (e) => e.type === "steer" && String(e.content).includes("[User steer]: Focus on b.txt too"),
      ),
    ).toBe(true);

    // Steer events must not inflate user turn count on fork or break replay()
    expect(
      Session.fork(sess, null, { atUserTurn: 1 }).events.filter((e) => e.type === "user"),
    ).toHaveLength(1);
    const rp = await replay(sess.events, deps(p, scripted([])));
    expect(rp.ok).toBe(true);
  });

  it("handles /btw ephemerally and dispatches mid-run /steer, /queue, /stop, and /undo", async () => {
    const p = project();
    const reg = new ToolRegistry();
    for (const t of builtinTools) reg.register(t);
    const sess = Session.create(join(p.dir, ".ibidem/sessions"), { cwd: p.dir });
    sess.append("system", { content: "sys" });
    sess.append("user", { content: "turn 1" });
    sess.append("model_output", {
      model: p.config.model.default,
      message: say("answer 1"),
      usage: { inputTokens: 5, outputTokens: 3, estimated: true },
      finish_reason: "stop",
    });

    const out: string[] = [];
    const abort = new AbortController();
    const state: InteractiveState = {
      deps: {
        provider: scripted([say("Side note: limit is 30 turns.")]),
        tools: reg,
        permissions: new Permissions(p.config.permissions, p.dir),
        session: sess,
        config: p.config,
        ctx: {
          cwd: p.dir,
          config: p.config,
          sandbox: {
            name: "local",
            exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
          },
        },
        model: p.config.model.default,
      },
      messages: sess.messages(),
      st: makeStyle("plain"),
      sessionDir: join(p.dir, ".ibidem/sessions"),
      systemPrompt: "sys",
      totals: { turns: 1, inputTokens: 5, outputTokens: 3, costUsd: 0, toolFailures: 0 },
      steerQueue: [],
      pendingQueue: [],
      out: (line) => out.push(line),
    };

    const msgCountBefore = state.messages.length;
    expect(await handleAsyncSlashCommand("/btw what is max turns?", state, 80)).toBe("handled");
    expect(out.join("\n")).toContain("[btw]");
    expect(out.join("\n")).toContain("30 turns");
    // /btw never mutates main conversation state
    expect(state.messages).toHaveLength(msgCountBefore);

    // Mid-run plain text auto-queues, /steer queues steer, /stop aborts
    handleMidRunSubmission("follow up check", state, abort, undefined, 80);
    handleMidRunSubmission("/steer prioritize errors", state, abort, undefined, 80);
    expect(state.pendingQueue).toEqual(["follow up check"]);
    expect(state.steerQueue).toEqual(["prioritize errors"]);

    handleMidRunSubmission("/stop", state, abort, undefined, 80);
    expect(abort.signal.aborted).toBe(true);

    // /undo rewinds user turns via fork and refreshes stopGate against new session
    const prevSess = state.deps.session;
    const prevRunner = state.deps.ctx.subagentRunner;
    expect(await handleAsyncSlashCommand("/undo 1", state, 80)).toBe("handled");
    expect(state.messages.filter((m) => m.role === "user")).toHaveLength(0);
    expect(state.deps.session).not.toBe(prevSess);
    expect(state.deps.stopGate).toBeDefined();
    expect(state.deps.ctx.subagentRunner).not.toBe(prevRunner);

    // /model, /fork, /clear, /resume, /retry, /profile all rebuild session deps and preserve subagentApprover
    let approverCalled = false;
    state.subagentApprover = async () => {
      approverCalled = true;
      return "deny";
    };
    state.deps = {
      ...state.deps,
      provider: scripted([
        useTools(call("write", { path: "sub.txt", content: "hi" }, "sub_w1")),
        say("denied cleanly"),
      ]),
    };
    expect(await handleAsyncSlashCommand("/model cheap", state, 80)).toBe("handled");
    expect(state.deps.model).toBe(p.config.model.cheap);
    expect(await handleAsyncSlashCommand("/clear", state, 80)).toBe("handled");
    const clearedId = state.deps.session.id;
    expect(await handleAsyncSlashCommand("/fork", state, 80)).toBe("handled");
    expect(state.deps.session.id).not.toBe(clearedId);
    expect(await handleAsyncSlashCommand(`/resume ${clearedId}`, state, 80)).toBe("handled");
    expect(state.deps.session.id).toBe(clearedId);
    expect(state.deps.stopGate).toBeDefined();
    expect(state.deps.ctx.subagentRunner).toBeDefined();
    const subOut = await state.deps.ctx.subagentRunner!("write sub.txt");
    expect(approverCalled).toBe(true);
    expect(subOut).toContain("denied cleanly");
  });

  it("handles SSE uppercase content-type, error chunks, missing tc.index, /btw tool_calls boundaries, and plain TTY spinner draft", async () => {
    // 1. SSE edge cases: uppercase Content-Type + tool call continuation without tc.index
    const s1 = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "Text/Event-Stream; charset=utf-8" });
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"id":"tc1","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
      );
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"th\\":\\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      );
      res.end("data: [DONE]");
    });
    await new Promise<void>((r) => s1.listen(0, "127.0.0.1", r));
    const port1 = (s1.address() as AddressInfo).port;
    try {
      const p = project();
      const prov = createOpenAICompatible({
        ...p.config.model,
        base_url: `http://127.0.0.1:${port1}/v1`,
      });
      const res = await prov.chat({
        model: p.config.model.default,
        messages: [{ role: "user", content: "go" }],
        tools: [],
        onDelta: () => {},
      });
      expect(res.message.tool_calls).toEqual([
        { id: "tc1", name: "read", arguments: '{"path":"a.txt"}' },
      ]);
    } finally {
      await new Promise<void>((r) => s1.close(() => r()));
    }

    // 2. SSE JSON error chunk throws ProviderError
    const s2 = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"error":{"message":"overloaded"}}\n\n');
    });
    await new Promise<void>((r) => s2.listen(0, "127.0.0.1", r));
    const port2 = (s2.address() as AddressInfo).port;
    try {
      const p = project();
      const prov = createOpenAICompatible({
        ...p.config.model,
        base_url: `http://127.0.0.1:${port2}/v1`,
      });
      await expect(
        prov.chat({
          model: p.config.model.default,
          messages: [{ role: "user", content: "go" }],
          tools: [],
          onDelta: () => {},
        }),
      ).rejects.toThrow("stream error: overloaded");
    } finally {
      await new Promise<void>((r) => s2.close(() => r()));
    }

    // 3. /btw drops trailing open assistant(tool_calls) and avoids starting tail on orphaned role=tool
    const p = project();
    const seenMsgs: Message[][] = [];
    const capProvider = {
      name: "cap",
      async chat(req: { messages: Message[] }) {
        seenMsgs.push(req.messages);
        return {
          message: say("btw ok"),
          usage: { inputTokens: 5, outputTokens: 2, estimated: true },
          finishReason: "stop",
        };
      },
    };
    const reg = new ToolRegistry();
    for (const t of builtinTools) reg.register(t);
    const sess = Session.create(join(p.dir, ".ibidem/sessions"), { cwd: p.dir });
    const history: Message[] = [{ role: "system", content: "sys" }];
    for (let i = 0; i < 15; i++) {
      history.push({ role: "user", content: `u${i}` });
      history.push({
        role: "assistant",
        content: null,
        tool_calls: [{ id: `id_${i}`, name: "read", arguments: "{}" }],
      });
      history.push({ role: "tool", tool_call_id: `id_${i}`, name: "read", content: `r${i}` });
    }
    // Trailing incomplete tool_calls group (1 call unanswered)
    history.push({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "open_1", name: "read", arguments: "{}" },
        { id: "open_2", name: "read", arguments: "{}" },
      ],
    });
    history.push({ role: "tool", tool_call_id: "open_1", name: "read", content: "partial" });

    const state: InteractiveState = {
      deps: {
        provider: capProvider,
        tools: reg,
        permissions: new Permissions(p.config.permissions, p.dir),
        session: sess,
        config: p.config,
        ctx: {
          cwd: p.dir,
          config: p.config,
          sandbox: {
            name: "local",
            exec: async () => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false }),
          },
        },
        model: p.config.model.default,
      },
      messages: history,
      st: makeStyle("plain"),
      sessionDir: join(p.dir, ".ibidem/sessions"),
      systemPrompt: "sys",
      totals: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolFailures: 0 },
      out: () => {},
    };

    await handleAsyncSlashCommand("/btw status?", state, 80);
    const sent = seenMsgs[0]!;
    expect(sent[0]?.role).toBe("system");
    expect(sent[1]?.role).not.toBe("tool");
    expect(
      sent.some((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === "open_2")),
    ).toBe(false);
    expect(sent.at(-1)?.role).toBe("user");

    // 4. Plain TTY spinner renders draft even when st.color === false and caps line to columns - 1
    const writes: string[] = [];
    const plainTty = {
      isTTY: true,
      columns: 30,
      write: (chunk: string) => {
        writes.push(chunk);
        return true;
      },
    } as unknown as NodeJS.WriteStream;
    const sp = createSpinner(makeStyle("plain", plainTty), plainTty);
    sp.start("Thinking");
    sp.setDraft("typed draft text that is fairly long");
    sp.stop();
    const draftLine = writes.find((w) => w.includes("typed")) ?? "";
    expect(draftLine.length).toBeGreaterThan(0);
    const esc = String.fromCharCode(27);
    expect(stripAnsi(draftLine.replace(`\r${esc}[2K`, "")).length).toBeLessThanOrEqual(29);
  });
});
