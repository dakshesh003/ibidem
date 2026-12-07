import type { RunDeps } from "../core/loop.js";
import { Session, hashConfig, listSessions } from "../core/session.js";
import type { Message } from "../core/types.js";
import {
  type Style,
  type ThemeName,
  makeStyle,
  padRightVisible,
  truncateVisible,
} from "./style.js";

export interface SessionTotals {
  turns: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  toolFailures: number;
}

export interface InteractiveState {
  deps: Omit<RunDeps, "approver" | "observer" | "signal">;
  messages: Message[];
  st: Style;
  sessionDir: string;
  systemPrompt: string;
  totals: SessionTotals;
  out?: (line: string) => void;
}

export const SLASH_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ["/help", "Show available commands and shortcuts"],
  ["/model [name]", "Show or switch active model (supports 'default' | 'cheap')"],
  ["/theme [name]", "Switch theme: maroon | slate | plain"],
  ["/sessions", "List saved sessions in this project"],
  ["/resume <id|last>", "Load and continue a saved session"],
  ["/fork [turn]", "Fork current session (optionally at turn N)"],
  ["/clear", "Start a fresh session with clean context"],
  ["/tools", "List available tools and permission modes"],
  ["/config", "Show active configuration summary"],
  ["/status", "Show session usage, tokens, and cost"],
  ["/exit", "Leave interactive mode (alias: /quit)"],
];

export function completeSlashCommand(line: string): [string[], string] {
  if (!line.startsWith("/")) return [[], line];
  const names = [...SLASH_COMMANDS.map(([c]) => c.split(" ")[0]!), "/quit"];
  const hits = names.filter((c) => c.startsWith(line));
  return [hits.length ? hits : names, line];
}

function resetTotals(t: SessionTotals): void {
  t.turns = 0;
  t.inputTokens = 0;
  t.outputTokens = 0;
  t.costUsd = 0;
  t.toolFailures = 0;
}

function renderHelp(st: Style, width: number): string[] {
  const lines = [st.gold(st.bold("Commands"))];
  for (const [cmd, desc] of SLASH_COMMANDS) {
    lines.push(
      `  ${st.accent(padRightVisible(cmd, 20))} ${st.dim(truncateVisible(desc, Math.max(20, width - 24)))}`,
    );
  }
  lines.push(
    `  ${st.accent(padRightVisible("Ctrl-C", 20))} ${st.dim("Abort active run, or exit when idle")}`,
  );
  lines.push(
    `  ${st.accent(padRightVisible("Tab", 20))} ${st.dim("Autocomplete /slash commands")}`,
  );
  return lines;
}

export function handleSlashCommand(
  raw: string,
  state: InteractiveState,
  width = 80,
): "exit" | "handled" | null {
  const text = raw.trim();
  if (!text.startsWith("/")) return null;
  const emit = state.out ?? ((s: string) => console.log(s));
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = (cmdRaw ?? "").toLowerCase();
  const arg = rest.join(" ").trim();
  const { st, deps } = state;

  if (cmd === "/exit" || cmd === "/quit") return "exit";

  if (cmd === "/help") {
    for (const l of renderHelp(st, width)) emit(l);
    return "handled";
  }

  if (cmd === "/model") {
    if (!arg) {
      const envName = deps.config.model.api_key_env;
      const keyState = envName
        ? process.env[envName]
          ? st.ok(`${envName} set`)
          : st.warn(`${envName} UNSET`)
        : st.dim("none");
      emit(`${st.dim("Active model:")} ${st.gold(st.bold(deps.model))}`);
      emit(
        `${st.dim("Default / Cheap:")} ${deps.config.model.default} · ${deps.config.model.cheap}`,
      );
      emit(`${st.dim("Endpoint:")} ${deps.config.model.base_url} (${keyState})`);
      return "handled";
    }
    const nextModel =
      arg === "default"
        ? deps.config.model.default
        : arg === "cheap"
          ? deps.config.model.cheap
          : arg;
    state.deps = { ...deps, model: nextModel };
    emit(`${st.ok("✓")} Model switched to ${st.gold(st.bold(nextModel))}`);
    return "handled";
  }

  if (cmd === "/theme") {
    if (!arg) {
      emit(
        `${st.dim("Active theme:")} ${st.gold(st.bold(st.theme))} ${st.dim("(maroon | slate | plain)")}`,
      );
      return "handled";
    }
    if (arg !== "maroon" && arg !== "slate" && arg !== "plain") {
      emit(st.err(`Invalid theme "${arg}". Choose: maroon, slate, or plain.`));
      return "handled";
    }
    state.st = makeStyle(arg satisfies ThemeName);
    emit(`${state.st.ok("✓")} Theme switched to ${state.st.gold(state.st.bold(arg))}`);
    return "handled";
  }

  if (cmd === "/sessions") {
    const items = listSessions(state.sessionDir);
    if (!items.length) {
      emit(st.dim("No saved sessions in this project."));
      return "handled";
    }
    emit(st.gold(st.bold(`Sessions (${items.length})`)));
    for (const s of items.slice(-15).reverse()) {
      const cur = s.id === deps.session.id ? st.accent(" *") : "  ";
      const preview = truncateVisible(s.firstUser || "(empty)", Math.max(16, width - 38));
      emit(
        `${cur} ${st.text(s.id)}  ${st.dim(`${String(s.bytes).padStart(7)} B`)}  ${st.dim(preview)}`,
      );
    }
    return "handled";
  }

  if (cmd === "/resume") {
    if (!arg) {
      emit(st.err("Usage: /resume <session-id|last>"));
      return "handled";
    }
    try {
      const opened = Session.open(state.sessionDir, arg);
      const closed = opened.closeDanglingCalls();
      state.deps = { ...deps, session: opened };
      state.messages = opened.messages();
      resetTotals(state.totals);
      emit(`${st.ok("✓")} Resumed ${st.gold(opened.id)} (${state.messages.length} messages)`);
      if (closed > 0) emit(st.warn(`Closed ${closed} interrupted tool call(s).`));
    } catch (e) {
      emit(st.err(`Could not resume: ${(e as Error).message}`));
    }
    return "handled";
  }

  if (cmd === "/fork") {
    const at = arg ? Number(arg) : undefined;
    if (arg && (!Number.isInteger(at) || (at ?? 0) < 0)) {
      emit(st.err("Usage: /fork [non-negative-turn-number]"));
      return "handled";
    }
    const forked = Session.fork(
      deps.session,
      state.sessionDir,
      at === undefined ? {} : { atUserTurn: at },
    );
    state.deps = { ...deps, session: forked };
    state.messages = forked.messages();
    resetTotals(state.totals);
    emit(`${st.ok("✓")} Forked to ${st.gold(forked.id)} (${state.messages.length} messages)`);
    return "handled";
  }

  if (cmd === "/clear") {
    const fresh = Session.create(state.sessionDir, {
      model: deps.model,
      config_hash: hashConfig(deps.config),
      cwd: deps.ctx.cwd,
    });
    fresh.append("system", { content: state.systemPrompt });
    state.deps = { ...deps, session: fresh };
    state.messages = fresh.messages();
    resetTotals(state.totals);
    emit(`${st.ok("✓")} Started fresh session ${st.gold(fresh.id)}`);
    return "handled";
  }

  if (cmd === "/tools") {
    const specs = deps.tools.specs();
    const p = deps.config.permissions;
    const classes: Record<string, string> = {
      read: p.read,
      write: p.write,
      bash: p.bash,
      network: p.network,
      ledger_status_change: p.ledger_status_change,
    };
    emit(st.gold(st.bold(`Tools (${specs.length})`)));
    for (const spec of specs) {
      const cls = deps.tools.get(spec.name)?.permission ?? "ask";
      const mode = p.tools[spec.name] ?? classes[cls] ?? "ask";
      const badge = mode === "auto" ? st.ok(mode) : mode === "deny" ? st.err(mode) : st.warn(mode);
      emit(
        `  ${st.accent(padRightVisible(spec.name, 12))} [${badge}] ${st.dim(truncateVisible(spec.description, Math.max(20, width - 24)))}`,
      );
    }
    return "handled";
  }

  if (cmd === "/config") {
    const c = deps.config;
    emit(st.gold(st.bold("Active Configuration")));
    emit(`  ${st.dim("model      :")} ${deps.model} @ ${c.model.base_url}`);
    emit(
      `  ${st.dim("limits     :")} turns=${c.limits.max_turns}, tokens=${c.limits.max_total_tokens}, wall=${c.limits.max_wall_seconds}s`,
    );
    emit(
      `  ${st.dim("permissions:")} read=${c.permissions.read}, write=${c.permissions.write}, bash=${c.permissions.bash}`,
    );
    emit(`  ${st.dim("sandbox    :")} ${c.sandbox.backend} (network=${String(c.sandbox.network)})`);
    emit(`  ${st.dim("sessionDir :")} ${state.sessionDir}`);
    emit(`  ${st.dim("theme      :")} ${st.theme}`);
    return "handled";
  }

  if (cmd === "/status") {
    const t = state.totals;
    const totalTokens = t.inputTokens + t.outputTokens;
    emit(st.gold(st.bold("Session Status")));
    emit(`  ${st.dim("session  :")} ${deps.session.id}`);
    emit(`  ${st.dim("model    :")} ${deps.model}`);
    emit(`  ${st.dim("messages :")} ${state.messages.length}`);
    emit(
      `  ${st.dim("turns    :")} ${t.turns} · tokens: ${totalTokens} · cost: $${t.costUsd.toFixed(4)} · failures: ${t.toolFailures}`,
    );
    return "handled";
  }

  emit(st.warn(`Unknown command "${cmd}". Type /help for available commands.`));
  return "handled";
}
