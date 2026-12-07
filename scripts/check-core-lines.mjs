#!/usr/bin/env node
// Counts code lines in src/core (no blanks, no comment-only lines) and fails over budget.
// Heuristic: a "/*" inside a string literal on a code line is treated as code, which is fine here.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const BUDGET = 1500;

export function countLines(source) {
  let inBlock = false;
  let n = 0;
  for (const raw of source.split("\n")) {
    let line = raw.trim();
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      inBlock = false;
      line = line.slice(end + 2).trim();
    }
    // strip complete /* ... */ comments, then detect an unterminated opener
    line = line.replace(/\/\*.*?\*\//g, "").trim();
    const open = line.indexOf("/*");
    if (open !== -1) {
      inBlock = true;
      line = line.slice(0, open).trim();
    }
    if (line === "" || line.startsWith("//")) continue;
    n++;
  }
  return n;
}

export function countDir(dir) {
  const files = readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".ts"));
  const per = files.map((f) => [String(f), countLines(readFileSync(join(dir, String(f)), "utf8"))]);
  return { total: per.reduce((a, [, c]) => a + c, 0), per };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { total, per } = countDir(new URL("../src/core", import.meta.url).pathname);
  for (const [f, c] of per.sort((a, b) => b[1] - a[1]))
    console.log(`${String(c).padStart(5)}  ${f}`);
  console.log(`${String(total).padStart(5)}  TOTAL (budget ${BUDGET})`);
  if (total > BUDGET) {
    console.error(`src/core is over budget by ${total - BUDGET} lines. Move code to an extension.`);
    process.exit(1);
  }
}
