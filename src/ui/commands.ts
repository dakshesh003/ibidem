import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinTools } from "../builtin/tools.js";
import { compactMessages, estimateMessagesTokens, parseCompactArgs } from "../compact/index.js";
import type { Config } from "../core/config.js";
import type { Approver, RunDeps } from "../core/loop.js";
import { Session, hashConfig, listSessions } from "../core/session.js";
import { ToolRegistry } from "../core/tools.js";
import type { Message } from "../core/types.js";
import { evolveTask, reflectOnSession } from "../evolve/engine.js";
import { ExperienceLibrary } from "../evolve/library.js";
import { PROFILE_IDS, PROFILES, getProfile, type ProfileId } from "../profiles/index.js";
import { getToolsForProfile } from "../tools/index.js";
import { makeSubagentRunner } from "../tools/subagent.js";
import { createVerificationGate } from "../verify/gate.js";
import { openInteractivePalette, type PaletteItem } from "./palette.js";
import { renderContextBar } from "./statusbar.js";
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
  steerQueue?: string[];
  pendingQueue?: string[];
  subagentApprover?: Approver;
  onStop?: () => void;
  out?: (line: string) => void;
}

export type CommandCategory = "Session" | "Context" | "Configuration" | "Info" | "Exit";

export interface CommandDef {
  name: string;
  category: CommandCategory;
  description: string;
  argsHint?: string;
  aliases?: readonly string[];
}

export const COMMAND_REGISTRY: readonly CommandDef[] = [
  // Context
  {
    name: "/compact",
    category: "Context",
    argsHint: "[--preview | keep N | <focus>]",
    description: "Hermes-style archive-and-anchor context compaction",
  },
  {
    name: "/reflect",
    category: "Context",
    argsHint: "[focus]",
    description: "Distill trajectory errors/gates into Experience Library (Harness^2)",
  },
  {
    name: "/evolve",
    category: "Context",
    aliases: ["/improve"],
    argsHint: "<task>",
    description: "Run Harness^2 Propose-Probe-Compose self-improvement on a task",
  },
  {
    name: "/btw",
    category: "Session",
    argsHint: "<question>",
    description: "Ask a side question on current context without interrupting or mutating session",
  },
  {
    name: "/steer",
    category: "Session",
    aliases: ["/s"],
    argsHint: "<instruction>",
    description: "Inject mid-run guidance right after the current step/tool call",
  },
  {
    name: "/queue",
    category: "Session",
    aliases: ["/q"],
    argsHint: "[<prompt>|list|clear]",
    description: "Queue follow-up prompts while busy (or inspect/clear queue)",
  },
  {
    name: "/stop",
    category: "Session",
    description: "Abort the currently running turn cleanly",
  },
  {
    name: "/undo",
    category: "Session",
    argsHint: "[N]",
    description: "Rewind N user turns (default 1) cleanly via session fork",
  },
  {
    name: "/retry",
    category: "Session",
    description: "Rewind 1 turn and re-submit the last user prompt",
  },
  {
    name: "/clear",
    category: "Session",
    description: "Start a fresh session with clean context",
  },
  {
    name: "/sessions",
    category: "Session",
    description: "List saved sessions in this project",
  },
  {
    name: "/resume",
    category: "Session",
    argsHint: "<id|last>",
    description: "Load and continue a saved session",
  },
  {
    name: "/fork",
    category: "Session",
    argsHint: "[turn]",
    description: "Fork current session (optionally at turn N)",
  },
  // Configuration
  {
    name: "/profile",
    category: "Configuration",
    argsHint: "[default|math|sec|quant|patent|history]",
    description: "Inspect or switch agent profile live",
  },
  {
    name: "/model",
    category: "Configuration",
    argsHint: "[name|default|cheap]",
    description: "Show or switch active model",
  },
  {
    name: "/theme",
    category: "Configuration",
    argsHint: "[maroon|slate|plain]",
    description: "Switch terminal color palette",
  },
  // Info
  {
    name: "/palette",
    category: "Info",
    aliases: ["/commands"],
    description: "Open interactive searchable command palette",
  },
  {
    name: "/help",
    category: "Info",
    aliases: ["/?"],
    description: "Show categorized command reference & shortcuts",
  },
  {
    name: "/tools",
    category: "Info",
    description: "List available tools and permission modes",
  },
  {
    name: "/config",
    category: "Info",
    description: "Show active configuration summary",
  },
  {
    name: "/status",
    category: "Info",
    description: "Show context bar, session usage, tokens, and cost",
  },
  {
    name: "/library",
    category: "Info",
    description: "Inspect Harness^2 guardrails, skills, and Experience Library",
  },
  // Exit
  {
    name: "/exit",
    category: "Exit",
    aliases: ["/quit"],
    description: "Leave interactive mode",
  },
];

export const SLASH_COMMANDS: ReadonlyArray<readonly [string, string]> = COMMAND_REGISTRY.map(
  (c) => [`${c.name}${c.argsHint ? ` ${c.argsHint}` : ""}`, c.description] as const,
);

export function resolveCommandName(rawCmd: string): string {
  const low = rawCmd.toLowerCase();
  for (const c of COMMAND_REGISTRY) {
    if (c.name === low || c.aliases?.includes(low)) return c.name;
  }
  return low;
}

export function paletteItemsFromRegistry(): PaletteItem[] {
  return COMMAND_REGISTRY.map((c) => ({
    id: c.name,
    label: c.name,
    category: c.category,
    ...(c.argsHint ? { hint: c.argsHint } : {}),
    description: c.description,
  }));
}

export function completeSlashCommand(line: string): [string[], string] {
  if (!line.startsWith("/")) return [[], line];
  const names = [
    ...COMMAND_REGISTRY.map((c) => c.name),
    ...COMMAND_REGISTRY.flatMap((c) => c.aliases ?? []),
  ];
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

export function loadProfilePrompt(
  cwd: string,
  override: string,
  promptFile: string,
  profileId: ProfileId,
): string {
  const file = override
    ? resolve(cwd, override)
    : fileURLToPath(new URL(`../../prompts/${promptFile}`, import.meta.url));
  const base = readFileSync(file, "utf8").trim();
  const overlay = new ExperienceLibrary(cwd, profileId).renderPromptOverlay().text;
  const env = `Environment: working directory ${cwd}. Today is ${new Date().toISOString().slice(0, 10)}.`;
  return [base, overlay, env].filter(Boolean).join("\n\n");
}

function renderHelp(st: Style, width: number): string[] {
  const lines = [st.gold(st.bold("Command Reference"))];
  const categories: CommandCategory[] = ["Context", "Session", "Configuration", "Info", "Exit"];
  for (const cat of categories) {
    const entries = COMMAND_REGISTRY.filter((c) => c.category === cat);
    if (!entries.length) continue;
    lines.push(`  ${st.dim(st.bold(cat))}`);
    for (const c of entries) {
      const cmdCol = `${c.name}${c.argsHint ? ` ${c.argsHint}` : ""}`;
      lines.push(
        `    ${st.accent(padRightVisible(cmdCol, 28))} ${st.dim(truncateVisible(c.description, Math.max(18, width - 34)))}`,
      );
    }
  }
  lines.push(`  ${st.dim(st.bold("Shortcuts"))}`);
  lines.push(
    `    ${st.accent(padRightVisible("Ctrl-P / Ctrl-K / /", 28))} ${st.dim("Open interactive command palette")}`,
  );
  lines.push(
    `    ${st.accent(padRightVisible("Tab", 28))} ${st.dim("Autocomplete /slash commands")}`,
  );
  lines.push(
    `    ${st.accent(padRightVisible("Ctrl-C", 28))} ${st.dim("Abort active run, or exit when idle")}`,
  );
  return lines;
}

export function rebuildSessionDeps(
  state: InteractiveState,
  nextSession: Session,
  opts: { config?: Config; tools?: ToolRegistry; model?: string; keepMessages?: boolean } = {},
): void {
  const prev = state.deps;
  const config = opts.config ?? prev.config;
  const tools = opts.tools ?? prev.tools;
  const model = opts.model ?? prev.model;
  const stopGate = config.verify.enabled
    ? createVerificationGate({
        profileId: config.agent.profile,
        session: nextSession,
        maxAttempts: config.verify.max_attempts,
      })
    : undefined;

  const nextDeps: Omit<RunDeps, "approver" | "observer" | "signal"> = {
    ...prev,
    config,
    tools,
    model,
    session: nextSession,
    ctx: {
      ...prev.ctx,
      config,
      subagentRunner: makeSubagentRunner({
        provider: prev.provider,
        tools,
        permissions: prev.permissions,
        config,
        cwd: prev.ctx.cwd,
        sandbox: prev.ctx.sandbox,
        model,
        ...(state.subagentApprover ? { approver: state.subagentApprover } : {}),
      }),
    },
  };
  if (stopGate) nextDeps.stopGate = stopGate;
  else delete nextDeps.stopGate;

  state.deps = nextDeps;
  if (!opts.keepMessages) {
    state.messages = nextSession.messages();
  }
}

function switchProfileLive(profileId: ProfileId, state: InteractiveState): void {
  const profile = getProfile(profileId);
  const { deps } = state;
  const nextConfig = {
    ...deps.config,
    agent: { ...deps.config.agent, profile: profile.id },
  };
  const nextRegistry = new ToolRegistry();
  for (const t of getToolsForProfile(profile.id, builtinTools)) nextRegistry.register(t);
  const nextPrompt = loadProfilePrompt(
    deps.ctx.cwd,
    nextConfig.agent.system_prompt_file,
    profile.promptFile,
    profile.id,
  );
  const fresh = Session.create(state.sessionDir, {
    model: deps.model,
    config_hash: hashConfig(nextConfig),
    cwd: deps.ctx.cwd,
  });
  fresh.append("system", { content: nextPrompt });

  rebuildSessionDeps(state, fresh, { config: nextConfig, tools: nextRegistry });
  state.systemPrompt = nextPrompt;
  resetTotals(state.totals);
}

/** Hermes `/btw`: ephemeral read-only side question without mutating session history. */
export async function runBtwQuestion(
  question: string,
  state: InteractiveState,
  width = 80,
  signal?: AbortSignal,
): Promise<void> {
  const emit = state.out ?? ((s: string) => console.log(s));
  const q = question.trim();
  if (!q) {
    emit(state.st.err("Usage: /btw <side question>"));
    return;
  }
  const sys = state.messages.find((m) => m.role === "system");
  const nonSystem = state.messages.filter((m) => m.role !== "system");
  while (nonSystem.length > 0) {
    const last = nonSystem[nonSystem.length - 1]!;
    if (last.role === "assistant" && last.tool_calls?.length) {
      nonSystem.pop();
      continue;
    }
    if (last.role === "tool") {
      let asstIdx = nonSystem.length - 1;
      while (asstIdx >= 0 && nonSystem[asstIdx]?.role === "tool") asstIdx--;
      const asst = asstIdx >= 0 ? nonSystem[asstIdx] : undefined;
      const expected = asst?.role === "assistant" ? (asst.tool_calls?.length ?? 0) : 0;
      const actual = nonSystem.length - 1 - asstIdx;
      if (!asst || asst.role !== "assistant" || actual < expected) {
        nonSystem.splice(Math.max(0, asstIdx));
        continue;
      }
    }
    break;
  }
  let start = Math.max(0, nonSystem.length - 24);
  while (start < nonSystem.length && nonSystem[start]?.role === "tool") {
    start++;
  }
  const recent = nonSystem.slice(start);
  const snapshot: Message[] = [
    ...(sys ? [sys] : []),
    ...recent,
    {
      role: "user",
      content: `[Ephemeral /btw side question — answer concisely in plain prose using the context above; do NOT attempt tool calls]: ${q}`,
    },
  ];
  const taskModel = state.deps.config.tasks.btw;
  const model =
    taskModel === "cheap"
      ? state.deps.config.model.cheap
      : taskModel && taskModel !== "default"
        ? taskModel
        : state.deps.model;
  const res = await state.deps.provider.chat({
    model,
    tools: [],
    messages: snapshot,
    ...(signal ? { signal } : {}),
  });
  const ans = (res.message.content ?? "(no answer)").trim();
  const bar = state.st.border("─".repeat(Math.min(Math.max(24, width), 72)));
  emit("");
  emit(
    `${state.st.gold(state.st.bold("[btw]"))} ${state.st.dim(truncateVisible(q, Math.max(20, width - 10)))}`,
  );
  emit(bar);
  emit(state.st.text(ans));
  emit(bar);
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
  const cmd = resolveCommandName(cmdRaw ?? "");
  const arg = rest.join(" ").trim();
  const { st, deps } = state;

  if (cmd === "/exit") return "exit";

  if (cmd === "/help") {
    for (const l of renderHelp(st, width)) emit(l);
    return "handled";
  }

  if (cmd === "/profile") {
    if (!arg) {
      const active = getProfile(deps.config.agent.profile);
      emit(`${st.dim("Active profile:")} ${st.gold(st.bold(active.id))} — ${active.title}`);
      emit(
        `${st.dim("Tools:")} ${deps.tools
          .specs()
          .map((t) => t.name)
          .join(", ")}`,
      );
      emit(
        `${st.dim("Verify gate:")} ${deps.config.verify.enabled ? `on (max ${deps.config.verify.max_attempts})` : "off"} · ${st.dim(`Available: ${PROFILE_IDS.join(", ")}`)}`,
      );
      return "handled";
    }
    try {
      const next = getProfile(arg);
      switchProfileLive(next.id, state);
      emit(
        `${st.ok("✓")} Switched to profile ${st.gold(st.bold(next.id))} (${next.title}) · fresh session ${st.gold(state.deps.session.id)}`,
      );
      emit(
        `  ${st.dim("Tools:")} ${state.deps.tools
          .specs()
          .map((t) => t.name)
          .join(", ")}`,
      );
    } catch (e) {
      emit(st.err((e as Error).message));
    }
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
    rebuildSessionDeps(state, deps.session, { model: nextModel, keepMessages: true });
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
      rebuildSessionDeps(state, opened);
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
    rebuildSessionDeps(state, forked);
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
    rebuildSessionDeps(state, fresh);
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
        `  ${st.accent(padRightVisible(spec.name, 16))} [${badge}] ${st.dim(truncateVisible(spec.description, Math.max(20, width - 28)))}`,
      );
    }
    return "handled";
  }

  if (cmd === "/config") {
    const c = deps.config;
    emit(st.gold(st.bold("Active Configuration")));
    emit(`  ${st.dim("profile    :")} ${c.agent.profile}`);
    emit(`  ${st.dim("model      :")} ${deps.model} @ ${c.model.base_url}`);
    emit(
      `  ${st.dim("limits     :")} turns=${c.limits.max_turns}, tokens=${c.limits.max_total_tokens}, wall=${c.limits.max_wall_seconds}s`,
    );
    emit(
      `  ${st.dim("permissions:")} read=${c.permissions.read}, write=${c.permissions.write}, bash=${c.permissions.bash}`,
    );
    emit(
      `  ${st.dim("verify     :")} ${c.verify.enabled ? `on (max ${c.verify.max_attempts})` : "off"}`,
    );
    emit(`  ${st.dim("sandbox    :")} ${c.sandbox.backend} (network=${String(c.sandbox.network)})`);
    emit(`  ${st.dim("sessionDir :")} ${state.sessionDir}`);
    emit(`  ${st.dim("theme      :")} ${st.theme}`);
    return "handled";
  }

  if (cmd === "/status") {
    const t = state.totals;
    const totalTokens = t.inputTokens + t.outputTokens;
    const ctxTokens = estimateMessagesTokens(state.messages);
    const limit = deps.config.compact.auto_threshold_tokens || 128_000;
    const bar = renderContextBar((ctxTokens / limit) * 100, st, 10);
    emit(st.gold(st.bold("Session Status")));
    emit(`  ${st.dim("session  :")} ${deps.session.id} (profile=${deps.config.agent.profile})`);
    emit(`  ${st.dim("model    :")} ${deps.model}`);
    emit(
      `  ${st.dim("context  :")} ${bar} (${ctxTokens} / ${limit} est. tok · ${state.messages.length} msgs)`,
    );
    emit(
      `  ${st.dim("turns    :")} ${t.turns} · tokens: ${totalTokens} · cost: $${t.costUsd.toFixed(4)} · failures: ${t.toolFailures}`,
    );
    return "handled";
  }

  if (cmd === "/library") {
    const lib = new ExperienceLibrary(deps.ctx.cwd, deps.config.agent.profile);
    const tree = lib.readTree();
    const entries = lib.listEntries();
    emit(st.gold(st.bold(`Experience Library (${deps.config.agent.profile})`)));
    emit(`  ${st.dim("path       :")} ${lib.root}`);
    emit(
      `  ${st.dim("guardrails :")} ${tree.guardrails.length} / ${deps.config.evolve.max_guardrail_chars} chars`,
    );
    emit(`  ${st.dim("skills     :")} ${Object.keys(tree.skills).join(", ") || "none"}`);
    emit(`  ${st.dim("lessons    :")} ${entries.length}`);
    for (const e of entries.slice(-5).reverse()) {
      emit(`  ${st.accent("•")} ${st.text(e.id)} [${st.dim(e.verdict)}] ${st.dim(e.cue)}`);
      emit(`    ${st.dim(e.lesson)}`);
    }
    return "handled";
  }

  if (cmd === "/stop") {
    if (state.onStop) {
      state.onStop();
      emit(st.warn("Abort requested for active turn."));
    } else {
      emit(st.dim("No active turn is running."));
    }
    return "handled";
  }

  if (cmd === "/steer") {
    if (!arg) {
      emit(st.err("Usage: /steer <mid-run instruction>"));
      return "handled";
    }
    if (state.steerQueue) {
      state.steerQueue.push(arg);
      emit(`${st.ok("✓")} Steer queued for next step: ${st.dim(arg)}`);
    } else if (state.pendingQueue) {
      state.pendingQueue.push(arg);
      emit(`${st.ok("✓")} Queued prompt: ${st.dim(arg)}`);
    } else {
      emit(st.warn("Steer is only active during an interactive run."));
    }
    return "handled";
  }

  if (cmd === "/queue") {
    const q = state.pendingQueue ?? [];
    if (!arg || arg === "list") {
      if (!q.length) {
        emit(st.dim("Prompt queue is empty."));
      } else {
        emit(st.gold(st.bold(`Queued Prompts (${q.length})`)));
        q.forEach((item, idx) => emit(`  ${st.accent(String(idx + 1))}. ${st.text(item)}`));
      }
      return "handled";
    }
    if (arg === "clear") {
      q.length = 0;
      emit(`${st.ok("✓")} Cleared prompt queue.`);
      return "handled";
    }
    if (state.pendingQueue) {
      state.pendingQueue.push(arg);
      emit(`${st.ok("✓")} Queued (#${state.pendingQueue.length}): ${st.dim(arg)}`);
    } else {
      emit(st.warn("Prompt queue is only available in interactive mode."));
    }
    return "handled";
  }

  if (cmd === "/undo") {
    const n = arg ? Number(arg) : 1;
    if (!Number.isInteger(n) || n < 1) {
      emit(st.err("Usage: /undo [positive-turn-count]"));
      return "handled";
    }
    const userCount = deps.session.events.filter((e) => e.type === "user").length;
    if (userCount === 0) {
      emit(st.dim("Nothing to undo in current session."));
      return "handled";
    }
    const keepTurns = Math.max(0, userCount - n);
    const rewound = Session.fork(deps.session, state.sessionDir, { atUserTurn: keepTurns });
    rebuildSessionDeps(state, rewound);
    resetTotals(state.totals);
    emit(
      `${st.ok("✓")} Rewound ${Math.min(n, userCount)} turn(s) → ${st.gold(rewound.id)} (${keepTurns} user turns kept)`,
    );
    return "handled";
  }

  if (cmd === "/retry") {
    const users = deps.session.events.filter((e) => e.type === "user");
    const last = users.at(-1);
    if (!last || typeof last.content !== "string") {
      emit(st.dim("No previous user prompt to retry."));
      return "handled";
    }
    const lastText = last.content;
    const rewound = Session.fork(deps.session, state.sessionDir, {
      atUserTurn: Math.max(0, users.length - 1),
    });
    rebuildSessionDeps(state, rewound);
    resetTotals(state.totals);
    if (state.pendingQueue) {
      state.pendingQueue.unshift(lastText);
      emit(`${st.ok("✓")} Rewound 1 turn and re-queued last prompt.`);
    } else {
      emit(`${st.ok("✓")} Rewound 1 turn: "${truncateVisible(lastText, 60)}"`);
    }
    return "handled";
  }

  if (cmd === "/palette") {
    emit(st.dim("Command palette requires an interactive TTY. Showing /help instead:"));
    for (const l of renderHelp(st, width)) emit(l);
    return "handled";
  }

  emit(st.warn(`Unknown command "${cmd}". Type /help or /palette for available commands.`));
  return "handled";
}

async function runPaletteFlow(
  state: InteractiveState,
  width: number,
  initialQuery = "",
): Promise<"exit" | "handled"> {
  const { st, deps } = state;
  const pick = await openInteractivePalette(
    paletteItemsFromRegistry(),
    { title: "Ibidem Command Palette", initialQuery, width },
    st,
  );
  if (!pick) return "handled";

  if (pick.id === "/profile") {
    const pPick = await openInteractivePalette(
      PROFILE_IDS.map((id) => ({
        id,
        label: id,
        hint: id === deps.config.agent.profile ? "(active)" : "",
        description: PROFILES[id].title,
      })),
      { title: "Select Research Profile", width, filterable: true },
      st,
    );
    return pPick
      ? (handleSlashCommand(`/profile ${pPick.id}`, state, width) as "handled")
      : "handled";
  }

  if (pick.id === "/theme") {
    const tPick = await openInteractivePalette(
      (["maroon", "slate", "plain"] as const).map((t) => ({
        id: t,
        label: t,
        hint: t === st.theme ? "(active)" : "",
        description:
          t === "maroon"
            ? "Archival Crimson & gold"
            : t === "slate"
              ? "Scholarly Steel & cyan"
              : "No ANSI colors",
      })),
      { title: "Select Theme", width, filterable: false },
      st,
    );
    return tPick
      ? (handleSlashCommand(`/theme ${tPick.id}`, state, width) as "handled")
      : "handled";
  }

  if (pick.id === "/model") {
    const mPick = await openInteractivePalette(
      [
        {
          id: "default",
          label: deps.config.model.default,
          hint: "default",
          description: "Primary reasoning model",
        },
        {
          id: "cheap",
          label: deps.config.model.cheap,
          hint: "cheap",
          description: "Fast / compaction model",
        },
      ],
      { title: "Select Model Preset", width, filterable: true },
      st,
    );
    return mPick
      ? (handleSlashCommand(`/model ${mPick.id}`, state, width) as "handled")
      : "handled";
  }

  if (pick.id === "/resume") {
    const sessions = listSessions(state.sessionDir).slice(-20).reverse();
    if (!sessions.length) {
      (state.out ?? console.log)(st.dim("No saved sessions in this project."));
      return "handled";
    }
    const sPick = await openInteractivePalette(
      sessions.map((s) => ({
        id: s.id,
        label: s.id,
        hint: `${s.bytes} B`,
        description: s.firstUser || "(empty)",
      })),
      { title: "Resume Session", width, filterable: true },
      st,
    );
    return sPick
      ? (handleSlashCommand(`/resume ${sPick.id}`, state, width) as "handled")
      : "handled";
  }

  if (pick.id === "/compact") {
    const cPick = await openInteractivePalette(
      [
        {
          id: "/compact --preview",
          label: "/compact --preview",
          description: "Dry-run token & anchor preview",
        },
        { id: "/compact", label: "/compact", description: "Compact middle turns now" },
        {
          id: "/compact keep 1",
          label: "/compact keep 1",
          description: "Compact all but the latest turn",
        },
      ],
      { title: "Context Compaction", width, filterable: false },
      st,
    );
    return cPick
      ? ((await handleAsyncSlashCommand(cPick.id, state, width)) as "handled")
      : "handled";
  }

  if (pick.id === "/palette") return "handled";
  const res = await handleAsyncSlashCommand(pick.id, state, width);
  return res === "exit" ? "exit" : "handled";
}

export async function handleAsyncSlashCommand(
  raw: string,
  state: InteractiveState,
  width = 80,
): Promise<"exit" | "handled" | null> {
  const text = raw.trim();
  if (text === "/") {
    if (process.stdin.isTTY && process.stdout.isTTY) return runPaletteFlow(state, width);
    return handleSlashCommand("/help", state, width);
  }
  if (!text.startsWith("/")) return null;
  const [cmdRaw, ...rest] = text.split(/\s+/);
  const cmd = resolveCommandName(cmdRaw ?? "");

  if (cmd === "/btw") {
    await runBtwQuestion(rest.join(" "), state, width);
    return "handled";
  }

  if (cmd === "/palette") {
    if (process.stdin.isTTY && process.stdout.isTTY) {
      return runPaletteFlow(state, width, rest.join(" "));
    }
    return handleSlashCommand("/palette", state, width);
  }

  if (cmd === "/reflect") {
    const emit = state.out ?? ((s: string) => console.log(s));
    const res = await reflectOnSession({
      events: state.deps.session.events,
      cwd: state.deps.ctx.cwd,
      config: state.deps.config,
      profileId: state.deps.config.agent.profile,
      provider: state.deps.provider,
      ...(rest.length ? { focus: rest.join(" ") } : {}),
    });
    if (res.status === "no_entry" || !res.record) {
      emit(state.st.dim("No new harness lesson warranted by current trajectory (NO_ENTRY)."));
      return "handled";
    }
    emit(
      `${state.st.ok("✓")} Recorded Harness² lesson ${state.st.gold(res.record.entryId)} (${res.record.confidence})`,
    );
    emit(`  ${state.st.dim("cue   :")} ${res.record.cue}`);
    emit(`  ${state.st.dim("lesson:")} ${res.record.lesson}`);
    return "handled";
  }

  if (cmd === "/evolve") {
    const emit = state.out ?? ((s: string) => console.log(s));
    const task = rest.join(" ").trim();
    if (!task) {
      emit(state.st.err("Usage: /evolve <task prompt>"));
      return "handled";
    }
    emit(
      state.st.dim(
        `Running Harness² Propose-Probe-Compose (${state.deps.config.agent.profile})...`,
      ),
    );
    const res = await evolveTask({
      task,
      basePrompt: state.systemPrompt,
      deps: state.deps,
      cwd: state.deps.ctx.cwd,
      profileId: state.deps.config.agent.profile,
    });
    for (const c of res.candidates) {
      emit(
        `  ${state.st.accent(c.anonId)} (${c.label}) · score=${c.score} · failures=${c.result.toolFailures} · verifyGates=${c.digest.verifyGates}`,
      );
    }
    emit(`${state.st.ok("✓")} Adopted ${state.st.gold(res.adoptedLabel)} — ${res.reason}`);
    return "handled";
  }

  if (cmd !== "/compact") return handleSlashCommand(raw, state, width);

  const emit = state.out ?? ((s: string) => console.log(s));
  const { st, deps } = state;
  const parsed = parseCompactArgs(rest.join(" "), deps.config.compact.protect_last_turns);
  const outcome = await compactMessages({
    messages: state.messages,
    config: deps.config,
    profileId: deps.config.agent.profile,
    args: parsed,
    provider: deps.provider,
    session: deps.session,
    sessionDir: state.sessionDir,
  });

  if (outcome.status === "nothing_to_do") {
    emit(st.dim(outcome.note ?? "Nothing to compact."));
    return "handled";
  }
  if (outcome.status === "preview") {
    emit(st.gold(st.bold("Compaction Preview")));
    emit(
      `  ${st.dim("messages:")} ${outcome.beforeCount} → ~${outcome.afterCount} · ${st.dim("tokens:")} ~${outcome.beforeTokens} → ~${outcome.afterTokens} · pruned tools: ${outcome.prunedCount}`,
    );
    if (outcome.anchors) emit(st.dim(outcome.anchors));
    return "handled";
  }

  state.messages = outcome.messages;
  emit(
    `${st.ok("✓")} Compacted ${outcome.beforeCount} → ${outcome.afterCount} messages (~${outcome.beforeTokens} → ~${outcome.afterTokens} tokens, ${outcome.prunedCount} tool outputs pruned${outcome.usedLlm ? ", LLM summary" : ", deterministic fallback"}).`,
  );
  return "handled";
}
