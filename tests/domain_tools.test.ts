import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { loadConfig } from "../src/core/config.js";
import { ToolRegistry } from "../src/core/tools.js";
import type { ToolContext } from "../src/core/types.js";
import { createSandbox } from "../src/sandbox/index.js";
import { getDomainTool } from "../src/tools/index.js";
import { tmp } from "./helpers.js";

function makeCtx(dir: string): ToolContext {
  const { config } = loadConfig({
    cwd: dir,
    home: tmp(),
    overrides: { sandbox: { backend: "local" } },
  });
  return { cwd: dir, config, sandbox: createSandbox(config.sandbox, dir) };
}

describe("precision domain tools", () => {
  it("sympy_eval symbolically integrates and solves equations", async () => {
    const dir = tmp();
    const ctx = makeCtx(dir);
    const sympy = getDomainTool("sympy_eval")!;
    const integ = JSON.parse(
      await sympy.run({ expression: "x**2 + sin(x)", mode: "integrate", symbol: "x" }, ctx),
    ) as { ok: boolean; result: string; latex: string };
    expect(integ.ok).toBe(true);
    expect(integ.result).toContain("x**3/3");
    expect(integ.result).toContain("cos(x)");

    const solved = JSON.parse(
      await sympy.run({ expression: "x**2 - 9", mode: "solve", symbol: "x" }, ctx),
    ) as { result: string };
    expect(solved.result).toBe("[-3, 3]");
  });

  it("ast_grep, semgrep_scan, and sandbox_diff inspect and diff code without modifying disk", async () => {
    const dir = tmp();
    const ctx = makeCtx(dir);
    writeFileSync(
      join(dir, "app.ts"),
      "export function run(input: string) {\n  return eval(input);\n}\n",
    );
    const astGrep = getDomainTool("ast_grep")!;
    const ag = JSON.parse(await astGrep.run({ pattern: "eval($ARG)" }, ctx)) as {
      matches: Array<{ file: string; line: number }>;
    };
    expect(ag.matches).toHaveLength(1);
    expect(ag.matches[0]?.line).toBe(2);

    const semgrep = getDomainTool("semgrep_scan")!;
    const sg = JSON.parse(await semgrep.run({ path: "." }, ctx)) as {
      findings: Array<{ cwe: string; file: string; line: number }>;
    };
    expect(sg.findings.some((f) => f.cwe === "CWE-95" && f.line === 2)).toBe(true);

    const sdiff = getDomainTool("sandbox_diff")!;
    const diff = await sdiff.run(
      { path: "app.ts", old: "return eval(input);", new: "return JSON.parse(input);" },
      ctx,
    );
    expect(diff).toContain("-  return eval(input);");
    expect(diff).toContain("+  return JSON.parse(input);");
  });

  it("duckdb_query and backtest_run analyze CSV filings and strategy returns", async () => {
    const dir = tmp();
    const ctx = makeCtx(dir);
    writeFileSync(join(dir, "filings.csv"), "ticker,fy,rev\nNVDA,2024,60922\nNVDA,2025,130497\n");
    const duckdb = getDomainTool("duckdb_query")!;
    const q = JSON.parse(
      await duckdb.run(
        {
          sql: "SELECT ticker, fy, rev FROM filings WHERE fy = '2025'",
          csv_files: { filings: "filings.csv" },
        },
        ctx,
      ),
    ) as { rows: Array<{ ticker: string; rev: string }> };
    expect(q.rows[0]?.ticker).toBe("NVDA");
    expect(q.rows[0]?.rev).toBe("130497");

    writeFileSync(
      join(dir, "rets.csv"),
      "date,return\n2025-01-01,0.02\n2025-01-02,-0.01\n2025-01-03,0.03\n2025-01-04,0.015\n",
    );
    const backtest = getDomainTool("backtest_run")!;
    const bt = JSON.parse(await backtest.run({ returns_csv: "rets.csv", fee_bps: 5 }, ctx)) as {
      observations: number;
      sharpe: number;
      max_drawdown_pct: number;
      win_rate_pct: number;
    };
    expect(bt.observations).toBe(4);
    expect(bt.sharpe).toBeGreaterThan(0);
    expect(bt.max_drawdown_pct).toBeLessThan(0);
    expect(bt.win_rate_pct).toBe(75);
  });

  it("claim_diff and cite_tree produce element-level coverage and citation graphs", async () => {
    const dir = tmp();
    const ctx = makeCtx(dir);
    writeFileSync(
      join(dir, "draft.txt"),
      "A cryptographic verifier comprising: receiving a zero-knowledge proof; verifying polynomial commitments over a finite field; outputting a boolean validity flag.",
    );
    const claimDiff = getDomainTool("claim_diff")!;
    const cd = JSON.parse(
      await claimDiff.run(
        {
          draft_path: "draft.txt",
          reference_text: "receiving a zero-knowledge proof and outputting a validity flag",
        },
        ctx,
      ),
    ) as { elementCount: number; matrix: Array<{ status: string }> };
    expect(cd.elementCount).toBeGreaterThanOrEqual(2);
    expect(cd.matrix.some((m) => m.status === "MISSING_IN_REF")).toBe(true);

    const citeTree = getDomainTool("cite_tree")!;
    const ct = JSON.parse(
      await citeTree.run(
        { root_id: "US10123456B2", backward: ["US9000001B1"], forward: ["US11000002B2"] },
        ctx,
      ),
    ) as { markdown: string };
    expect(ct.markdown).toContain("US9000001B1 ──▶ US10123456B2");
    expect(ct.markdown).toContain("US10123456B2 ──▶ US11000002B2");
  });

  it("all domain tool schemas validate cleanly in ToolRegistry", () => {
    const reg = new ToolRegistry();
    for (const t of builtinTools) reg.register(t);
    for (const id of ["math", "sec", "quant", "patent"] as const) {
      for (const t of [
        ...(id === "math"
          ? ["sympy_eval", "lean_check", "arxiv_fetch", "latex_compile"]
          : id === "sec"
            ? ["ast_grep", "semgrep_scan", "cve_lookup", "sandbox_diff"]
            : id === "quant"
              ? ["edgar_fetch", "duckdb_query", "backtest_run"]
              : ["uspto_epo_search", "claim_diff", "cite_tree"]),
      ]) {
        const tool = getDomainTool(t);
        expect(tool).toBeDefined();
        if (tool && !reg.get(tool.name)) reg.register(tool);
      }
    }
    expect(reg.list().length).toBe(18);
    const latexTool = getDomainTool("latex_compile")!;
    expect(latexTool.paths?.({ path: "paper/main.tex" }, makeCtx(tmp()))).toEqual([
      { path: "paper/main.tex", access: "read" },
      { path: "paper/main.pdf", access: "write" },
    ]);
  });
});
