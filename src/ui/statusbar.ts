import type { RunResult } from "../core/loop.js";
import type { ProfileId } from "../profiles/index.js";
import { truncateVisible, type Style } from "./style.js";

export interface StatusBarSnapshot {
  profile: ProfileId;
  model: string;
  contextTokens: number;
  contextLimitTokens: number;
  verifyEnabled: boolean;
  turns: number;
  costUsd: number;
}

export function formatTokensCompact(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

/** Hermes-style context bar: `[████░░░░░░] 40%`. */
export function renderContextBar(percentUsed: number, st: Style, barWidth = 8): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percentUsed)));
  const filled = Math.round((clamped / 100) * barWidth);
  const bar = "█".repeat(filled) + "░".repeat(Math.max(0, barWidth - filled));
  const barText = `[${bar}]`;
  const coloredBar =
    clamped >= 80 ? st.err(barText) : clamped >= 50 ? st.warn(barText) : st.ok(barText);
  return `${coloredBar} ${st.dim(`${clamped}%`)}`;
}

/** Single-line Hermes-style status bar rendered above the interactive prompt. */
export function renderStatusBar(snap: StatusBarSnapshot, st: Style, width = 80): string {
  const limit = Math.max(1, snap.contextLimitTokens);
  const pct = (snap.contextTokens / limit) * 100;
  const bar = renderContextBar(pct, st, width >= 72 ? 8 : 5);
  const parts = [
    `${st.accent(snap.profile)}`,
    `${st.gold(snap.model)}`,
    `ctx ${bar} ${st.dim(`(${formatTokensCompact(snap.contextTokens)})`)}`,
    snap.verifyEnabled ? st.ok("verify:on") : st.dim("verify:off"),
    st.dim(`${snap.turns}t`),
  ];
  if (snap.costUsd > 0) parts.push(st.dim(`$${snap.costUsd.toFixed(4)}`));
  if (width >= 82) parts.push(st.dim("/palette · Tab"));
  return truncateVisible(parts.join(` ${st.border("·")} `), Math.max(24, width - 2));
}

export interface ToolTallyEntry {
  name: string;
  ok: number;
  fail: number;
}

export class TurnToolTracker {
  private counts = new Map<string, ToolTallyEntry>();

  record(name: string, isError: boolean): void {
    const cur = this.counts.get(name) ?? { name, ok: 0, fail: 0 };
    if (isError) cur.fail++;
    else cur.ok++;
    this.counts.set(name, cur);
  }

  entries(): ToolTallyEntry[] {
    return [...this.counts.values()];
  }
}

/** Hermes-style turn accounting footer emitted at the close of an interactive turn. */
export function renderTurnFooter(
  result: RunResult,
  tracker: TurnToolTracker,
  elapsedMs: number,
  st: Style,
  width = 80,
): string {
  const mark = result.stopReason === "done" ? st.ok("✓") : st.warn("!");
  const toolSummary = tracker
    .entries()
    .map((e) => {
      const badge =
        e.fail > 0 ? st.err(`${e.ok}✓/${e.fail}✗`) : st.ok(`${e.ok > 1 ? `×${e.ok}` : "✓"}`);
      return `${e.name}${badge}`;
    })
    .join(", ");

  const bits = [
    `${result.turns} ${result.turns === 1 ? "turn" : "turns"}`,
    ...(toolSummary ? [`tools: ${toolSummary}`] : []),
    `${formatTokensCompact(result.usage.inputTokens + result.usage.outputTokens)}${result.usage.estimated ? "~" : ""} tok`,
    ...(result.costUsd > 0 ? [`$${result.costUsd.toFixed(4)}`] : []),
    `${(elapsedMs / 1000).toFixed(1)}s`,
  ];
  if (result.stopReason !== "done") {
    bits.push(st.warn(`${result.stopReason}${result.error ? ` (${result.error})` : ""}`));
  }
  const line = `${st.border("╰─")} ${mark} ${st.dim(bits.join(" · "))}`;
  return truncateVisible(line, Math.max(24, width));
}
