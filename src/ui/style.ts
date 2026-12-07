import type { Config } from "../core/config.js";

export type ThemeName = Config["ui"]["theme"];

interface Palette {
  accent24: string;
  accent256: string;
  gold24: string;
  gold256: string;
  text24: string;
  text256: string;
  dim24: string;
  dim256: string;
  border24: string;
  border256: string;
  ok24: string;
  ok256: string;
  warn24: string;
  warn256: string;
  err24: string;
  err256: string;
  code24: string;
  code256: string;
}

const PALETTES: Record<Exclude<ThemeName, "plain">, Palette> = {
  // Archival Crimson: oxblood/crimson accent + parchment gold + warm ivory ink
  maroon: {
    accent24: "38;2;200;75;92",
    accent256: "38;5;167",
    gold24: "38;2;229;192;123",
    gold256: "38;5;180",
    text24: "38;2;237;230;223",
    text256: "38;5;254",
    dim24: "38;2;139;130;124",
    dim256: "38;5;245",
    border24: "38;2;130;68;76",
    border256: "38;5;95",
    ok24: "38;2;115;201;145",
    ok256: "38;5;114",
    warn24: "38;2;229;192;123",
    warn256: "38;5;180",
    err24: "38;2;224;108;117",
    err256: "38;5;203",
    code24: "38;2;212;151;108",
    code256: "38;5;173",
  },
  // Cool Scholarly Slate: steel blue + ice cyan + crisp silver
  slate: {
    accent24: "38;2;107;164;217",
    accent256: "38;5;67",
    gold24: "38;2;127;216;232",
    gold256: "38;5;116",
    text24: "38;2;220;227;234",
    text256: "38;5;253",
    dim24: "38;2;130;142;156",
    dim256: "38;5;245",
    border24: "38;2;68;96;124",
    border256: "38;5;60",
    ok24: "38;2;115;201;145",
    ok256: "38;5;114",
    warn24: "38;2;229;192;123",
    warn256: "38;5;180",
    err24: "38;2;224;108;117",
    err256: "38;5;203",
    code24: "38;2;152;195;121",
    code256: "38;5;114",
  },
};

const ESC = String.fromCharCode(27);

export interface Style {
  readonly theme: ThemeName;
  readonly color: boolean;
  readonly truecolor: boolean;
  accent(s: string): string;
  gold(s: string): string;
  text(s: string): string;
  dim(s: string): string;
  border(s: string): string;
  ok(s: string): string;
  warn(s: string): string;
  err(s: string): string;
  code(s: string): string;
  bold(s: string): string;
  italic(s: string): string;
}

export function stripAnsi(s: string): string {
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === ESC && s[i + 1] === "[") {
      const mIdx = s.indexOf("m", i + 2);
      if (mIdx !== -1 && mIdx - i <= 24) {
        i = mIdx + 1;
        continue;
      }
    }
    out += s[i];
    i++;
  }
  return out;
}

export function visibleLength(s: string): number {
  return [...stripAnsi(s)].length;
}

export function padRightVisible(s: string, width: number): string {
  const pad = Math.max(0, width - visibleLength(s));
  return s + " ".repeat(pad);
}

export function truncateVisible(s: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleLength(s) <= maxWidth) return s;
  const plain = [...stripAnsi(s)];
  if (maxWidth === 1) return "…";
  return plain.slice(0, maxWidth - 1).join("") + "…";
}

export function wrapText(input: string, width: number): string[] {
  const w = Math.max(4, width);
  const out: string[] = [];
  for (const rawLine of input.split("\n")) {
    if (rawLine.length === 0) {
      out.push("");
      continue;
    }
    const words = rawLine.trimEnd().split(" ");
    let current = "";
    for (const word of words) {
      if (word.length === 0) continue;
      if (visibleLength(word) > w) {
        if (current) {
          out.push(current);
          current = "";
        }
        const chars = [...stripAnsi(word)];
        for (let i = 0; i < chars.length; i += w) {
          out.push(chars.slice(i, i + w).join(""));
        }
        continue;
      }
      const next = current ? `${current} ${word}` : word;
      if (visibleLength(next) <= w) current = next;
      else {
        out.push(current);
        current = word;
      }
    }
    if (current) out.push(current);
  }
  return out.length ? out : [""];
}

export function termWidth(stream: NodeJS.WriteStream = process.stdout): number {
  const cols = stream.columns;
  return typeof cols === "number" && cols > 20 ? cols : 80;
}

/** Colour only on a real terminal, and never when NO_COLOR is set. */
export function makeStyle(theme: ThemeName, stream: NodeJS.WriteStream = process.stdout): Style {
  const color = Boolean(stream.isTTY) && !process.env.NO_COLOR && theme !== "plain";
  const ct = (process.env.COLORTERM ?? "").toLowerCase();
  const truecolor = color && (ct.includes("truecolor") || ct.includes("24bit"));
  const wrap = (code: string) => (s: string) =>
    color && code ? `${ESC}[${code}m${s}${ESC}[0m` : s;

  if (theme === "plain" || !color) {
    const id = (s: string) => s;
    return {
      theme,
      color: false,
      truecolor: false,
      accent: id,
      gold: id,
      text: id,
      dim: id,
      border: id,
      ok: id,
      warn: id,
      err: id,
      code: id,
      bold: id,
      italic: id,
    };
  }

  const p = PALETTES[theme];
  const pick = (c24: string, c256: string) => wrap(truecolor ? c24 : c256);

  return {
    theme,
    color: true,
    truecolor,
    accent: pick(p.accent24, p.accent256),
    gold: pick(p.gold24, p.gold256),
    text: pick(p.text24, p.text256),
    dim: pick(p.dim24, p.dim256),
    border: pick(p.border24, p.border256),
    ok: pick(p.ok24, p.ok256),
    warn: pick(p.warn24, p.warn256),
    err: pick(p.err24, p.err256),
    code: pick(p.code24, p.code256),
    bold: wrap("1"),
    italic: wrap("3"),
  };
}
