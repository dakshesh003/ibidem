import { emitKeypressEvents, type Key } from "node:readline";
import { padRightVisible, truncateVisible, visibleLength, type Style } from "./style.js";

export interface PaletteItem {
  id: string;
  label: string;
  category?: string;
  hint?: string;
  description?: string;
}

export interface PaletteRenderOptions {
  title: string;
  query?: string;
  selected: number;
  scrollOffset: number;
  width: number;
  maxVisible?: number;
  subtitle?: string;
}

export function filterPaletteItems(items: readonly PaletteItem[], query: string): PaletteItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter((it) => {
    const hay = `${it.id} ${it.label} ${it.category ?? ""} ${it.description ?? ""}`.toLowerCase();
    return hay.includes(q);
  });
}

export function computeViewport(
  selected: number,
  prevOffset: number,
  total: number,
  maxVisible: number,
): { offset: number; visible: number } {
  const visible = Math.max(1, Math.min(total, maxVisible));
  if (total <= visible) return { offset: 0, visible };
  let offset = Math.max(0, Math.min(prevOffset, total - visible));
  if (selected < offset) offset = selected;
  else if (selected >= offset + visible) offset = selected - visible + 1;
  return { offset, visible };
}

/**
 * Pure Hermes-style bordered scroll-list panel renderer (command palette & pickers).
 * Safe to test deterministically without a real TTY.
 */
export function renderPalettePanel(
  items: readonly PaletteItem[],
  opts: PaletteRenderOptions,
  st: Style,
): { lines: string[]; scrollOffset: number } {
  const boxW = Math.max(20, Math.min(opts.width, 92));
  const innerW = boxW - 2;
  const maxVisible = opts.maxVisible ?? 9;
  const { offset, visible } = computeViewport(
    opts.selected,
    opts.scrollOffset,
    items.length,
    maxVisible,
  );

  const maxTitleW = Math.max(4, boxW - 5);
  const titleText = truncateVisible(` ${opts.title} `, maxTitleW);
  const topDashes = Math.max(2, boxW - 3 - visibleLength(titleText));
  const top = `${st.border("╭─")}${st.gold(st.bold(titleText))}${st.border(`${"─".repeat(topDashes)}╮`)}`;
  const bottom = st.border(`╰${"─".repeat(innerW)}╯`);
  const boxRow = (body: string) =>
    `${st.border("│")}${padRightVisible(truncateVisible(body, innerW), innerW)}${st.border("│")}`;

  const lines: string[] = [top];
  if (opts.query !== undefined) {
    const qDisplay = opts.query ? st.text(opts.query) : st.dim("type to filter…");
    const countTag = st.dim(`${items.length}`);
    lines.push(
      boxRow(` ${st.accent("›")} ${st.dim("Filter:")} ${qDisplay} ${st.dim("·")} ${countTag}`),
    );
  } else if (opts.subtitle) {
    lines.push(boxRow(` ${st.dim(opts.subtitle)}`));
  }
  lines.push(st.border(`├${"─".repeat(innerW)}┤`));

  if (items.length === 0) {
    lines.push(boxRow(`   ${st.dim("(no matching items)")}`));
  } else {
    const slice = items.slice(offset, offset + visible);
    for (let i = 0; i < slice.length; i++) {
      const idx = offset + i;
      const item = slice[i]!;
      const active = idx === opts.selected;
      const lead = active ? st.accent(st.bold("❯ ")) : "  ";
      const labelTxt = active ? st.gold(st.bold(item.label)) : st.text(item.label);
      const hintTxt = item.hint ? ` ${st.dim(item.hint)}` : "";
      const catTxt = item.category ? ` ${st.dim(`[${item.category}]`)}` : "";
      const descTxt = item.description ? `  ${st.dim(item.description)}` : "";
      lines.push(boxRow(` ${lead}${labelTxt}${hintTxt}${catTxt}${descTxt}`));
    }
    if (items.length > visible) {
      lines.push(
        boxRow(`   ${st.dim(`Showing ${offset + 1}-${offset + slice.length} of ${items.length}`)}`),
      );
    }
  }

  lines.push(st.border(`├${"─".repeat(innerW)}┤`));
  lines.push(boxRow(` ${st.dim("↑/↓ move · Enter select · Esc cancel · Backspace/type filter")}`));
  lines.push(bottom);
  return { lines, scrollOffset: offset };
}

/**
 * Interactive raw-TTY command palette / picker.
 * Renders inline (no alternate screen) and erases itself cleanly when dismissed.
 */
export async function openInteractivePalette(
  allItems: readonly PaletteItem[],
  opts: {
    title: string;
    initialQuery?: string;
    filterable?: boolean;
    subtitle?: string;
    width?: number;
  },
  st: Style,
): Promise<PaletteItem | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY || allItems.length === 0) return null;

  const filterable = opts.filterable ?? true;
  let query = opts.initialQuery ?? "";
  let selected = 0;
  let scrollOffset = 0;
  let renderedLines = 0;
  const ESC = String.fromCharCode(27);

  const clearPanel = () => {
    if (renderedLines <= 0) return;
    process.stdout.write(`\r${ESC}[${renderedLines}A${ESC}[J`);
    renderedLines = 0;
  };

  const draw = () => {
    clearPanel();
    const filtered = filterable ? filterPaletteItems(allItems, query) : [...allItems];
    if (selected >= filtered.length) selected = Math.max(0, filtered.length - 1);
    const termRows = process.stdout.rows ?? 24;
    const maxVisible = Math.max(4, Math.min(12, termRows - 9));
    const width = opts.width ?? process.stdout.columns ?? 80;
    const res = renderPalettePanel(
      filtered,
      {
        title: opts.title,
        ...(filterable ? { query } : {}),
        ...(opts.subtitle ? { subtitle: opts.subtitle } : {}),
        selected,
        scrollOffset,
        width,
        maxVisible,
      },
      st,
    );
    scrollOffset = res.scrollOffset;
    process.stdout.write(`${res.lines.join("\n")}\n`);
    renderedLines = res.lines.length;
  };

  return new Promise((resolve) => {
    emitKeypressEvents(process.stdin);
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();

    const finish = (choice: PaletteItem | null) => {
      process.stdin.off("keypress", onKey);
      process.stdin.setRawMode(Boolean(wasRaw));
      clearPanel();
      resolve(choice);
    };

    const onKey = (str: string, key: Key) => {
      const filtered = filterable ? filterPaletteItems(allItems, query) : [...allItems];
      if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "g"))) {
        finish(null);
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        finish(filtered[selected] ?? null);
        return;
      }
      if (key.name === "up" || (key.ctrl && key.name === "p")) {
        selected = filtered.length ? (selected - 1 + filtered.length) % filtered.length : 0;
        draw();
        return;
      }
      if (key.name === "down" || (key.ctrl && key.name === "n")) {
        selected = filtered.length ? (selected + 1) % filtered.length : 0;
        draw();
        return;
      }
      if (key.name === "tab") {
        if (filtered[selected]) finish(filtered[selected]!);
        return;
      }
      if (filterable) {
        if (key.name === "backspace") {
          if (query.length > 0) {
            query = query.slice(0, -1);
            selected = 0;
            scrollOffset = 0;
            draw();
          }
          return;
        }
        if (str && !key.ctrl && !key.meta && /^[\w./ -]$/.test(str)) {
          query += str;
          selected = 0;
          scrollOffset = 0;
          draw();
        }
      }
    };

    process.stdin.on("keypress", onKey);
    draw();
  });
}
