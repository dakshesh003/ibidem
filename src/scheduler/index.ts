import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Config } from "../core/config.js";

export interface ParsedSchedule {
  kind: "cron" | "interval";
  cron: string;
  description: string;
}

/** Parse 5-field cron or simple natural-language schedule expressions. */
export function parseSchedule(expr: string): ParsedSchedule {
  const s = expr.trim().toLowerCase();
  if (s === "hourly" || s === "every hour") {
    return { kind: "cron", cron: "0 * * * *", description: "Every hour at :00" };
  }
  if (s === "daily" || s === "every day") {
    return { kind: "cron", cron: "0 9 * * *", description: "Daily at 09:00" };
  }
  if (s === "weekly") {
    return { kind: "cron", cron: "0 9 * * 1", description: "Weekly on Monday at 09:00" };
  }
  const dailyAt = /^daily\s+at\s+(\d{1,2}):(\d{2})$/.exec(s);
  if (dailyAt) {
    const h = Number(dailyAt[1]);
    const m = Number(dailyAt[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return {
        kind: "cron",
        cron: `${m} ${h} * * *`,
        description: `Daily at ${dailyAt[1]}:${dailyAt[2]}`,
      };
    }
  }
  const every = /^every\s+(\d+)\s*(m|min|mins|minutes|h|hr|hrs|hours)$/.exec(s);
  if (every) {
    const n = Number(every[1]);
    const unit = every[2]!.startsWith("h") ? "hours" : "minutes";
    if (n <= 0) throw new Error(`Invalid interval in schedule "${expr}"`);
    const cron = unit === "minutes" ? `*/${n} * * * *` : `0 */${n} * * *`;
    return { kind: "interval", cron, description: `Every ${n} ${unit}` };
  }
  const fields = expr.trim().split(/\s+/);
  if (fields.length === 5 && fields.every((f) => /^[0-9*/,-]+$/.test(f))) {
    return { kind: "cron", cron: fields.join(" "), description: `Cron (${fields.join(" ")})` };
  }
  throw new Error(`Unsupported schedule expression "${expr}"`);
}

function fieldMatches(spec: string, val: number): boolean {
  for (const part of spec.split(",")) {
    if (part === "*") return true;
    if (part.startsWith("*/")) {
      const step = Number(part.slice(2));
      if (step > 0 && val % step === 0) return true;
      continue;
    }
    if (part.includes("-")) {
      const [a, b] = part.split("-").map(Number);
      if (a !== undefined && b !== undefined && val >= a && val <= b) return true;
      continue;
    }
    if (Number(part) === val) return true;
  }
  return false;
}

export function cronMatchesDate(cron: string, dt: Date): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const [min, hr, dom, mon, dow] = parts as [string, string, string, string, string];
  return (
    fieldMatches(min, dt.getMinutes()) &&
    fieldMatches(hr, dt.getHours()) &&
    fieldMatches(dom, dt.getDate()) &&
    fieldMatches(mon, dt.getMonth() + 1) &&
    fieldMatches(dow, dt.getDay())
  );
}

/** Scheduled runs write strictly to inbox.md; they never mutate the source ledger directly. */
export function appendInboxFinding(
  cwd: string,
  inboxFile: string,
  jobName: string,
  finding: string,
): string {
  const target = resolve(cwd, inboxFile);
  mkdirSync(dirname(target), { recursive: true });
  const entry = `\n## [${new Date().toISOString()}] Scheduled Job: ${jobName}\n\n${finding.trim()}\n`;
  appendFileSync(target, entry, "utf8");
  return target;
}

export function listScheduledJobs(config: Config): Array<{
  name: string;
  enabled: boolean;
  schedule: string;
  parsed: ParsedSchedule;
  prompt: string;
}> {
  return Object.entries(config.scheduler.jobs).map(([name, job]) => ({
    name,
    enabled: config.scheduler.enabled && (job.enabled ?? true),
    schedule: job.schedule,
    parsed: parseSchedule(job.schedule),
    prompt: job.prompt,
  }));
}
