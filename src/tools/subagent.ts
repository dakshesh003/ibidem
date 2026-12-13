import type { Config } from "../core/config.js";
import { runLoop, type Approver } from "../core/loop.js";
import { Permissions } from "../core/permissions.js";
import { Session } from "../core/session.js";
import { ToolRegistry } from "../core/tools.js";
import type { Message, Provider, Sandbox, ToolContext } from "../core/types.js";

export function makeSubagentRunner(params: {
  provider: Provider;
  tools: ToolRegistry;
  permissions: Permissions;
  config: Config;
  cwd: string;
  sandbox: Sandbox;
  model: string;
  approver?: Approver;
}): NonNullable<ToolContext["subagentRunner"]> {
  return async (task, opts) => {
    const childSession = Session.create(null, { subagent: true });
    const childTools = new ToolRegistry();
    for (const t of params.tools.list()) {
      // Child subagents cannot spawn further nested subagents.
      if (t.name !== "delegate_task") childTools.register(t);
    }
    const maxTurns = Math.min(opts?.maxTurns ?? 10, params.config.limits.max_turns);
    const childConfig: Config = {
      ...params.config,
      limits: { ...params.config.limits, max_turns: maxTurns },
    };
    const sys = [
      "You are an isolated child subagent executing one bounded subtask.",
      "Use tools directly, verify facts, and return a concise, high-signal final report with exact paths and observed outputs.",
    ].join("\n");
    childSession.append("system", { content: sys });
    childSession.append("user", { content: task });
    const messages: Message[] = [
      { role: "system", content: sys },
      { role: "user", content: task },
    ];
    const r = await runLoop(
      {
        provider: params.provider,
        tools: childTools,
        permissions: params.permissions,
        session: childSession,
        config: childConfig,
        ctx: {
          cwd: params.cwd,
          config: childConfig,
          sandbox: params.sandbox,
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
        model: params.model,
        ...(params.approver ? { approver: params.approver } : {}),
        ...(opts?.signal ? { signal: opts.signal } : {}),
      },
      messages,
    );
    const meta = `[subagent: ${r.stopReason}, ${r.turns} turns, ${r.toolFailures} failures]`;
    return `${meta}\n${r.text || "(no response text)"}`;
  };
}
