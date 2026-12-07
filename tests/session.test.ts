import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Session, listSessions } from "../src/core/session.js";
import { tmp } from "./helpers.js";

function sample(dir: string): Session {
  const s = Session.create(dir, { model: "m" });
  s.append("system", { content: "sys" });
  s.append("user", { content: "q1" });
  s.append("model_output", {
    message: {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "t1", name: "read", arguments: "{}" }],
    },
  });
  s.append("tool_result", { call_id: "t1", name: "read", content: "R1", is_error: false });
  s.append("model_output", { message: { role: "assistant", content: "a1" } });
  s.append("user", { content: "q2" });
  s.append("model_output", { message: { role: "assistant", content: "a2" } });
  return s;
}

describe("session", () => {
  it("writes one JSON object per line and reopens identically", () => {
    const dir = tmp();
    const s = sample(dir);
    const lines = readFileSync(s.path!, "utf8").trim().split("\n");
    expect(lines).toHaveLength(s.events.length);
    lines.forEach((l, i) => expect((JSON.parse(l) as { seq: number }).seq).toBe(i));
    const back = Session.open(dir, s.id);
    expect(back.events).toEqual(s.events);
    expect(Session.open(dir, "last").id).toBe(s.id);
  });

  it("rebuilds the conversation the model saw", () => {
    const m = sample(tmp()).messages();
    expect(m.map((x) => x.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(m[3]).toEqual({ role: "tool", tool_call_id: "t1", name: "read", content: "R1" });
  });

  it("tolerates a torn final line (crash mid-write) and appends on a fresh line", () => {
    const dir = tmp();
    const s = sample(dir);
    const n = s.events.length;
    appendFileSync(s.path!, '{"seq":99,"type":"us');
    const back = Session.open(dir, s.id);
    expect(back.events).toHaveLength(n);
    back.append("user", { content: "after crash" });
    const again = Session.open(dir, s.id); // must not call the torn fragment "corrupt"
    expect(again.events).toHaveLength(n + 1);
    expect(readFileSync(s.path!, "utf8")).not.toContain('"type":"us{');
  });

  it("keeps a final record that is complete JSON but lost only its newline", () => {
    const dir = tmp();
    const s = sample(dir);
    const n = s.events.length;
    appendFileSync(s.path!, JSON.stringify({ seq: n, ts: "t", type: "user", content: "x" }));
    expect(Session.open(dir, s.id).events).toHaveLength(n + 1);
  });

  it("refuses a log that is corrupt in the middle", () => {
    const dir = tmp();
    const s = sample(dir);
    const lines = readFileSync(s.path!, "utf8").split("\n");
    lines[2] = "{garbage";
    writeFileSync(s.path!, lines.join("\n"));
    expect(() => Session.open(dir, s.id)).toThrow("corrupt line 3");
  });

  it("forks the whole session, or only the first N user turns, never mid tool-call", () => {
    const dir = tmp();
    const s = sample(dir);
    const full = Session.fork(s, dir);
    expect(full.messages()).toEqual(s.messages());
    expect(full.events[0]?.parent).toBe(s.id);
    const one = Session.fork(s, dir, { atUserTurn: 1 });
    expect(one.messages().map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    expect(
      Session.fork(s, dir, { atUserTurn: 0 })
        .messages()
        .map((m) => m.role),
    ).toEqual(["system"]);
    // the original is untouched
    expect(Session.open(dir, s.id).events).toEqual(s.events);
  });

  it("closes dangling tool calls with an explicit logged error", () => {
    const dir = tmp();
    const s = Session.create(dir);
    s.append("user", { content: "q" });
    s.append("model_output", {
      message: {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "x", name: "bash", arguments: "{}" }],
      },
    });
    expect(s.closeDanglingCalls()).toBe(1);
    expect(s.closeDanglingCalls()).toBe(0);
    const last = s.messages().at(-1);
    expect(last && last.role === "tool" && last.content).toContain("interrupted");
  });

  it("lists sessions with the first user message", () => {
    const dir = tmp();
    sample(dir);
    const list = listSessions(dir);
    expect(list).toHaveLength(1);
    expect(list[0]?.firstUser).toBe("q1");
  });

  it("in-memory sessions write no file", () => {
    const s = Session.create(null);
    s.append("user", { content: "x" });
    expect(s.path).toBeNull();
  });
});
