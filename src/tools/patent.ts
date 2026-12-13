import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { defineTool, type Tool } from "../core/tools.js";

function extractMeta(html: string, name: string): string[] {
  const out: string[] = [];
  const marker = `name="${name}"`;
  let idx = 0;
  while ((idx = html.indexOf(marker, idx)) !== -1) {
    const endTag = html.indexOf(">", idx);
    if (endTag === -1) break;
    const tag = html.slice(Math.max(0, idx - 80), endTag);
    const m = /content="([^"]*)"/.exec(tag);
    if (m?.[1]) out.push(m[1].trim());
    idx = endTag + 1;
  }
  return out;
}

const usptoEpoSearch = defineTool<{ query: string; limit?: number }>({
  name: "uspto_epo_search",
  description:
    "Look up a patent by publication number (e.g. US10123456B2, EP1234567A1) or search prior-art records via public patent/scholarly APIs.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 2 },
      limit: { type: "integer", minimum: 1, maximum: 20 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  permission: "network",
  async run(a) {
    const q = a.query.trim();
    const cleanId = q.replace(/[\s,-]/g, "").toUpperCase();
    if (/^(?:US|EP|WO|JP|CN)\d{5,12}[A-Z]?\d?$/.test(cleanId)) {
      const res = await fetch(`https://patents.google.com/patent/${cleanId}/en`);
      if (!res.ok) throw new Error(`Patent lookup HTTP ${res.status} for ${cleanId}`);
      const html = await res.text();
      const title = extractMeta(html, "DC.title")[0] ?? "";
      const date = extractMeta(html, "DC.date")[0] ?? "";
      const absMatch = /<section[^>]*itemprop="abstract"[^>]*>([\s\S]*?)<\/section>/i.exec(html);
      const abstract = (absMatch?.[1] ?? "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const refs = [...new Set(html.match(/\b(?:US|EP|WO)\d{6,11}[A-Z]\d?\b/g) ?? [])].slice(0, 25);
      return JSON.stringify({ patent: cleanId, title, date, abstract, citedOrRelated: refs });
    }
    const limit = a.limit ?? 10;
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=${limit}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Prior-art search HTTP ${res.status}`);
    const body = (await res.json()) as {
      results?: Array<{ id?: string; title?: string; publication_year?: number; doi?: string }>;
    };
    const hits = (body.results ?? []).map((w) => ({
      title: w.title ?? "",
      year: w.publication_year ?? null,
      doi: w.doi ?? w.id ?? "",
    }));
    return JSON.stringify({ query: q, note: "keyword prior-art search via OpenAlex", hits });
  },
});

function splitClaimElements(text: string): string[] {
  return text
    .split(/(?:;\s*|:\s*\n|\n+\s*\([a-z0-9]+\)\s*)/i)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length >= 8);
}

function tokenSet(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3),
  );
}

const claimDiff = defineTool<{
  draft_path: string;
  reference_text?: string;
  reference_path?: string;
}>({
  name: "claim_diff",
  description:
    "Segment claims in an invention draft into numbered limitations and compare token/element coverage against reference prior-art claims.",
  parameters: {
    type: "object",
    properties: {
      draft_path: { type: "string", minLength: 1 },
      reference_text: { type: "string" },
      reference_path: { type: "string", minLength: 1 },
    },
    required: ["draft_path"],
    additionalProperties: false,
  },
  permission: "read",
  paths: (a) => [
    { path: a.draft_path, access: "read" as const },
    ...(a.reference_path ? [{ path: a.reference_path, access: "read" as const }] : []),
  ],
  async run(a, ctx) {
    const draft = readFileSync(resolve(ctx.cwd, a.draft_path), "utf8");
    const ref = a.reference_path
      ? readFileSync(resolve(ctx.cwd, a.reference_path), "utf8")
      : (a.reference_text ?? "");
    if (!ref.trim()) throw new Error("Provide either `reference_text` or `reference_path`.");
    const refTokens = tokenSet(ref);
    const elements = splitClaimElements(draft);
    const matrix = elements.map((el, i) => {
      const toks = [...tokenSet(el)];
      const shared = toks.filter((t) => refTokens.has(t));
      const overlap = toks.length ? shared.length / toks.length : 0;
      const status =
        overlap >= 0.65 ? "LITERAL_OVERLAP" : overlap >= 0.3 ? "PARTIAL" : "MISSING_IN_REF";
      return { element: i + 1, status, overlap: Number(overlap.toFixed(2)), text: el, shared };
    });
    return JSON.stringify({ draftPath: a.draft_path, elementCount: matrix.length, matrix });
  },
});

const citeTree = defineTool<{
  root_id: string;
  backward?: string[];
  forward?: string[];
}>({
  name: "cite_tree",
  description:
    "Assemble forward and backward patent citations for a root patent ID into a structured JSON + Markdown graph.",
  parameters: {
    type: "object",
    properties: {
      root_id: { type: "string", minLength: 2 },
      backward: { type: "array", items: { type: "string" } },
      forward: { type: "array", items: { type: "string" } },
    },
    required: ["root_id"],
    additionalProperties: false,
  },
  permission: "read",
  async run(a) {
    const back = [...new Set(a.backward ?? [])];
    const fwd = [...new Set(a.forward ?? [])];
    const md = [
      `# Citation Graph: ${a.root_id}`,
      "",
      `## Backward Citations (${back.length})`,
      ...(back.length ? back.map((id) => `- ${id} ──▶ ${a.root_id}`) : ["- (none)"]),
      "",
      `## Forward Citations (${fwd.length})`,
      ...(fwd.length ? fwd.map((id) => `- ${a.root_id} ──▶ ${id}`) : ["- (none)"]),
    ].join("\n");
    return JSON.stringify({ root: a.root_id, backward: back, forward: fwd, markdown: md });
  },
});

export const patentTools: Tool[] = [usptoEpoSearch, claimDiff, citeTree];
