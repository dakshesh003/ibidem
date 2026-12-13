import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";
import { shQuote, unifiedDiff, walkProjectFiles } from "./shared.js";

function scopedFiles(cwd: string, exts: ReadonlySet<string>, pathFilter?: string): string[] {
  const prefix = pathFilter ? pathFilter.replace(/^\.\//, "").replace(/\/+$/, "") : "";
  const all = walkProjectFiles(cwd, { exts });
  if (!prefix || prefix === ".") return all;
  return all.filter((f) => f === prefix || f.startsWith(`${prefix}/`));
}

interface CodeToken {
  text: string;
  line: number;
}

function tokenizeStructural(src: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let line = 1;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "$" && src.slice(i, i + 3) === "$$$") {
      const m = /^\$\$\$[A-Za-z0-9_]*/.exec(src.slice(i));
      const tok = m?.[0] ?? "$$$";
      tokens.push({ text: tok, line });
      i += tok.length;
      continue;
    }
    if (/[A-Za-z_$0-9]/.test(ch)) {
      const m = /^[A-Za-z_$0-9]+/.exec(src.slice(i));
      const tok = m?.[0] ?? ch;
      tokens.push({ text: tok, line });
      i += tok.length;
      continue;
    }
    tokens.push({ text: ch, line });
    i++;
  }
  return tokens;
}

function matchPatternAt(pat: CodeToken[], code: CodeToken[], startIdx: number): number {
  let pi = 0;
  let ci = startIdx;
  while (pi < pat.length) {
    const p = pat[pi]!.text;
    if (p.startsWith("$$$")) {
      if (pi === pat.length - 1) return Math.min(code.length, ci + 1);
      const nextP = pat[pi + 1]!.text;
      let depth = 0;
      while (ci < code.length) {
        const c = code[ci]!.text;
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth === 0 && c === nextP) break;
          depth = Math.max(0, depth - 1);
        } else if (depth === 0 && c === nextP) {
          break;
        }
        ci++;
      }
      if (ci >= code.length) return -1;
      pi++;
      continue;
    }
    if (ci >= code.length) return -1;
    if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(p)) {
      if (!/^[A-Za-z_$0-9"']/.test(code[ci]!.text)) return -1;
      pi++;
      ci++;
      continue;
    }
    if (code[ci]!.text !== p) return -1;
    pi++;
    ci++;
  }
  return ci;
}

const astGrep = defineTool<{ pattern: string; path?: string; max_matches?: number }>({
  name: "ast_grep",
  description:
    "Search repository source files structurally using syntax-aware token patterns ($IDENT single-identifier wildcard, $$$ARGS multi-token wildcard). Returns file:line matches.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", minLength: 1 },
      path: { type: "string", minLength: 1 },
      max_matches: { type: "integer", minimum: 1, maximum: 200 },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => (a.path ? [{ path: a.path, access: "read" }] : []),
  async run(a, ctx) {
    const exts = new Set([
      ".ts",
      ".tsx",
      ".js",
      ".mjs",
      ".py",
      ".rs",
      ".go",
      ".c",
      ".cpp",
      ".java",
    ]);
    const files = scopedFiles(ctx.cwd, exts, a.path);
    const patTokens = tokenizeStructural(a.pattern);
    const max = a.max_matches ?? 50;
    const matches: Array<{ file: string; line: number; snippet: string }> = [];
    if (patTokens.length === 0) {
      return JSON.stringify({ pattern: a.pattern, filesScanned: files.length, matches });
    }
    for (const rel of files) {
      if (matches.length >= max) break;
      const text = readFileSync(resolve(ctx.cwd, rel), "utf8");
      const codeTokens = tokenizeStructural(text);
      for (let i = 0; i < codeTokens.length && matches.length < max; i++) {
        const end = matchPatternAt(patTokens, codeTokens, i);
        if (end !== -1) {
          const snippet = codeTokens
            .slice(i, end)
            .map((t) => t.text)
            .join(" ")
            .slice(0, 140);
          matches.push({ file: rel, line: codeTokens[i]!.line, snippet });
          i = Math.max(i, end - 1);
        }
      }
    }
    return JSON.stringify({ pattern: a.pattern, filesScanned: files.length, matches });
  },
});

const STATIC_RULES: ReadonlyArray<{
  id: string;
  severity: "HIGH" | "MEDIUM";
  cwe: string;
  regex: RegExp;
  message: string;
}> = [
  {
    id: "js-eval-sink",
    severity: "HIGH",
    cwe: "CWE-95",
    regex: /\b(?:eval|Function)\s*\(/,
    message: "Dynamic code evaluation via eval/Function",
  },
  {
    id: "cmd-shell-interp",
    severity: "HIGH",
    cwe: "CWE-78",
    regex: /\b(?:exec|execSync|shell=True)\b/,
    message: "Potential shell command execution sink",
  },
  {
    id: "sql-string-interp",
    severity: "HIGH",
    cwe: "CWE-89",
    regex: /(?:SELECT|INSERT|UPDATE|DELETE)\s+[^;\n]{0,80}\$\{|\+\s*\w+/,
    message: "Possible SQL string interpolation/concatenation",
  },
  {
    id: "unsafe-deserialization",
    severity: "HIGH",
    cwe: "CWE-502",
    regex: /\b(?:pickle\.loads|yaml\.load)\s*\(/,
    message: "Unsafe deserialization without SafeLoader",
  },
  {
    id: "dom-xss-sink",
    severity: "MEDIUM",
    cwe: "CWE-79",
    regex: /\.innerHTML\s*=|dangerouslySetInnerHTML/,
    message: "Direct HTML injection sink",
  },
];

const semgrepScan = defineTool<{ path?: string; config?: string; max_findings?: number }>({
  name: "semgrep_scan",
  description:
    "Run static security analysis on the workspace (uses `semgrep --json` when installed, or built-in CWE rule pack otherwise).",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      config: { type: "string", minLength: 1 },
      max_findings: { type: "integer", minimum: 1, maximum: 200 },
    },
    additionalProperties: false,
  },
  permission: "bash",
  paths: (a) => (a.path ? [{ path: a.path, access: "read" }] : []),
  async run(a, ctx) {
    const target = a.path ?? ".";
    const cfg = a.config ?? "auto";
    const max = a.max_findings ?? 50;
    const checkCmd = `if command -v semgrep >/dev/null 2>&1; then semgrep scan --json --quiet --config ${shQuote(cfg)} ${shQuote(target)}; else echo "NO_SEMGREP"; fi`;
    const r = await ctx.sandbox.exec(checkCmd, {
      timeoutMs: ctx.config.sandbox.default_timeout_seconds * 1000,
    });
    if (!r.stdout.includes("NO_SEMGREP") && r.exitCode === 0) {
      return r.stdout.slice(0, 15000);
    }
    const exts = new Set([".ts", ".tsx", ".js", ".mjs", ".py", ".go", ".rs"]);
    const files = scopedFiles(ctx.cwd, exts, a.path);
    const findings: Array<{
      rule: string;
      severity: string;
      cwe: string;
      file: string;
      line: number;
      code: string;
    }> = [];
    for (const rel of files) {
      if (findings.length >= max) break;
      const lines = readFileSync(resolve(ctx.cwd, rel), "utf8").split("\n");
      for (let i = 0; i < lines.length && findings.length < max; i++) {
        const lineText = lines[i]!;
        for (const rule of STATIC_RULES) {
          if (rule.regex.test(lineText)) {
            findings.push({
              rule: rule.id,
              severity: rule.severity,
              cwe: rule.cwe,
              file: rel,
              line: i + 1,
              code: lineText.trim().slice(0, 140),
            });
          }
        }
      }
    }
    return JSON.stringify({
      engine: "builtin-static-cwe-rules",
      filesScanned: files.length,
      findingsCount: findings.length,
      findings,
    });
  },
});

function parseManifestDeps(
  path: string,
  text: string,
): Array<{ ecosystem: string; name: string; version: string }> {
  if (path.endsWith("package.json")) {
    const pkg = JSON.parse(text) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    return Object.entries(all).map(([name, ver]) => ({
      ecosystem: "npm",
      name,
      version: ver.replace(/^[~^>=< ]+/, "").split(" ")[0] ?? "",
    }));
  }
  if (path.endsWith("requirements.txt")) {
    return text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#") && l.includes("=="))
      .map((l) => {
        const [name, version] = l.split("==");
        return { ecosystem: "PyPI", name: (name ?? "").trim(), version: (version ?? "").trim() };
      });
  }
  if (path.endsWith("Cargo.toml")) {
    const deps: Array<{ ecosystem: string; name: string; version: string }> = [];
    let inDeps = false;
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (line.startsWith("[")) {
        inDeps = /^\[(?:dev-)?dependencies\]/.test(line);
        continue;
      }
      if (!inDeps || !line.includes("=")) continue;
      const [k, v] = line.split("=", 2);
      const verMatch = /"([^"]+)"/.exec(v ?? "");
      if (k && verMatch?.[1]) {
        deps.push({
          ecosystem: "crates.io",
          name: k.trim(),
          version: verMatch[1].replace(/^[~^>=< ]+/, ""),
        });
      }
    }
    return deps;
  }
  throw new Error(
    `Unsupported manifest "${path}". Use package.json, requirements.txt, or Cargo.toml.`,
  );
}

const cveLookup = defineTool<{ manifest_path: string }>({
  name: "cve_lookup",
  description:
    "Check dependencies in package.json, requirements.txt, or Cargo.toml against the live OSV.dev vulnerability database.",
  parameters: {
    type: "object",
    properties: { manifest_path: { type: "string", minLength: 1 } },
    required: ["manifest_path"],
    additionalProperties: false,
  },
  permission: "network",
  paths: (a) => [{ path: a.manifest_path, access: "read" }],
  async run(a, ctx) {
    const raw = readFileSync(resolve(ctx.cwd, a.manifest_path), "utf8");
    const deps = parseManifestDeps(a.manifest_path, raw).filter((d) => /^\d+\.\d+/.test(d.version));
    if (deps.length === 0) return JSON.stringify({ checked: 0, vulnerabilities: [] });
    const queries = deps.slice(0, 100).map((d) => ({
      package: { name: d.name, ecosystem: d.ecosystem },
      version: d.version,
    }));
    const res = await fetch("https://api.osv.dev/v1/querybatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ queries }),
    });
    if (!res.ok) throw new Error(`OSV API HTTP ${res.status}`);
    const data = (await res.json()) as {
      results?: Array<{ vulns?: Array<{ id: string; modified?: string }> }>;
    };
    const vulnerable: Array<{ package: string; version: string; ids: string[] }> = [];
    (data.results ?? []).forEach((r, i) => {
      if (r.vulns?.length && deps[i]) {
        vulnerable.push({
          package: deps[i].name,
          version: deps[i].version,
          ids: r.vulns.map((v) => v.id),
        });
      }
    });
    return JSON.stringify({ checked: queries.length, vulnerable });
  },
});

const sandboxDiff = defineTool<{ path: string; new_content?: string; old?: string; new?: string }>({
  name: "sandbox_diff",
  description:
    "Generate a dry-run unified diff for a proposed patch (`new_content` or `old`->`new` replacement) without modifying the file on disk.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      new_content: { type: "string" },
      old: { type: "string" },
      new: { type: "string" },
    },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [{ path: a.path, access: "read" }],
  async run(a, ctx) {
    const current = readFileSync(resolve(ctx.cwd, a.path), "utf8");
    let proposed: string;
    if (a.new_content !== undefined) {
      proposed = a.new_content;
    } else if (a.old !== undefined && a.new !== undefined) {
      const count = current.split(a.old).length - 1;
      if (count !== 1) throw new Error(`\`old\` matched ${count} times (must match exactly once).`);
      proposed = current.split(a.old).join(a.new);
    } else {
      throw new Error("Provide either `new_content` or both `old` and `new`.");
    }
    return unifiedDiff(current, proposed, a.path);
  },
});

export const secTools: Tool[] = [astGrep, semgrepScan, cveLookup, sandboxDiff];
