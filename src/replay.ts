import type { Approver, Executor, RunDeps } from "./core/loop.js";
import { submit } from "./core/loop.js";
import { Session, type SessionEvent } from "./core/session.js";
import type { Message, ModelResponse, Provider } from "./core/types.js";
import { createVerificationGate } from "./verify/gate.js";

export interface ReplayResult {
  ok: boolean;
  diffs: string[];
  toolCalls: number;
}

// The parts of the log that define "the same run". Timestamps, token counts and
// the approver's identity (human vs remembered) are deliberately left out.
function signature(events: SessionEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.type === "tool_call")
      out.push(
        `call ${String(e.call_id)} ${String(e.name)} ${String(e.arguments)} valid=${String(e.valid)}`,
      );
    else if (e.type === "approval") out.push(`approval ${String(e.call_id)} ${String(e.decision)}`);
    else if (e.type === "tool_error") out.push(`error ${String(e.call_id)} ${String(e.kind)}`);
    else if (e.type === "tool_result")
      out.push(`result ${String(e.call_id)} err=${String(e.is_error)} ${String(e.content)}`);
    else if (e.type === "run_end") out.push(`end ${String(e.stop_reason)}`);
  }
  return out;
}

/**
 * Re-run a recorded session. Model outputs, tool results and approval answers
 * all come from the log, so nothing touches the network or the disk. If the
 * loop, validator or permission rules now behave differently, the tool-call
 * sequence differs and we report exactly where.
 */
export async function replay(
  events: SessionEvent[],
  base: Omit<RunDeps, "provider" | "session" | "approver" | "executor">,
): Promise<ReplayResult> {
  const outputs = events.filter((e) => e.type === "model_output");
  let next = 0;
  const provider: Provider = {
    name: "replay",
    async chat(): Promise<ModelResponse> {
      const e = outputs[next++];
      if (!e) throw new Error("replay: the log has fewer model outputs than this run asked for");
      return {
        message: e.message as ModelResponse["message"],
        usage: e.usage as ModelResponse["usage"],
        finishReason: String(e.finish_reason),
      };
    },
  };
  const results = new Map(
    events.filter((e) => e.type === "tool_result").map((e) => [String(e.call_id), e]),
  );
  const approvals = new Map(
    events.filter((e) => e.type === "approval").map((e) => [String(e.call_id), e]),
  );
  const executor: Executor = async (call) => {
    const r = results.get(call.id);
    if (!r) throw new Error(`replay: no recorded result for ${call.id}`);
    return { content: String(r.content), isError: r.is_error === true };
  };
  const approver: Approver = async ({ callId }) =>
    approvals.get(callId)?.decision === "allow" ? "allow" : "deny";

  const session = Session.create(null);
  const stopGate = base.config.verify.enabled
    ? createVerificationGate({
        profileId: base.config.agent.profile,
        session,
        maxAttempts: base.config.verify.max_attempts,
      })
    : undefined;
  const messages: Message[] = [];
  const sys = events.find((e) => e.type === "system");
  if (sys) {
    session.append("system", { content: sys.content });
    messages.push({ role: "system", content: String(sys.content) });
  }
  const diffs: string[] = [];
  try {
    for (const e of events) {
      if (e.type === "user")
        await submit(
          { ...base, provider, session, approver, executor, ...(stopGate ? { stopGate } : {}) },
          messages,
          String(e.content),
        );
    }
  } catch (e) {
    diffs.push(`replay aborted: ${(e as Error).message}`);
  }
  const a = signature(events);
  const b = signature(session.events);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i]) {
      diffs.push(
        `first difference at step ${i}:\n  recorded: ${a[i] ?? "(none)"}\n  replayed: ${b[i] ?? "(none)"}`,
      );
      break;
    }
  }
  return {
    ok: diffs.length === 0,
    diffs,
    toolCalls: events.filter((e) => e.type === "tool_call").length,
  };
}
