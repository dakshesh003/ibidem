import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { indexSourceLocations, verifyQuoteInLocation } from "../ledger/quote.js";

export interface EvalCase {
  id: string;
  kind: "present" | "not_present" | "contradiction";
  source: string;
  location: string;
  quote: string;
  contra_source?: string;
  contra_location?: string;
  contra_quote?: string;
  expected_pass: boolean;
}

export interface EvalSuite {
  name: string;
  cases: EvalCase[];
}

export interface EvalCaseResult {
  id: string;
  kind: EvalCase["kind"];
  passed: boolean;
  observedValid: boolean;
  detail: string;
}

export interface EvalRunReport {
  suite: string;
  total: number;
  passed: number;
  failed: number;
  results: EvalCaseResult[];
}

function checkQuoteFile(
  root: string,
  rel: string,
  loc: string,
  quote: string,
): {
  ok: boolean;
  reason?: string;
} {
  const abs = resolve(root, rel);
  if (!existsSync(abs)) return { ok: false, reason: `Missing eval source: ${rel}` };
  const text = readFileSync(abs, "utf8");
  const spans = indexSourceLocations(rel, text);
  return verifyQuoteInLocation(text, spans, loc, quote);
}

export function runEvalSuite(root: string, suiteRelPath = "evals/cases/suite.json"): EvalRunReport {
  const abs = resolve(root, suiteRelPath);
  const suite = JSON.parse(readFileSync(abs, "utf8")) as EvalSuite;
  const results: EvalCaseResult[] = [];

  for (const c of suite.cases) {
    const primary = checkQuoteFile(root, c.source, c.location, c.quote);
    let observedValid = primary.ok;
    let detail = primary.ok ? "quote verified in span" : (primary.reason ?? "failed");

    if (c.kind === "contradiction") {
      const secondary = checkQuoteFile(
        root,
        c.contra_source ?? "",
        c.contra_location ?? "",
        c.contra_quote ?? "",
      );
      observedValid = primary.ok && secondary.ok;
      detail =
        primary.ok && secondary.ok
          ? "both conflicting quotes verified in their respective spans"
          : `primary=${primary.ok}, secondary=${secondary.ok}`;
    }

    results.push({
      id: c.id,
      kind: c.kind,
      passed: observedValid === c.expected_pass,
      observedValid,
      detail,
    });
  }

  const passed = results.filter((r) => r.passed).length;
  return {
    suite: suite.name,
    total: results.length,
    passed,
    failed: results.length - passed,
    results,
  };
}
