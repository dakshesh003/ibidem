import type { Config } from "./config.js";
import type { Permissions } from "./permissions.js";
import type { Session } from "./session.js";
import type { Tool, ToolRegistry } from "./tools.js";
import type { Message, Provider, ToolCall, ToolContext, Usage } from "./types.js";

export type Approver = (req: {
  callId: string;
  tool: string;
  args: unknown;
  reason: string;
}) => Promise<"allow" | "deny" | "always">;
export type Executor = (
  call: ToolCall,
  tool: Tool,
  args: unknown,
  ctx: ToolContext,
) => Promise<{ content: string; isError: boolean }>;

export interface Observer {
  assistant?(text: string): void;
  assistantDelta?(delta: string): void;
  assistantDone?(fullText: string): void;
  toolCall?(name: string, args: unknown): void;
  toolResult?(name: string, content: string, isError: boolean): void;
  notice?(msg: string): void;
}

export interface RunDeps {
  provider: Provider;
  tools: ToolRegistry;
  permissions: Permissions;
  session: Session;
  config: Config;
  ctx: ToolContext;
  model: string;
  /** No approver (headless) means every "ask" becomes a denial the model can read. */
  approver?: Approver;
  observer?: Observer;
  signal?: AbortSignal;
  /** Replay swaps this for recorded results so it never touches the network or disk. */
  executor?: Executor;
  /** Optional pre-turn hook (e.g. auto-compaction). */
  preTurn?: (messages: Message[]) => Promise<void>;
  /** Optional non-blocking mid-run steer collector (Hermes /steer). */
  pullSteer?: () => string[];
  /** Optional turn-end verification gate: return a nudge string to force another round, or null to finish. */
  stopGate?: (info: {
    messages: Message[];
    text: string;
    turns: number;
    attempts: number;
  }) => Promise<string | null>;
}

export type StopReason =
  | "done"
  | "max_turns"
  | "max_tokens"
  | "max_cost"
  | "max_wall_time"
  | "invalid_tool_args"
  | "aborted"
  | "provider_error";

export interface RunResult {
  stopReason: StopReason;
  text: string;
  turns: number;
  usage: Usage;
  costUsd: number;
  /** Every validation/unknown-tool/execution failure, counted and also logged. */
  toolFailures: number;
  error?: string;
}

const defaultExecutor: Executor = async (_call, tool, args, ctx) => {
  try {
    return { content: await tool.run(args, ctx), isError: false };
  } catch (e) {
    return { content: `Error: ${(e as Error).message}`, isError: true };
  }
};

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n[... truncated ${s.length - max} characters. Read a narrower range or refine the command.]`;
}

/** Log a user message, then run the model/tool loop until it finishes or a limit is hit. */
export async function submit(deps: RunDeps, messages: Message[], text: string): Promise<RunResult> {
  deps.session.append("user", { content: text });
  messages.push({ role: "user", content: text });
  return runLoop(deps, messages);
}

export async function runLoop(deps: RunDeps, messages: Message[]): Promise<RunResult> {
  const { config, session, provider, tools, observer } = deps;
  const { limits } = config;
  const price = config.model.overrides[deps.model];
  if (
    limits.max_cost_usd > 0 &&
    (price?.price_in_per_mtok === undefined || price.price_out_per_mtok === undefined)
  )
    throw new Error(
      `limits.max_cost_usd is set but model "${deps.model}" has no prices in [model.overrides]`,
    );

  const started = Date.now();
  const usage: Usage = { inputTokens: 0, outputTokens: 0, estimated: false };
  let cost = 0;
  let turns = 0;
  let failures = 0;
  let gateAttempts = 0;
  let text = "";
  // Tools whose arguments were rejected on the previous turn. A second rejection is final.
  let retrying = new Set<string>();

  const finish = (stopReason: StopReason, error?: string): RunResult => {
    const result: RunResult = {
      stopReason,
      text,
      turns,
      usage,
      costUsd: cost,
      toolFailures: failures,
      ...(error ? { error } : {}),
    };
    if (stopReason !== "done")
      session.append("limit", { kind: stopReason, ...(error ? { error } : {}) });
    session.append("run_end", {
      stop_reason: stopReason,
      turns,
      usage,
      cost_usd: cost,
      tool_failures: failures,
    });
    return result;
  };

  for (;;) {
    const elapsed = (Date.now() - started) / 1000;
    if (deps.signal?.aborted) return finish("aborted");
    if (turns >= limits.max_turns) return finish("max_turns");
    if (
      limits.max_total_tokens > 0 &&
      usage.inputTokens + usage.outputTokens >= limits.max_total_tokens
    )
      return finish("max_tokens");
    if (limits.max_cost_usd > 0 && cost >= limits.max_cost_usd) return finish("max_cost");
    if (elapsed >= limits.max_wall_seconds) return finish("max_wall_time");
    if (deps.preTurn) await deps.preTurn(messages);
    for (const steer of deps.pullSteer?.() ?? []) {
      const note = `[User steer]: ${steer}`;
      session.append("steer", { content: note });
      messages.push({ role: "user", content: note });
      observer?.notice?.(`Steer absorbed: ${steer}`);
    }

    const signals = [AbortSignal.timeout((limits.max_wall_seconds - elapsed) * 1000)];
    if (deps.signal) signals.push(deps.signal);
    let streamed = false;
    const onDelta = observer?.assistantDelta
      ? (delta: string) => {
          streamed = true;
          observer.assistantDelta?.(delta);
        }
      : undefined;
    let response;
    try {
      response = await provider.chat({
        model: deps.model,
        messages,
        tools: tools.specs(),
        signal: AbortSignal.any(signals),
        ...(onDelta ? { onDelta } : {}),
      });
    } catch (e) {
      if (deps.signal?.aborted) return finish("aborted");
      if (Date.now() - started >= limits.max_wall_seconds * 1000) return finish("max_wall_time");
      return finish("provider_error", (e as Error).message);
    }
    turns++;
    usage.inputTokens += response.usage.inputTokens;
    usage.outputTokens += response.usage.outputTokens;
    usage.estimated ||= response.usage.estimated;
    cost +=
      (response.usage.inputTokens * (price?.price_in_per_mtok ?? 0) +
        response.usage.outputTokens * (price?.price_out_per_mtok ?? 0)) /
      1e6;

    const msg = response.message;
    session.append("model_output", {
      model: deps.model,
      message: msg,
      usage: response.usage,
      finish_reason: response.finishReason,
    });
    messages.push(msg);
    if (msg.content) {
      text = msg.content;
      if (streamed) observer?.assistantDone?.(msg.content);
      else observer?.assistant?.(msg.content);
    }
    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) {
      const nudge = deps.stopGate
        ? await deps.stopGate({ messages, text, turns, attempts: gateAttempts })
        : null;
      if (nudge) {
        gateAttempts++;
        session.append("verify_gate", { attempt: gateAttempts, nudge });
        messages.push({ role: "user", content: nudge });
        observer?.notice?.(`Verification gate (${gateAttempts}): checking unverified edits`);
        continue;
      }
      return finish("done");
    }

    const nextRetrying = new Set<string>();
    let giveUp = false;
    const statefulTools = new Set(["memory", "todo_list", "delegate_task", "arxiv_fetch"]);
    const exec = deps.executor ?? defaultExecutor;
    const toolCtx: ToolContext = deps.signal ? { ...deps.ctx, signal: deps.signal } : deps.ctx;

    // Launch contiguous read/network auto-allowed calls concurrently before causal write/bash boundaries.
    const prefetched = new Map<number, Promise<{ content: string; isError: boolean }>>();
    if (!deps.executor && calls.length > 1) {
      const batch: Array<{ idx: number; call: ToolCall; tool: Tool; args: unknown }> = [];
      for (let i = 0; i < calls.length; i++) {
        const c = calls[i]!;
        const v = tools.validate(c.name, c.arguments);
        if (!v.ok) break;
        const tool = tools.get(c.name) as Tool;
        if (
          (tool.permission !== "read" && tool.permission !== "network") ||
          statefulTools.has(tool.name) ||
          tool.paths?.(v.args, toolCtx).some((p) => p.access === "write")
        ) {
          break;
        }
        const dec = deps.permissions.check(tool, v.args, toolCtx);
        if (dec.action !== "allow") break;
        batch.push({ idx: i, call: c, tool, args: v.args });
      }
      if (batch.length > 1) {
        for (const item of batch) {
          const p = exec(item.call, item.tool, item.args, toolCtx);
          p.catch(() => {});
          prefetched.set(item.idx, p);
        }
      }
    }

    // Emit events strictly in call order so logs and replay remain deterministic.
    try {
      for (let i = 0; i < calls.length; i++) {
        if (deps.signal?.aborted) {
          for (let j = i; j < calls.length; j++) {
            const rem = calls[j]!;
            const msgOut = "Error: aborted before execution.";
            session.append("tool_result", {
              call_id: rem.id,
              name: rem.name,
              content: msgOut,
              is_error: true,
            });
            messages.push({ role: "tool", tool_call_id: rem.id, name: rem.name, content: msgOut });
            observer?.toolResult?.(rem.name, msgOut, true);
          }
          return finish("aborted");
        }
        const call = calls[i]!;
        const reply = (content: string, isError: boolean) => {
          const out = truncate(content, limits.max_tool_output_chars);
          session.append("tool_result", {
            call_id: call.id,
            name: call.name,
            content: out,
            is_error: isError,
          });
          messages.push({ role: "tool", tool_call_id: call.id, name: call.name, content: out });
          observer?.toolResult?.(call.name, out, isError);
        };
        const fail = (kind: string, detail: string) => {
          failures++;
          session.append("tool_error", { call_id: call.id, name: call.name, kind, detail });
        };

        const v = tools.validate(call.name, call.arguments);
        session.append("tool_call", {
          call_id: call.id,
          name: call.name,
          arguments: call.arguments,
          valid: v.ok,
        });
        if (!v.ok) {
          fail(v.kind, v.error);
          if (retrying.has(call.name)) {
            giveUp = true;
            reply(
              `${v.error}\nThis is the second invalid call to "${call.name}"; the run is stopping.`,
              true,
            );
          } else {
            nextRetrying.add(call.name);
            reply(`${v.error}\nFix the arguments and call the tool again.`, true);
          }
          continue;
        }
        const tool = tools.get(call.name) as Tool; // validate() succeeded, so it exists
        observer?.toolCall?.(call.name, v.args);

        const decision = deps.permissions.check(tool, v.args, toolCtx);
        if (decision.action === "allow") {
          session.append("approval", {
            call_id: call.id,
            tool: call.name,
            decision: "allow",
            by: decision.by,
          });
        } else if (decision.action === "deny") {
          session.append("approval", {
            call_id: call.id,
            tool: call.name,
            decision: "deny",
            by: "policy",
            reason: decision.reason,
          });
          reply(
            `Denied: ${decision.reason}. Do not retry the same action; explain to the user or choose another approach.`,
            true,
          );
          continue;
        } else {
          const answer = deps.approver
            ? await deps.approver({
                callId: call.id,
                tool: call.name,
                args: v.args,
                reason: decision.reason,
              })
            : "deny";
          const by = deps.approver ? "human" : "headless";
          if (answer === "always") deps.permissions.remember(call.name);
          session.append("approval", {
            call_id: call.id,
            tool: call.name,
            decision: answer === "deny" ? "deny" : "allow",
            by,
          });
          if (answer === "deny") {
            reply(
              deps.approver
                ? "Denied by the user. Do not retry the same action; ask what they would prefer."
                : "Denied: this action needs human approval and no one is available to approve (non-interactive run).",
              true,
            );
            continue;
          }
        }

        const r = await (prefetched.get(i) ?? exec(call, tool, v.args, toolCtx));
        if (r.isError) fail("execution", r.content);
        reply(r.content, r.isError);
      }
    } finally {
      if (prefetched.size > 0) await Promise.allSettled(prefetched.values());
    }
    if (giveUp) return finish("invalid_tool_args");
    retrying = nextRetrying;
  }
}
