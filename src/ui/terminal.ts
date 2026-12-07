import { createInterface } from "node:readline/promises";
import { CLI_ALIAS } from "../constants.js";
import {
  submit,
  type Approver,
  type Observer,
  type RunDeps,
  type RunResult,
} from "../core/loop.js";
import type { Message } from "../core/types.js";
import { renderBanner } from "./banner.js";
import { completeSlashCommand, handleSlashCommand, type InteractiveState } from "./commands.js";
import { renderMarkdown } from "./markdown.js";
import { createSpinner, type Spinner } from "./spinner.js";
import { padRightVisible, termWidth, truncateVisible, wrapText, type Style } from "./style.js";

export interface InteractiveOptions {
  sessionDir: string;
  systemPrompt: string;
  initial?: string;
}

const short = (v: unknown, n = 140): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

export function summarise(r: RunResult, elapsedMs?: number): string {
  const tokens = r.usage.inputTokens + r.usage.outputTokens;
  const bits = [`${r.turns} turns`, `${tokens}${r.usage.estimated ? "~" : ""} tokens`];
  if (r.costUsd > 0) bits.push(`$${r.costUsd.toFixed(4)}`);
  if (elapsedMs !== undefined) bits.push(`${(elapsedMs / 1000).toFixed(1)}s`);
  if (r.toolFailures > 0) bits.push(`${r.toolFailures} tool failures`);
  const stop =
    r.stopReason === "done" ? "" : ` · stopped: ${r.stopReason}${r.error ? ` (${r.error})` : ""}`;
  return bits.join(" · ") + stop;
}

function renderApprovalCard(
  tool: string,
  reason: string,
  args: unknown,
  st: Style,
  width: number,
): string {
  const boxW = Math.max(40, Math.min(width, 84));
  const inner = boxW - 2;
  const title = " Permission Required ";
  const topDashes = Math.max(2, boxW - 3 - title.length);
  const top = `${st.border("╭─")}${st.warn(st.bold(title))}${st.border(`${"─".repeat(topDashes)}╮`)}`;
  const bottom = st.border(`╰${"─".repeat(inner)}╯`);
  const row = (label: string, val: string) => {
    const prefix = ` ${st.dim(padRightVisible(label, 7))} `;
    const lines = wrapText(val, Math.max(12, inner - 10));
    return lines
      .map((part, idx) => {
        const body = idx === 0 ? `${prefix}${part}` : `${" ".repeat(9)}${part}`;
        return `${st.border("│")}${padRightVisible(truncateVisible(body, inner), inner)}${st.border("│")}`;
      })
      .join("\n");
  };
  return [
    "",
    top,
    row("Tool", st.gold(st.bold(tool))),
    row("Reason", st.text(reason)),
    row("Args", st.code(short(args, 360))),
    row("Action", st.dim("[y]es · [n]o · [a]lways this session")),
    bottom,
  ].join("\n");
}

export function terminalObserver(st: Style, spinner?: Spinner, width = 80): Observer {
  const toolStarts = new Map<string, number>();
  return {
    assistant: (t) => {
      spinner?.stop();
      console.log("");
      console.log(renderMarkdown(t, st, width));
      console.log("");
    },
    toolCall: (name, args) => {
      spinner?.stop();
      toolStarts.set(name, Date.now());
      console.log(
        `${st.border("┃")} ${st.gold("⚙")} ${st.accent(st.bold(name))}  ${st.dim(short(args, Math.max(40, width - name.length - 10)))}`,
      );
      spinner?.start(`Running ${name}`);
    },
    toolResult: (name, content, isError) => {
      spinner?.stop();
      const start = toolStarts.get(name);
      const dt = start ? ` ${st.dim(`(${((Date.now() - start) / 1000).toFixed(2)}s)`)}` : "";
      const mark = isError ? st.err("✗") : st.ok("✓");
      const preview = short(
        content.replace(/\s+/g, " ").trim(),
        Math.max(40, width - name.length - 20),
      );
      console.log(
        `${st.border("┃")} ${mark} ${st.dim(name)}${dt} ${st.dim("·")} ${st.dim(preview)}`,
      );
      spinner?.start("Thinking");
    },
    notice: (m) => {
      spinner?.stop();
      console.error(`${st.warn("!")} ${st.warn(m)}`);
      spinner?.start("Thinking");
    },
  };
}

export async function runInteractive(
  deps: Omit<RunDeps, "approver" | "observer" | "signal">,
  messages: Message[],
  st: Style,
  optsOrInitial?: string | InteractiveOptions,
): Promise<void> {
  const opts: InteractiveOptions =
    typeof optsOrInitial === "string" || optsOrInitial === undefined
      ? {
          sessionDir: deps.config.session.dir,
          systemPrompt: "",
          ...(optsOrInitial ? { initial: optsOrInitial } : {}),
        }
      : optsOrInitial;

  const state: InteractiveState = {
    deps,
    messages,
    st,
    sessionDir: opts.sessionDir,
    systemPrompt: opts.systemPrompt,
    totals: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolFailures: 0 },
  };

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    completer: completeSlashCommand,
  });

  let spinner = createSpinner(state.st);
  let abort: AbortController | null = null;
  rl.on("SIGINT", () => {
    if (abort) {
      spinner.stop();
      abort.abort();
    } else {
      rl.close();
    }
  });

  const approver: Approver = async ({ tool, args, reason }) => {
    spinner.stop();
    const w = termWidth();
    console.log(renderApprovalCard(tool, reason, args, state.st, w));
    const a = (await rl.question(`  ${state.st.accent("›")} `)).trim().toLowerCase();
    spinner.start("Continuing");
    return a.startsWith("a") ? "always" : a.startsWith("y") ? "allow" : "deny";
  };

  const apiEnv = deps.config.model.api_key_env;
  console.log("");
  console.log(
    renderBanner(
      {
        model: state.deps.model,
        baseUrl: state.deps.config.model.base_url,
        ...(apiEnv ? { apiKeyEnv: apiEnv } : {}),
        apiKeySet: Boolean(apiEnv && process.env[apiEnv]),
        sessionId: state.deps.session.id,
        cwd: state.deps.ctx.cwd,
        permissions: {
          read: state.deps.config.permissions.read,
          write: state.deps.config.permissions.write,
          bash: state.deps.config.permissions.bash,
        },
        sandbox: state.deps.config.sandbox.backend,
        tools: state.deps.tools.specs().map((t) => t.name),
        theme: state.st.theme,
      },
      state.st,
      termWidth(),
    ),
  );
  console.log("");

  let pending = opts.initial;
  for (;;) {
    const w = termWidth();
    const promptPrefix = `${state.st.accent(state.st.bold(CLI_ALIAS))} ${state.st.gold("❯")} `;
    const line = pending ?? (await rl.question(promptPrefix).catch(() => "/exit"));
    pending = undefined;
    const text = line.trim();
    if (!text) continue;

    const cmdOutcome = handleSlashCommand(text, state, w);
    if (cmdOutcome === "exit") break;
    if (cmdOutcome === "handled") {
      spinner = createSpinner(state.st);
      continue;
    }

    console.log(state.st.border("─".repeat(Math.min(w, 72))));
    abort = new AbortController();
    const t0 = Date.now();
    spinner.start("Thinking");
    const result = await submit(
      {
        ...state.deps,
        approver,
        observer: terminalObserver(state.st, spinner, w),
        signal: abort.signal,
      },
      state.messages,
      text,
    );
    spinner.stop();
    abort = null;

    state.totals.turns += result.turns;
    state.totals.inputTokens += result.usage.inputTokens;
    state.totals.outputTokens += result.usage.outputTokens;
    state.totals.costUsd += result.costUsd;
    state.totals.toolFailures += result.toolFailures;

    console.log(state.st.dim(`  ${summarise(result, Date.now() - t0)}`));
    console.log(state.st.border("─".repeat(Math.min(w, 72))));
  }
  spinner.stop();
  rl.close();
}
