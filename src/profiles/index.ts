export type ProfileId = "default" | "math" | "sec" | "quant" | "patent" | "history";

export interface AnchorPattern {
  label: string;
  regex: RegExp;
  cap: number;
}

export interface ProfileSpec {
  id: ProfileId;
  title: string;
  tagline: string;
  promptFile: string;
  toolNames: string[];
  verifiableExtensions: string[];
  verifierTools: string[];
  verifierShellHint: string;
  verifierShellRegex?: RegExp;
  anchorPatterns: AnchorPattern[];
  compactDomainFocus: string;
}

const COMMON_ANCHORS: AnchorPattern[] = [
  {
    label: "files",
    regex: /(?:[\w.-]+\/[\w./-]{1,120}):\d{1,6}|[\w.-]+\/[\w./-]{1,120}/g,
    cap: 40,
  },
  { label: "urls", regex: /https?:\/\/[^\s)"'`<>]{8,110}/g, cap: 20 },
  { label: "errors", regex: /\b(?:Error|Exception|FAILED|error):[^\n]{1,90}/g, cap: 25 },
];

export const PROFILES: Record<ProfileId, ProfileSpec> = {
  default: {
    id: "default",
    title: "Autonomous Research & Engineering",
    tagline: "General-purpose Hermes-grade toolset for code, files, web, memory, and verification.",
    promptFile: "default.md",
    toolNames: [],
    verifiableExtensions: [".ts", ".tsx", ".js", ".py", ".go", ".rs", ".sh"],
    verifierTools: ["execute_code"],
    verifierShellHint: "execute_code, pytest, vitest, tsc, or build check",
    verifierShellRegex: /\b(?:pytest|vitest|jest|tsc|cargo\s+test|go\s+test|python3?|node)\b/i,
    anchorPatterns: [...COMMON_ANCHORS],
    compactDomainFocus:
      "Preserve exact file paths, symbol names, command outputs, tool verdicts, active todo items, and key decisions.",
  },
  history: {
    id: "history",
    title: "Archival & Humanities",
    tagline: "Source-critical historical research that cites everything and invents nothing.",
    promptFile: "system.md",
    toolNames: ["ledger_add", "ledger_search", "ledger_verify"],
    verifiableExtensions: [],
    verifierTools: [],
    verifierShellHint: "",
    anchorPatterns: [
      ...COMMON_ANCHORS,
      { label: "folios/dates", regex: /\b(?:fol\.|f\.|MS|c\.)\s*[A-Za-z0-9.:/-]{1,30}/g, cap: 30 },
    ],
    compactDomainFocus:
      "Preserve exact verbatim source quotes, folio/page/line locations, calendar designations (Julian/Gregorian), source-criticism notes, and documented gaps/silences.",
  },
  math: {
    id: "math",
    title: "Formal Math & Theoretical Physics",
    tagline: "Proof-checked and symbolically verified math, physics, Lean/Coq, and LaTeX.",
    promptFile: "math.md",
    toolNames: ["sympy_eval", "lean_check", "arxiv_fetch", "latex_compile"],
    verifiableExtensions: [".lean", ".v", ".tex", ".py"],
    verifierTools: ["lean_check", "sympy_eval", "latex_compile"],
    verifierShellHint: "lean_check, sympy_eval, latex_compile, or pytest/lean/pdflatex",
    verifierShellRegex: /\b(?:lean|lake|coqc|pdflatex|xelatex|tectonic|latexmk|pytest|python3?)\b/i,
    anchorPatterns: [
      ...COMMON_ANCHORS,
      { label: "arxiv", regex: /\barXiv:\d{4}\.\d{4,5}(?:v\d)?\b/gi, cap: 30 },
      {
        label: "decls",
        regex: /\b(?:theorem|lemma|def|axiom|corollary)\s+[A-Za-z0-9_.']+/g,
        cap: 40,
      },
      { label: "latex_labels", regex: /\\(?:label|ref|eqref)\{[A-Za-z0-9_.:-]+\}/g, cap: 40 },
      { label: "equations", regex: /\$\$[^$\n]{3,100}\$\$/g, cap: 20 },
    ],
    compactDomainFocus:
      "Preserve exact theorems, lemmas, axioms, boundary conditions, dimensions/units, verified SymPy/Lean/LaTeX compiler verdicts, arXiv IDs, and LaTeX labels.",
  },
  sec: {
    id: "sec",
    title: "Local-First Security & Audit",
    tagline: "AST/Semgrep static auditing, live CVE checks, and dry-run security patches.",
    promptFile: "sec.md",
    toolNames: ["semgrep_scan", "ast_grep", "cve_lookup", "sandbox_diff"],
    verifiableExtensions: [
      ".ts",
      ".tsx",
      ".js",
      ".jsx",
      ".py",
      ".rs",
      ".go",
      ".c",
      ".cpp",
      ".json",
    ],
    verifierTools: ["semgrep_scan", "cve_lookup", "sandbox_diff"],
    verifierShellHint: "semgrep_scan, cve_lookup, sandbox_diff, or test/audit command",
    verifierShellRegex:
      /\b(?:semgrep|npm\s+audit|pnpm\s+audit|cargo\s+audit|pytest|vitest|jest)\b/i,
    anchorPatterns: [
      ...COMMON_ANCHORS,
      { label: "cves", regex: /\bCVE-\d{4}-\d{4,7}\b/gi, cap: 40 },
      { label: "cwes", regex: /\bCWE-\d{1,5}\b/gi, cap: 30 },
      { label: "ghsa", regex: /\bGHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}\b/gi, cap: 30 },
    ],
    compactDomainFocus:
      "Preserve exact CVE/CWE/GHSA identifiers, vulnerable package versions, file:line sinks, Semgrep/AST-grep rule findings, and dry-run patch status.",
  },
  quant: {
    id: "quant",
    title: "Quantitative & Financial Filings",
    tagline: "SEC EDGAR extraction, local DuckDB SQL analytics, and isolated backtests.",
    promptFile: "quant.md",
    toolNames: ["edgar_fetch", "duckdb_query", "backtest_run"],
    verifiableExtensions: [".py", ".sql"],
    verifierTools: ["duckdb_query", "backtest_run"],
    verifierShellHint: "duckdb_query, backtest_run, or python/pytest",
    verifierShellRegex: /\b(?:duckdb|pytest|python3?)\b/i,
    anchorPatterns: [
      ...COMMON_ANCHORS,
      { label: "filings", regex: /\b(?:10-K|10-Q|8-K|20-F|S-1|CIK\s*\d{6,10})\b/g, cap: 30 },
      {
        label: "metrics",
        regex: /\b(?:Sharpe|Sortino|CAGR|MaxDD|Drawdown)\s*[:=]\s*[-+]?\d[\d.]{0,12}%?/gi,
        cap: 25,
      },
    ],
    compactDomainFocus:
      "Preserve exact SEC CIKs, filing forms and period dates, CSV/Parquet paths, SQL query definitions, backtest Sharpe/drawdown/fee assumptions, and statistical caveats.",
  },
  patent: {
    id: "patent",
    title: "Patent & Prior-Art Intelligence",
    tagline: "USPTO/EPO search, claim-element diffing, and citation graph mapping.",
    promptFile: "patent.md",
    toolNames: ["uspto_epo_search", "claim_diff", "cite_tree"],
    verifiableExtensions: [".claim", ".claims"],
    verifierTools: ["claim_diff", "cite_tree"],
    verifierShellHint: "claim_diff or cite_tree",
    anchorPatterns: [
      ...COMMON_ANCHORS,
      { label: "patents", regex: /\b(?:US|EP|WO|JP|CN)\d{5,12}[A-Z]?\d?\b/g, cap: 40 },
      { label: "cpc", regex: /\b[A-HY]\d{2}[A-Z]\s*\d+\/\d+\b/g, cap: 30 },
      { label: "claims", regex: /\bClaim\s+\d+\b/gi, cap: 30 },
    ],
    compactDomainFocus:
      "Preserve exact patent publication numbers, priority/filing dates, CPC/IPC codes, numbered claim elements, and literal vs missing limitation mappings.",
  },
};

export const PROFILE_IDS = Object.keys(PROFILES) as ProfileId[];

export function getProfile(id: string): ProfileSpec {
  if (id in PROFILES) return PROFILES[id as ProfileId];
  throw new Error(`Unknown profile "${id}". Available profiles: ${PROFILE_IDS.join(", ")}`);
}
