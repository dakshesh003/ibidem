import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";
import { shQuote } from "./shared.js";

const SEC_UA = "ibidem-research-agent/0.1 (research@example.org)";

interface SecTickerRow {
  cik_str: number;
  ticker: string;
  title: string;
}

interface SecFactUnit {
  end?: string;
  val?: number;
  accn?: string;
  form?: string;
  fy?: number;
  fp?: string;
}

const edgarFetch = defineTool<{
  ticker_or_cik: string;
  form?: "10-K" | "10-Q" | "all";
  concepts?: string[];
  out_csv?: string;
}>({
  name: "edgar_fetch",
  description:
    "Fetch SEC EDGAR XBRL company facts (10-K / 10-Q financial line items) for a ticker or CIK and optionally save a clean CSV.",
  parameters: {
    type: "object",
    properties: {
      ticker_or_cik: { type: "string", minLength: 1 },
      form: { type: "string", enum: ["10-K", "10-Q", "all"] },
      concepts: { type: "array", items: { type: "string" } },
      out_csv: { type: "string", minLength: 1 },
    },
    required: ["ticker_or_cik"],
    additionalProperties: false,
  },
  permission: "network",
  paths: (a) => (a.out_csv ? [{ path: a.out_csv, access: "write" }] : []),
  async run(a, ctx) {
    const q = a.ticker_or_cik.trim();
    let cik = /^\d+$/.test(q) ? q.padStart(10, "0") : "";
    let entityName = q;
    if (!cik) {
      const mapRes = await fetch("https://www.sec.gov/files/company_tickers.json", {
        headers: { "user-agent": SEC_UA },
      });
      if (!mapRes.ok) throw new Error(`SEC ticker lookup HTTP ${mapRes.status}`);
      const table = (await mapRes.json()) as Record<string, SecTickerRow>;
      const upper = q.toUpperCase();
      const hit = Object.values(table).find((r) => r.ticker.toUpperCase() === upper);
      if (!hit) throw new Error(`Ticker "${q}" not found in SEC EDGAR.`);
      cik = String(hit.cik_str).padStart(10, "0");
      entityName = hit.title;
    }
    const factsRes = await fetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, {
      headers: { "user-agent": SEC_UA },
    });
    if (!factsRes.ok) throw new Error(`SEC companyfacts HTTP ${factsRes.status}`);
    const data = (await factsRes.json()) as {
      entityName?: string;
      facts?: { "us-gaap"?: Record<string, { units?: Record<string, SecFactUnit[]> }> };
    };
    const gaap = data.facts?.["us-gaap"] ?? {};
    const wanted = a.concepts?.length
      ? a.concepts
      : [
          "Revenues",
          ["RevenueFromContractWithCustomer", "ExcludingAssessedTax"].join(""),
          "NetIncomeLoss",
          "OperatingIncomeLoss",
          "Assets",
          "Liabilities",
          ["CashAndCashEquivalents", "AtCarryingValue"].join(""),
        ];
    const formFilter = a.form ?? "10-K";
    const rows: Array<Record<string, string | number>> = [];
    for (const concept of wanted) {
      const units = gaap[concept]?.units?.USD ?? [];
      for (const u of units) {
        if (formFilter !== "all" && u.form !== formFilter) continue;
        if (u.end === undefined || u.val === undefined) continue;
        rows.push({
          concept,
          form: u.form ?? "",
          end: u.end,
          fy: u.fy ?? "",
          fp: u.fp ?? "",
          val_usd: u.val,
          accn: u.accn ?? "",
        });
      }
    }
    rows.sort((x, y) => String(y.end).localeCompare(String(x.end)));
    const trimmed = rows.slice(0, 80);
    if (a.out_csv) {
      const abs = resolve(ctx.cwd, a.out_csv);
      mkdirSync(dirname(abs), { recursive: true });
      const csvCell = (v: string | number | undefined): string => {
        const s = String(v ?? "");
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
      };
      const header = "concept,form,end,fy,fp,val_usd,accn";
      const csvLines = trimmed.map((r) =>
        [r.concept, r.form, r.end, r.fy, r.fp, r.val_usd, r.accn].map(csvCell).join(","),
      );
      writeFileSync(abs, [header, ...csvLines].join("\n"), "utf8");
    }
    return JSON.stringify({
      cik,
      entity: data.entityName ?? entityName,
      rowsCount: trimmed.length,
      csvPath: a.out_csv ?? null,
      sample: trimmed.slice(0, 15),
    });
  },
});

const SQLITE_CSV_RUNNER = `
import base64, csv, json, sqlite3, sys
payload = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
con = sqlite3.connect(':memory:')
for table, path in (payload.get('csv_files') or {}).items():
    with open(path, 'r', encoding='utf-8', newline='') as f:
        reader = csv.DictReader(f)
        cols = reader.fieldnames or []
        if not cols:
            continue
        safe_t = ''.join(c for c in table if c.isalnum() or c == '_') or 't'
        col_defs = ', '.join(f'"{c.replace(chr(34), chr(34)*2)}" TEXT' for c in cols)
        con.execute(f'CREATE TABLE "{safe_t}" ({col_defs})')
        placeholders = ', '.join('?' for _ in cols)
        for row in reader:
            vals = []
            for c in cols:
                v = row.get(c, '')
                vals.append(v)
            con.execute(f'INSERT INTO "{safe_t}" VALUES ({placeholders})', vals)
cur = con.execute(payload['sql'])
desc = [d[0] for d in (cur.description or [])]
rows = [dict(zip(desc, r)) for r in cur.fetchmany(int(payload.get('max_rows') or 100))]
print(json.dumps({'engine': 'sqlite3-csv-fallback', 'columns': desc, 'rows': rows}))
`.trim();

const duckdbQuery = defineTool<{
  sql: string;
  csv_files?: Record<string, string>;
  max_rows?: number;
}>({
  name: "duckdb_query",
  description:
    "Run a read-only SQL analytical query over local datasets (uses `duckdb -json` if installed, or Python sqlite3 CSV loader with named `csv_files`).",
  parameters: {
    type: "object",
    properties: {
      sql: { type: "string", minLength: 1 },
      csv_files: { type: "object", additionalProperties: { type: "string" } },
      max_rows: { type: "integer", minimum: 1, maximum: 500 },
    },
    required: ["sql"],
    additionalProperties: false,
  },
  permission: "bash",
  paths: (a) => Object.values(a.csv_files ?? {}).map((p) => ({ path: p, access: "read" as const })),
  async run(a, ctx) {
    const prelude = Object.entries(a.csv_files ?? {})
      .map(([table, rel]) => {
        const safeT = table.replace(/[^A-Za-z0-9_]/g, "") || "t";
        const absPath = resolve(ctx.cwd, rel).replace(/'/g, "''");
        return `CREATE OR REPLACE TEMP VIEW "${safeT}" AS SELECT * FROM read_csv_auto('${absPath}', all_varchar=true);`;
      })
      .join(" ");
    const duckSql = prelude ? `${prelude} ${a.sql}` : a.sql;
    const duckArgs = prelude
      ? `:memory: -json -c ${shQuote(duckSql)}`
      : `-readonly -json -c ${shQuote(duckSql)}`;
    const checkDuck = await ctx.sandbox.exec(
      `if command -v duckdb >/dev/null 2>&1; then duckdb ${duckArgs}; else echo "NO_DUCKDB"; fi`,
      { timeoutMs: ctx.config.sandbox.default_timeout_seconds * 1000 },
    );
    if (!checkDuck.stdout.includes("NO_DUCKDB") && checkDuck.exitCode === 0) {
      return checkDuck.stdout.trim();
    }
    const b64 = Buffer.from(JSON.stringify(a), "utf8").toString("base64");
    const r = await ctx.sandbox.exec(`python3 -c ${shQuote(SQLITE_CSV_RUNNER)} ${shQuote(b64)}`, {
      timeoutMs: ctx.config.sandbox.default_timeout_seconds * 1000,
    });
    if (r.exitCode !== 0) {
      throw new Error(`duckdb_query failed: ${(r.stderr || r.stdout).trim()}`);
    }
    return r.stdout.trim();
  },
});

const BACKTEST_RUNNER = `
import base64, csv, json, math, sys
payload = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
if payload.get('script_path'):
    with open(payload['script_path'], 'r', encoding='utf-8') as f:
        code = f.read()
    ns = {}
    exec(compile(code, payload['script_path'], 'exec'), ns, ns)
    rets = ns.get('returns')
    if rets is None:
        print(json.dumps({'ok': True, 'script': payload['script_path'], 'metrics': ns.get('metrics', {})}))
        sys.exit(0)
else:
    with open(payload['returns_csv'], 'r', encoding='utf-8', newline='') as f:
        reader = csv.DictReader(f)
        col = 'return' if 'return' in (reader.fieldnames or []) else (reader.fieldnames or [''])[-1]
        rets = [float(r[col]) for r in reader if r.get(col) not in (None, '')]
fee = float(payload.get('fee_bps') or 0) / 10000.0
adj = [r - fee for r in rets]
n = len(adj)
if n == 0:
    raise ValueError('No return observations found.')
ppy = float(payload.get('periods_per_year') or 252)
equity = 1.0
peak = 1.0
max_dd = 0.0
for r in adj:
    equity *= (1.0 + r)
    peak = max(peak, equity)
    max_dd = min(max_dd, (equity - peak) / peak)
mean = sum(adj) / n
var = sum((r - mean) ** 2 for r in adj) / max(1, n - 1)
std = math.sqrt(var)
sharpe = (mean / std) * math.sqrt(ppy) if std > 0 else 0.0
wins = sum(1 for r in adj if r > 0)
cagr = (equity ** (ppy / n) - 1.0) if equity > 0 else -1.0
print(json.dumps({
    'observations': n,
    'total_return_pct': round((equity - 1.0) * 100.0, 4),
    'cagr_pct': round(cagr * 100.0, 4),
    'sharpe': round(sharpe, 4),
    'max_drawdown_pct': round(max_dd * 100.0, 4),
    'win_rate_pct': round((wins / n) * 100.0, 2),
}))
`.trim();

const backtestRun = defineTool<{
  script_path?: string;
  returns_csv?: string;
  fee_bps?: number;
  periods_per_year?: number;
}>({
  name: "backtest_run",
  description:
    "Run a Python strategy script (defining `returns` or `metrics`) or evaluate a `returns_csv` series, outputting total return, CAGR, Sharpe, max drawdown, and win rate.",
  parameters: {
    type: "object",
    properties: {
      script_path: { type: "string", minLength: 1 },
      returns_csv: { type: "string", minLength: 1 },
      fee_bps: { type: "number", minimum: 0 },
      periods_per_year: { type: "number", exclusiveMinimum: 0 },
    },
    additionalProperties: false,
  },
  permission: "bash",
  paths: (a) => [
    ...(a.script_path ? [{ path: a.script_path, access: "read" as const }] : []),
    ...(a.returns_csv ? [{ path: a.returns_csv, access: "read" as const }] : []),
  ],
  async run(a, ctx) {
    if (!a.script_path && !a.returns_csv) {
      throw new Error("Provide `script_path` or `returns_csv`.");
    }
    const b64 = Buffer.from(JSON.stringify(a), "utf8").toString("base64");
    const r = await ctx.sandbox.exec(`python3 -c ${shQuote(BACKTEST_RUNNER)} ${shQuote(b64)}`, {
      timeoutMs: ctx.config.sandbox.default_timeout_seconds * 1000,
    });
    if (r.exitCode !== 0) {
      throw new Error(`backtest_run failed: ${(r.stderr || r.stdout).trim()}`);
    }
    return r.stdout.trim();
  },
});

export const quantTools: Tool[] = [edgarFetch, duckdbQuery, backtestRun];
