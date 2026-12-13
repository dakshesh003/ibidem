import { readdirSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const SKIP_DIRS = new Set(["node_modules", ".git", ".ibidem", "dist", ".venv", "__pycache__"]);

export function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function walkProjectFiles(
  root: string,
  opts: { maxFiles?: number; exts?: ReadonlySet<string> } = {},
): string[] {
  const maxFiles = opts.maxFiles ?? 400;
  const out: string[] = [];
  const visit = (dir: string): void => {
    if (out.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        visit(full);
      } else if (ent.isFile()) {
        if (opts.exts && !opts.exts.has(extname(ent.name).toLowerCase())) continue;
        try {
          if (statSync(full).size <= 1_000_000) out.push(relative(root, full) || ent.name);
        } catch {
          /* ignore unreadable */
        }
      }
    }
  };
  visit(root);
  return out;
}

/** Pure TypeScript LCS line diff producing a standard unified diff. */
export function unifiedDiff(oldText: string, newText: string, filePath: string): string {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  const m = a.length;
  const n = b.length;
  if (m * n > 250_000) {
    return `--- a/${filePath}\n+++ b/${filePath}\n@@ -1,${m} +1,${n} @@\n[diff too large for inline LCS: ${m} -> ${n} lines]`;
  }
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? (dp[i + 1]?.[j + 1] ?? 0) + 1
          : Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
    }
  }
  const ops: Array<{ kind: " " | "-" | "+"; line: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ kind: " ", line: a[i]! });
      i++;
      j++;
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      ops.push({ kind: "-", line: a[i]! });
      i++;
    } else {
      ops.push({ kind: "+", line: b[j]! });
      j++;
    }
  }
  while (i < m) ops.push({ kind: "-", line: a[i++]! });
  while (j < n) ops.push({ kind: "+", line: b[j++]! });

  const changed = ops.some((o) => o.kind !== " ");
  if (!changed) return `No differences for ${filePath}.`;

  const lines = [`--- a/${filePath}`, `+++ b/${filePath}`];
  const ctx = 3;
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx]!.kind === " ") {
      idx++;
      continue;
    }
    const start = Math.max(0, idx - ctx);
    let end = idx;
    while (end < ops.length) {
      if (ops[end]!.kind !== " ") {
        end++;
        continue;
      }
      let nextChange = end;
      while (
        nextChange < ops.length &&
        nextChange - end <= ctx * 2 &&
        ops[nextChange]!.kind === " "
      )
        nextChange++;
      if (nextChange < ops.length && ops[nextChange]!.kind !== " ") end = nextChange;
      else {
        end = Math.min(ops.length, end + ctx);
        break;
      }
    }
    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < start; k++) {
      if (ops[k]!.kind !== "+") oldStart++;
      if (ops[k]!.kind !== "-") newStart++;
    }
    const slice = ops.slice(start, end);
    const oldLen = slice.filter((o) => o.kind !== "+").length;
    const newLen = slice.filter((o) => o.kind !== "-").length;
    lines.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`);
    for (const o of slice) lines.push(`${o.kind}${o.line}`);
    idx = end;
  }
  return lines.join("\n");
}
