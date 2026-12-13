import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { LedgerStore } from "../ledger/store.js";
import type { ClaimRecord, SourceRecord } from "../ledger/types.js";
import { runProcess, safeEnv } from "../sandbox/proc.js";

export type ExportFormat = "md" | "html" | "bibtex" | "csl" | "docx" | "latex";

export interface ExportResult {
  format: ExportFormat;
  content: string;
  warnings: string[];
  verifiedCount: number;
  appendixCount: number;
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function chicagoCitation(src: SourceRecord | undefined, c: ClaimRecord): string {
  const author = src?.author ? `${src.author}, ` : "";
  const title = src?.title ?? c.source_id;
  const archive = src?.archive_ref ? ` (${src.archive_ref})` : "";
  const dt = c.date ? `, ${c.date.original_text} [${c.date.calendar}]` : "";
  return `${author}*${title}*${archive}${dt}, ${c.location}: "${c.quote}".`;
}

export function buildBibtex(sources: SourceRecord[]): string {
  return sources
    .map((s) => {
      const key = s.id.replace(/[^A-Za-z0-9_-]/g, "_");
      const fields = [
        `  title = {${s.title}}`,
        ...(s.author ? [`  author = {${s.author}}`] : []),
        ...(s.date?.original_text ? [`  year = {${s.date.original_text}}`] : []),
        ...(s.archive_ref ? [`  note = {${s.archive_ref}}`] : []),
      ];
      return `@misc{${key},\n${fields.join(",\n")}\n}`;
    })
    .join("\n\n");
}

export function buildCslJson(sources: SourceRecord[]): string {
  const items = sources.map((s) => ({
    id: s.id,
    type: "manuscript",
    title: s.title,
    ...(s.author ? { author: [{ literal: s.author }] } : {}),
    ...(s.archive_ref ? { archive: s.archive_ref } : {}),
    ...(s.date?.original_text ? { issued: { literal: s.date.original_text } } : {}),
  }));
  return JSON.stringify(items, null, 2);
}

export function buildMarkdownReport(
  store: LedgerStore,
  title = "Research Report",
): {
  md: string;
  verifiedCount: number;
  appendixCount: number;
} {
  const sources = store.listSources();
  const srcMap = new Map(sources.map((s) => [s.id, s]));
  const all = store.listClaims();
  const verified = all.filter((c) => c.status === "verified");
  const unverified = all.filter((c) => c.status !== "verified");

  const bodyLines: string[] = [`# ${title}`, ""];
  if (verified.length === 0) {
    bodyLines.push("_No verified claims available for body citation._", "");
  } else {
    bodyLines.push("## Verified Findings", "");
    verified.forEach((c, idx) => {
      const n = idx + 1;
      const dt = c.date ? ` (${c.date.original_text}, ${c.date.calendar})` : "";
      bodyLines.push(`- ${c.statement}${dt}[^${n}]`);
    });
    bodyLines.push("", "## Notes", "");
    verified.forEach((c, idx) => {
      const n = idx + 1;
      bodyLines.push(`[^${n}]: ${chicagoCitation(srcMap.get(c.source_id), c)}`);
    });
    bodyLines.push("");
  }

  bodyLines.push("## Bibliography", "");
  if (sources.length === 0) {
    bodyLines.push("_No sources recorded._", "");
  } else {
    for (const s of sources) {
      const author = s.author ? `${s.author}. ` : "";
      const ref = s.archive_ref ? ` [${s.archive_ref}]` : "";
      bodyLines.push(
        `- ${author}*${s.title}*${ref} (\`${s.id}\`, SHA-256: \`${s.sha256.slice(0, 12)}\`)`,
      );
    }
    bodyLines.push("");
  }

  bodyLines.push("## Appendix: Unverified & Disputed Claims", "");
  if (unverified.length === 0) {
    bodyLines.push("_None._", "");
  } else {
    for (const c of unverified) {
      bodyLines.push(
        `- **[${c.status.toUpperCase()}]** \`${c.id}\` (${c.source_id}, ${c.location}): ${c.statement} — "${c.quote}"`,
      );
    }
    bodyLines.push("");
  }

  return {
    md: bodyLines.join("\n"),
    verifiedCount: verified.length,
    appendixCount: unverified.length,
  };
}

export function buildHtmlReport(
  store: LedgerStore,
  title = "Research Report",
): {
  html: string;
  verifiedCount: number;
  appendixCount: number;
} {
  const sources = store.listSources();
  const srcMap = new Map(sources.map((s) => [s.id, s]));
  const all = store.listClaims();
  const verified = all.filter((c) => c.status === "verified");
  const unverified = all.filter((c) => c.status !== "verified");

  const bodyItems = verified.length
    ? verified
        .map(
          (c, i) =>
            `<li>${escapeHtml(c.statement)}<sup><a href="#fn-${i + 1}">[${i + 1}]</a></sup></li>`,
        )
        .join("\n")
    : "<p><em>No verified claims available for body citation.</em></p>";

  const footnotes = verified
    .map(
      (c, i) =>
        `<li id="fn-${i + 1}">${escapeHtml(chicagoCitation(srcMap.get(c.source_id), c))}</li>`,
    )
    .join("\n");

  const appendix = unverified.length
    ? unverified
        .map(
          (c) =>
            `<li><strong>[${escapeHtml(c.status.toUpperCase())}]</strong> <code>${escapeHtml(c.id)}</code> (${escapeHtml(c.source_id)}, ${escapeHtml(c.location)}): ${escapeHtml(c.statement)} — &ldquo;${escapeHtml(c.quote)}&rdquo;</li>`,
        )
        .join("\n")
    : "<p><em>None.</em></p>";

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:Georgia,serif;max-width:820px;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#1b1b1b}code{background:#f3f0ea;padding:2px 4px;border-radius:3px}h1,h2{color:#5e1914}</style>
</head><body>
<h1>${escapeHtml(title)}</h1>
<h2>Verified Findings</h2><ul>${bodyItems}</ul>
<h2>Footnotes</h2><ol>${footnotes}</ol>
<h2>Appendix: Unverified &amp; Disputed Claims</h2><ul>${appendix}</ul>
</body></html>`;
  return { html, verifiedCount: verified.length, appendixCount: unverified.length };
}

export async function exportReport(opts: {
  store: LedgerStore;
  format: ExportFormat;
  title?: string;
  outPath?: string;
}): Promise<ExportResult> {
  const title = opts.title ?? "Research Report";
  const warnings: string[] = [];
  const sources = opts.store.listSources();

  if (opts.format === "bibtex") {
    const content = buildBibtex(sources);
    if (opts.outPath) writeFileSync(opts.outPath, content, "utf8");
    return { format: "bibtex", content, warnings, verifiedCount: 0, appendixCount: 0 };
  }
  if (opts.format === "csl") {
    const content = buildCslJson(sources);
    if (opts.outPath) writeFileSync(opts.outPath, content, "utf8");
    return { format: "csl", content, warnings, verifiedCount: 0, appendixCount: 0 };
  }
  if (opts.format === "html") {
    const { html, verifiedCount, appendixCount } = buildHtmlReport(opts.store, title);
    if (opts.outPath) writeFileSync(opts.outPath, html, "utf8");
    return { format: "html", content: html, warnings, verifiedCount, appendixCount };
  }

  const { md, verifiedCount, appendixCount } = buildMarkdownReport(opts.store, title);
  if (opts.format === "md") {
    if (opts.outPath) writeFileSync(opts.outPath, md, "utf8");
    return { format: "md", content: md, warnings, verifiedCount, appendixCount };
  }

  // docx or latex via optional pandoc
  const tmpMd = join(tmpdir(), `ibidem-report-${process.pid}-${randomBytes(4).toString("hex")}.md`);
  writeFileSync(tmpMd, md, "utf8");
  try {
    const target = opts.outPath ?? join(tmpdir(), `ibidem-report-${process.pid}.${opts.format}`);
    mkdirSync(dirname(target), { recursive: true });
    const r = await runProcess("pandoc", [tmpMd, "-o", target], {
      cwd: process.cwd(),
      env: safeEnv(process.cwd()),
      timeoutMs: 20_000,
    });
    if (r.exitCode !== 0) {
      warnings.push(
        `pandoc unavailable or failed for ${opts.format} export (${r.stderr.trim() || "missing pandoc"}); returning Markdown fallback.`,
      );
      return { format: opts.format, content: md, warnings, verifiedCount, appendixCount };
    }
    const content = opts.format === "latex" ? readFileSync(target, "utf8") : `Wrote ${target}`;
    return { format: opts.format, content, warnings, verifiedCount, appendixCount };
  } finally {
    try {
      unlinkSync(tmpMd);
    } catch {
      /* ignore */
    }
  }
}
