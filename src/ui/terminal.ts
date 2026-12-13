import { emitKeypressEvents, type Key } from "node:readline";
import { createInterface } from "node:readline/promises";
import { estimateMessagesTokens } from "../compact/index.js";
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
import {
  completeSlashCommand,
  handleAsyncSlashCommand,
  resolveCommandName,
  runBtwQuestion,
  type InteractiveState,
} from "./commands.js";
import { renderMarkdown } from "./markdown.js";
import { createSpinner, type Spinner } from "./spinner.js";
import { renderStatusBar, renderTurnFooter, TurnToolTracker } from "./statusbar.js";
import { padRightVisible, termWidth, truncateVisible, wrapText, type Style } from "./style.js";

export interface InteractiveOptions {
  sessionDir: string;
  systemPrompt: string;
  initial?: string;
  subagentApprover?: Approver;
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

async function askLine(
  promptPrefix: string,
  opts: {
    completer?: (line: string) => [string[], string];
    history?: string[];
    signal?: AbortSignal;
    onPaletteShortcut?: boolean;
    onSigint?: () => void;
  } = {},
): Promise<string | null> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    ...(opts.completer ? { completer: opts.completer } : {}),
    ...(opts.history ? { history: [...opts.history] } : {}),
  });
  let paletteTriggered = false;
  let onKey: ((_str: string, key: Key) => void) | undefined;
  if (opts.onPaletteShortcut && process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    onKey = (_str: string, key: Key) => {
      if (key?.ctrl && (key.name === "p" || key.name === "k")) {
        paletteTriggered = true;
        rl.write("", { ctrl: true, name: "u" });
        rl.write("\n");
      }
    };
    process.stdin.on("keypress", onKey);
  }
  const onSigint = () => {
    opts.onSigint?.();
    rl.close();
  };
  rl.once("SIGINT", onSigint);
  try {
    const ans = opts.signal
      ? await rl.question(promptPrefix, { signal: opts.signal })
      : await rl.question(promptPrefix);
    if (paletteTriggered) return "/palette";
    if (opts.history) {
      const trimmed = ans.trim();
      if (trimmed && opts.history[0] !== trimmed) {
        opts.history.unshift(trimmed);
        if (opts.history.length > 200) opts.history.pop();
      }
    }
    return ans;
  } catch {
    return paletteTriggered ? "/palette" : null;
  } finally {
    if (onKey) process.stdin.off("keypress", onKey);
    rl.off("SIGINT", onSigint);
    rl.close();
  }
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

export function terminalObserver(
  st: Style,
  spinner?: Spinner,
  width = 80,
  tracker?: TurnToolTracker,
  opts?: { onStreamingChange?: (streaming: boolean) => void; canSpin?: () => boolean },
): Observer {
  const toolStarts = new Map<string, number[]>();
  let streamingLineOpen = false;
  const setStreaming = (v: boolean) => {
    if (streamingLineOpen === v) return;
    streamingLineOpen = v;
    opts?.onStreamingChange?.(v);
  };
  const maybeSpin = (label: string) => {
    if (opts?.canSpin ? opts.canSpin() : true) spinner?.start(label);
  };
  return {
    assistantDelta: (delta) => {
      spinner?.stop();
      if (!streamingLineOpen) {
        setStreaming(true);
        process.stdout.write("\n");
      }
      process.stdout.write(delta);
    },
    assistantDone: () => {
      if (streamingLineOpen) {
        process.stdout.write("\n\n");
        setStreaming(false);
      }
    },
    assistant: (t) => {
      spinner?.stop();
      console.log("");
      console.log(renderMarkdown(t, st, width));
      console.log("");
    },
    toolCall: (name, args) => {
      spinner?.stop();
      if (streamingLineOpen) {
        process.stdout.write("\n");
        setStreaming(false);
      }
      const queue = toolStarts.get(name) ?? [];
      queue.push(Date.now());
      toolStarts.set(name, queue);
      console.log(
        `${st.border("┃")} ${st.gold("⚙")} ${st.accent(st.bold(name))}  ${st.dim(short(args, Math.max(40, width - name.length - 10)))}`,
      );
      maybeSpin(`Running ${name}`);
    },
    toolResult: (name, content, isError) => {
      spinner?.stop();
      tracker?.record(name, isError);
      const start = toolStarts.get(name)?.shift();
      const dt = start ? ` ${st.dim(`(${((Date.now() - start) / 1000).toFixed(2)}s)`)}` : "";
      const mark = isError ? st.err("✗") : st.ok("✓");
      const preview = short(
        content.replace(/\s+/g, " ").trim(),
        Math.max(40, width - name.length - 20),
      );
      console.log(
        `${st.border("┃")} ${mark} ${st.dim(name)}${dt} ${st.dim("·")} ${st.dim(preview)}`,
      );
      maybeSpin("Thinking");
    },
    notice: (m) => {
      spinner?.stop();
      console.error(`${st.warn("!")} ${st.warn(m)}`);
      maybeSpin("Thinking");
    },
  };
}

/**
 * Handle commands typed while a turn is actively running (`/btw`, `/steer`, `/queue`, `/stop`,
 * or plain text auto-queued as next turn).
 */
export function handleMidRunSubmission(
  rawLine: string,
  state: InteractiveState,
  abort: AbortController,
  spinner?: Spinner,
  width = 80,
  canSpin?: () => boolean,
): void {
  const text = rawLine.trim();
  if (!text) return;
  const emit = state.out ?? ((s: string) => console.log(s));
  const { st } = state;
  const spin = (label: string) => {
    if (!abort.signal.aborted && (canSpin ? canSpin() : true)) spinner?.start(label);
  };

  if (text.startsWith("/")) {
    const [cmdRaw, ...rest] = text.split(/\s+/);
    const cmd = resolveCommandName(cmdRaw ?? "");
    const arg = rest.join(" ").trim();
    if (cmd === "/stop") {
      spinner?.stop();
      abort.abort();
      emit(st.warn("Interrupted active run (/stop)."));
      return;
    }
    if (cmd === "/steer") {
      if (!arg) {
        emit(st.err("Usage: /steer <instruction>"));
        return;
      }
      state.steerQueue?.push(arg);
      spinner?.stop();
      emit(`${st.ok("✓")} ${st.gold("[steer]")} queued for next step: ${st.dim(arg)}`);
      spin("Thinking");
      return;
    }
    if (cmd === "/btw") {
      if (!arg) {
        emit(st.err("Usage: /btw <side question>"));
        return;
      }
      spinner?.stop();
      emit(`${st.dim("Checking /btw side question in background...")}`);
      spin("Thinking");
      const btwState: InteractiveState = {
        ...state,
        out: (line) => {
          spinner?.stop();
          emit(line);
        },
      };
      void runBtwQuestion(arg, btwState, width, abort.signal)
        .catch((e: unknown) => {
          if (!abort.signal.aborted) {
            spinner?.stop();
            emit(st.err(`/btw failed: ${(e as Error).message}`));
          }
        })
        .finally(() => {
          spin("Thinking");
        });
      return;
    }
    if (cmd === "/queue") {
      if (!arg || arg === "list") {
        const items = state.pendingQueue ?? [];
        emit(
          items.length
            ? st.dim(`Queued (${items.length}): ${items.join(" | ")}`)
            : st.dim("Queue is empty."),
        );
        return;
      }
      if (arg === "clear") {
        if (state.pendingQueue) state.pendingQueue.length = 0;
        emit(st.ok("✓ Cleared queue."));
        return;
      }
      state.pendingQueue?.push(arg);
      emit(
        `${st.ok("✓")} ${st.gold(`[queued #${state.pendingQueue?.length ?? 1}]`)} ${st.dim(arg)}`,
      );
      return;
    }
    emit(st.warn(`Mid-run supports /btw, /steer, /queue, /stop (plain text auto-queues).`));
    return;
  }

  state.pendingQueue?.push(text);
  spinner?.stop();
  emit(`${st.ok("✓")} ${st.gold(`[queued #${state.pendingQueue?.length ?? 1}]`)} ${st.dim(text)}`);
  spin("Thinking");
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

  const steerQueue: string[] = [];
  const pendingQueue: string[] = [];
  const cmdHistory: string[] = [];
  let spinner = createSpinner(st);
  let abort: AbortController | null = null;
  let midRunPaused = false;
  let isStreaming = false;
  let midRunDraft = "";

  const canSpin = () => Boolean(abort && !abort.signal.aborted && !midRunPaused && !isStreaming);

  const state: InteractiveState = {
    deps,
    messages,
    st,
    sessionDir: opts.sessionDir,
    systemPrompt: opts.systemPrompt,
    ...(opts.subagentApprover ? { subagentApprover: opts.subagentApprover } : {}),
    totals: { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, toolFailures: 0 },
    steerQueue,
    pendingQueue,
    onStop: () => abort?.abort(),
  };

  let onMidRunKeypress: ((str: string, key: Key) => void) | undefined;
  if (process.stdin.isTTY) {
    emitKeypressEvents(process.stdin);
    onMidRunKeypress = (str: string, key: Key) => {
      if (!abort || midRunPaused) return;
      if (key?.ctrl && key.name === "c") {
        midRunDraft = "";
        spinner.setDraft("");
        spinner.stop();
        abort.abort();
        return;
      }
      if (key?.name === "escape" || (key?.ctrl && key.name === "u")) {
        midRunDraft = "";
        spinner.setDraft("");
        return;
      }
      if (key?.name === "backspace") {
        if (midRunDraft.length > 0) {
          midRunDraft = midRunDraft.slice(0, -1);
          spinner.setDraft(midRunDraft);
        }
        return;
      }
      if (key?.name === "return" || key?.name === "enter") {
        const line = midRunDraft;
        midRunDraft = "";
        spinner.setDraft("");
        handleMidRunSubmission(line, state, abort, spinner, termWidth(), canSpin);
        return;
      }
      if (str && !key?.ctrl && !key?.meta && !hasControlChar(str)) {
        midRunDraft += str;
        spinner.setDraft(midRunDraft);
      }
    };
    process.stdin.on("keypress", onMidRunKeypress);
  }

  const setMidRunRaw = (active: boolean) => {
    if (!process.stdin.isTTY) return;
    if (active) {
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
    } else {
      process.stdin.setRawMode?.(false);
      process.stdin.pause();
    }
  };

  const approver: Approver = async ({ tool, args, reason }) => {
    midRunPaused = true;
    setMidRunRaw(false);
    spinner.stop();
    try {
      const w = termWidth();
      console.log(renderApprovalCard(tool, reason, args, state.st, w));
      const ans = await askLine(`  ${state.st.accent("›")} `, {
        ...(abort ? { signal: abort.signal, onSigint: () => abort?.abort() } : {}),
      });
      if (ans === null || abort?.signal.aborted) return "deny";
      const a = ans.trim().toLowerCase();
      return a.startsWith("a") ? "always" : a.startsWith("y") ? "allow" : "deny";
    } finally {
      midRunPaused = false;
      if (abort && !abort.signal.aborted) {
        setMidRunRaw(true);
        if (canSpin()) spinner.start("Continuing");
      }
    }
  };

  try {
    const apiEnv = deps.config.model.api_key_env;
    console.log("");
    console.log(
      renderBanner(
        {
          model: state.deps.model,
          profile: state.deps.config.agent.profile,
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
      if (pending === undefined && pendingQueue.length > 0) {
        pending = pendingQueue.shift();
      }
      const w = termWidth();
      if (!pending) {
        const bar = renderStatusBar(
          {
            profile: state.deps.config.agent.profile,
            model: state.deps.model,
            contextTokens: estimateMessagesTokens(state.messages),
            contextLimitTokens: state.deps.config.compact.auto_threshold_tokens || 128_000,
            verifyEnabled: state.deps.config.verify.enabled,
            turns: state.totals.turns,
            costUsd: state.totals.costUsd,
          },
          state.st,
          w,
        );
        console.log(bar);
      }
      const promptPrefix = `${state.st.accent(state.st.bold(CLI_ALIAS))} ${state.st.gold("❯")} `;
      let line: string;
      if (pending !== undefined) {
        line = pending;
        pending = undefined;
      } else {
        const asked = await askLine(promptPrefix, {
          completer: completeSlashCommand,
          history: cmdHistory,
          onPaletteShortcut: true,
        });
        if (asked === null) break;
        line = asked;
      }
      const text = line.trim();
      if (!text) continue;

      const cmdOutcome = await handleAsyncSlashCommand(text, state, w);
      if (cmdOutcome === "exit") break;
      if (cmdOutcome === "handled") {
        spinner = createSpinner(state.st);
        continue;
      }

      console.log(state.st.border("─".repeat(Math.min(w, 72))));
      abort = new AbortController();
      midRunDraft = "";
      isStreaming = false;
      const t0 = Date.now();
      const tracker = new TurnToolTracker();
      spinner.start("Thinking");
      setMidRunRaw(true);
      let result;
      try {
        result = await submit(
          {
            ...state.deps,
            approver,
            observer: terminalObserver(state.st, spinner, w, tracker, {
              onStreamingChange: (s) => {
                isStreaming = s;
              },
              canSpin,
            }),
            signal: abort.signal,
            pullSteer: () => steerQueue.splice(0),
          },
          state.messages,
          text,
        );
      } finally {
        setMidRunRaw(false);
        isStreaming = false;
        midRunDraft = "";
        spinner.setDraft("");
        spinner.stop();
        abort = null;
      }

      state.totals.turns += result.turns;
      state.totals.inputTokens += result.usage.inputTokens;
      state.totals.outputTokens += result.usage.outputTokens;
      state.totals.costUsd += result.costUsd;
      state.totals.toolFailures += result.toolFailures;

      console.log(renderTurnFooter(result, tracker, Date.now() - t0, state.st, w));
      console.log(state.st.border("─".repeat(Math.min(w, 72))));
    }
  } finally {
    spinner.stop();
    if (onMidRunKeypress) process.stdin.off("keypress", onMidRunKeypress);
    setMidRunRaw(false);
  }
}
