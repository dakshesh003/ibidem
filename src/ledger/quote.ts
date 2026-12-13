import { createHash } from "node:crypto";
import type { LocationSpan } from "./types.js";

export function normalizeWhitespace(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function sha256Text(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

const MARKER_RX = /\[(p\.|f\.|l\.|ll\.|sec\.)\s*([^\]\n]+)\]/gi;

/**
 * Index explicit archival location markers ([p. ...], [f. ...], [l. ...], [ll. ...], [sec. ...])
 * plus automatic 1-based line spans (`l. 1`, `l. 2`, ...) across a source text.
 */
export function indexSourceLocations(sourceId: string, text: string): LocationSpan[] {
  const spans: LocationSpan[] = [];
  const markers: Array<{ kind: string; label: string; start: number }> = [];
  let m: RegExpExecArray | null;
  MARKER_RX.lastIndex = 0;
  while ((m = MARKER_RX.exec(text)) !== null) {
    markers.push({
      kind: m[1]!.toLowerCase(),
      label: normalizeWhitespace(`${m[1]!.toLowerCase()} ${m[2]!}`),
      start: m.index,
    });
  }
  for (let i = 0; i < markers.length; i++) {
    const cur = markers[i]!;
    const next = markers[i + 1];
    spans.push({
      source_id: sourceId,
      location: cur.label,
      start_offset: cur.start,
      end_offset: next ? next.start : text.length,
    });
  }

  let offset = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const end = offset + line.length;
    spans.push({
      source_id: sourceId,
      location: `l. ${i + 1}`,
      start_offset: offset,
      end_offset: end,
    });
    offset = end + 1;
  }
  return spans;
}

function resolveLocationRange(
  spans: LocationSpan[],
  location: string,
): { start: number; end: number; matched: LocationSpan } | undefined {
  const norm = normalizeWhitespace(location).toLowerCase();
  const exact = spans.find((s) => normalizeWhitespace(s.location).toLowerCase() === norm);
  if (exact) return { start: exact.start_offset, end: exact.end_offset, matched: exact };

  const lineRange = /^ll?\.\s*(\d+)\s*-\s*(\d+)$/i.exec(norm);
  if (lineRange) {
    const a = Number(lineRange[1]);
    const b = Number(lineRange[2]);
    const first = spans.find((s) => s.location === `l. ${a}`);
    const last = spans.find((s) => s.location === `l. ${b}`);
    if (first && last && last.end_offset >= first.start_offset) {
      return {
        start: first.start_offset,
        end: last.end_offset,
        matched: {
          source_id: first.source_id,
          location: `ll. ${a}-${b}`,
          start_offset: first.start_offset,
          end_offset: last.end_offset,
        },
      };
    }
  }
  return undefined;
}

/**
 * Epistemic guard: succeeds ONLY when the whitespace-normalized quote appears
 * verbatim inside the stated location span of the source text.
 */
export function verifyQuoteInLocation(
  text: string,
  spans: LocationSpan[],
  location: string,
  quote: string,
): { ok: boolean; matchedSpan?: LocationSpan; reason?: string } {
  const normQuote = normalizeWhitespace(quote);
  if (!normQuote) return { ok: false, reason: "Quote cannot be empty." };
  const resolved = resolveLocationRange(spans, location);
  if (!resolved) {
    return {
      ok: false,
      reason: `Location "${location}" not found in source index.`,
    };
  }
  const slice = normalizeWhitespace(text.slice(resolved.start, resolved.end));
  if (!slice.includes(normQuote)) {
    return {
      ok: false,
      reason: `Quote not found verbatim inside stated location "${location}".`,
    };
  }
  return { ok: true, matchedSpan: resolved.matched };
}
