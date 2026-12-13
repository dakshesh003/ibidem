import type { CalendarKind, HistoricalDate } from "./types.js";

/**
 * Parse historical dates while preserving ambiguity, uncertainty markers, and
 * original calendar notation. Never silently collapse "c. 1650" to "1650".
 */
export function parseHistoricalDate(
  raw: string,
  calendar: CalendarKind = "unknown",
): HistoricalDate {
  const text = raw.trim();
  if (!text) return { calendar, certainty: "unknown", original_text: raw };

  const isDateToken = (v: string) => /^\d{3,4}$/.test(v) || /^\d{3,4}-\d{2}-\d{2}$/.test(v);

  const circa = /^(?:c\.|ca\.|circa|approx\.?)\s+(\S+)$/i.exec(text);
  if (circa && isDateToken(circa[1]!)) {
    const y = circa[1]!;
    return {
      start: y,
      end: y,
      calendar,
      certainty: "circa",
      original_text: text,
    };
  }
  const before = /^(?:before|ante|by)\s+(\S+)$/i.exec(text);
  if (before && isDateToken(before[1]!)) {
    return { end: before[1]!, calendar, certainty: "before", original_text: text };
  }
  const after = /^(?:after|post)\s+(\S+)$/i.exec(text);
  if (after && isDateToken(after[1]!)) {
    return { start: after[1]!, calendar, certainty: "after", original_text: text };
  }
  const rangeParts = text.split(/\s*(?:\.\.|–|-|\bto\b)\s*/i);
  if (rangeParts.length === 2 && isDateToken(rangeParts[0]!) && isDateToken(rangeParts[1]!)) {
    return {
      start: rangeParts[0]!,
      end: rangeParts[1]!,
      calendar,
      certainty: "range",
      original_text: text,
    };
  }
  const normalized = text.replace(/\s+/g, " ");
  const century =
    /^(\d{1,2})(?:st|nd|rd|th) century (BCE|CE|AD)$/i.exec(normalized) ??
    /^(\d{1,2})(?:st|nd|rd|th) century$/i.exec(normalized);
  if (century) {
    const c = Number(century[1]);
    const isBce = century[2]?.toUpperCase() === "BCE";
    if (isBce) {
      return {
        start: `-${String(c * 100).padStart(4, "0")}`,
        end: `-${String((c - 1) * 100 + 1).padStart(4, "0")}`,
        calendar,
        certainty: "century",
        original_text: text,
      };
    }
    return {
      start: String((c - 1) * 100 + 1).padStart(4, "0"),
      end: String(c * 100).padStart(4, "0"),
      calendar,
      certainty: "century",
      original_text: text,
    };
  }
  const bce = /^(\d{1,4})\s*BCE$/i.exec(text);
  if (bce) {
    const y = `-${bce[1]!.padStart(4, "0")}`;
    return { start: y, end: y, calendar, certainty: "exact", original_text: text };
  }
  if (/^\d{4}$/.test(text) || /^\d{4}-\d{2}$/.test(text) || /^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return {
      start: text,
      end: text,
      calendar,
      certainty: "exact",
      original_text: text,
    };
  }
  return { calendar, certainty: "unknown", original_text: text };
}

function gregorianToJdn(y: number, m: number, d: number): number {
  const a = Math.floor((14 - m) / 12);
  const y1 = y + 4800 - a;
  const m1 = m + 12 * a - 3;
  return (
    d +
    Math.floor((153 * m1 + 2) / 5) +
    365 * y1 +
    Math.floor(y1 / 4) -
    Math.floor(y1 / 100) +
    Math.floor(y1 / 400) -
    32045
  );
}

function julianToJdn(y: number, m: number, d: number): number {
  const a = Math.floor((14 - m) / 12);
  const y1 = y + 4800 - a;
  const m1 = m + 12 * a - 3;
  return d + Math.floor((153 * m1 + 2) / 5) + 365 * y1 + Math.floor(y1 / 4) - 32083;
}

function jdnToGregorian(jdn: number): string {
  const f = jdn + 1401 + Math.floor((Math.floor((4 * jdn + 274277) / 146097) * 3) / 4) - 38;
  const e = 4 * f + 3;
  const g = Math.floor((e % 1461) / 4);
  const h = 5 * g + 2;
  const d = Math.floor((h % 153) / 5) + 1;
  const m = ((Math.floor(h / 153) + 2) % 12) + 1;
  const y = Math.floor(e / 1461) - 4716 + Math.floor((12 + 2 - m) / 12);
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function jdnToJulian(jdn: number): string {
  const b = jdn + 1524;
  const c = Math.floor((b - 122.1) / 365.25);
  const d = Math.floor(365.25 * c);
  const e = Math.floor((b - d) / 30.6001);
  const day = b - d - Math.floor(30.6001 * e);
  const month = e < 14 ? e - 1 : e - 13;
  const year = month > 2 ? c - 4716 : c - 4715;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Convert an exact YYYY-MM-DD HistoricalDate between Julian and Gregorian calendars
 * using astronomical JDN. Returns a derived value without mutating the stored record.
 */
export function convertDateOnDemand(
  date: HistoricalDate,
  targetCalendar: "Julian" | "Gregorian",
): { converted?: string; jdn?: number; note?: string } {
  if (date.calendar === "unknown") {
    return { note: `Calendar is unknown for "${date.original_text}"; cannot convert safely.` };
  }
  if (!date.start || !/^\d{4}-\d{2}-\d{2}$/.test(date.start)) {
    return {
      note: `Date "${date.original_text}" lacks an exact YYYY-MM-DD day; uncertainty preserved.`,
    };
  }
  const [y, m, d] = date.start.split("-").map(Number) as [number, number, number];
  const jdn = date.calendar === "Julian" ? julianToJdn(y, m, d) : gregorianToJdn(y, m, d);
  if (date.calendar === targetCalendar) return { converted: date.start, jdn };
  return {
    converted: targetCalendar === "Gregorian" ? jdnToGregorian(jdn) : jdnToJulian(jdn),
    jdn,
  };
}
