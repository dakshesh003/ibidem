import { type Style, padRightVisible, truncateVisible, visibleLength, wrapText } from "./style.js";

function renderInline(line: string, st: Style): string {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const end = line.indexOf("`", i + 1);
      if (end !== -1) {
        out += st.code(line.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    if (line.startsWith("**", i)) {
      const end = line.indexOf("**", i + 2);
      if (end !== -1) {
        out += st.bold(line.slice(i + 2, end));
        i = end + 2;
        continue;
      }
    }
    if (line[i] === "*" && line[i + 1] !== " " && line[i + 1] !== "*") {
      const end = line.indexOf("*", i + 1);
      if (end !== -1 && line[end - 1] !== " ") {
        out += st.italic(line.slice(i + 1, end));
        i = end + 1;
        continue;
      }
    }
    out += line[i];
    i++;
  }
  return out;
}

function renderCodeBlock(lines: string[], lang: string, st: Style, width: number): string[] {
  const innerMax = Math.max(20, Math.min(width - 4, 96));
  const longest = lines.reduce((m, l) => Math.max(m, [...l].length), lang.length + 2);
  const boxInner = Math.max(Math.min(Math.max(longest, 24), innerMax), lang.length + 4);
  const label = lang ? ` ${lang} ` : "";
  const topDashes = Math.max(1, boxInner + 2 - label.length - 1);
  const top =
    st.border(`╭─`) + (label ? st.gold(label) : "") + st.border(`${"─".repeat(topDashes)}╮`);
  const bottom = st.border(`╰${"─".repeat(boxInner + 2)}╯`);

  const out = [top];
  for (const raw of lines.length ? lines : [""]) {
    const chunks = raw.length === 0 ? [""] : wrapText(raw, boxInner);
    for (const chunk of chunks) {
      const clipped = truncateVisible(chunk, boxInner);
      const padded = padRightVisible(st.code(clipped), boxInner);
      out.push(`${st.border("│")} ${padded} ${st.border("│")}`);
    }
  }
  out.push(bottom);
  return out;
}

/** Zero-dependency ANSI markdown formatter tuned for scrollback terminals. */
export function renderMarkdown(md: string, st: Style, width = 80): string {
  const maxW = Math.max(24, width - 2);
  const src = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];

  let inFence = false;
  let fenceLang = "";
  let fenceLines: string[] = [];

  const flushFence = () => {
    out.push(...renderCodeBlock(fenceLines, fenceLang, st, maxW));
    inFence = false;
    fenceLang = "";
    fenceLines = [];
  };

  for (const line of src) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      if (inFence) {
        flushFence();
      } else {
        inFence = true;
        fenceLang = trimmed.slice(3).trim();
        fenceLines = [];
      }
      continue;
    }
    if (inFence) {
      fenceLines.push(line);
      continue;
    }

    if (trimmed === "") {
      out.push("");
      continue;
    }

    if (trimmed === "---" || trimmed === "***" || trimmed === "___") {
      out.push(st.border("─".repeat(Math.min(maxW, 60))));
      continue;
    }

    if (trimmed.startsWith("### ")) {
      out.push(st.accent(st.bold(trimmed.slice(4))));
      continue;
    }
    if (trimmed.startsWith("## ")) {
      out.push(st.gold(st.bold(trimmed.slice(3))));
      continue;
    }
    if (trimmed.startsWith("# ")) {
      const title = trimmed.slice(2);
      out.push(st.gold(st.bold(title)));
      out.push(st.border("─".repeat(Math.min(maxW, Math.max(12, visibleLength(title))))));
      continue;
    }

    if (trimmed.startsWith("> ")) {
      const body = renderInline(trimmed.slice(2), st);
      for (const wrapped of wrapText(body, maxW - 4)) {
        out.push(`${st.accent("│")} ${st.dim(wrapped)}`);
      }
      continue;
    }

    const bulletMatch = /^([-*])\s+(.*)$/.exec(trimmed);
    if (bulletMatch) {
      const body = renderInline(bulletMatch[2] ?? "", st);
      const wrapped = wrapText(body, maxW - 4);
      wrapped.forEach((part, idx) => {
        out.push(idx === 0 ? `  ${st.accent("•")} ${st.text(part)}` : `    ${st.text(part)}`);
      });
      continue;
    }

    const numMatch = /^(\d+\.)\s+(.*)$/.exec(trimmed);
    if (numMatch) {
      const num = numMatch[1] ?? "1.";
      const body = renderInline(numMatch[2] ?? "", st);
      const indent = " ".repeat(num.length + 3);
      const wrapped = wrapText(body, maxW - indent.length);
      wrapped.forEach((part, idx) => {
        out.push(idx === 0 ? `  ${st.gold(num)} ${st.text(part)}` : `${indent}${st.text(part)}`);
      });
      continue;
    }

    const rendered = renderInline(line, st);
    for (const wrapped of wrapText(rendered, maxW)) {
      out.push(st.text(wrapped));
    }
  }

  if (inFence) flushFence();
  return out.join("\n");
}
