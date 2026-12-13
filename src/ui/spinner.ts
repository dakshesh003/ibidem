import { truncateVisible, type Style } from "./style.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ESC = String.fromCharCode(27);

export interface Spinner {
  start(label: string): void;
  update(label: string): void;
  setDraft(draft: string): void;
  stop(): void;
}

/** In-place activity spinner on TTY; silent/no-control-chars in non-TTY tests. */
export function createSpinner(st: Style, stream: NodeJS.WriteStream = process.stdout): Spinner {
  let timer: ReturnType<typeof setInterval> | null = null;
  let frameIdx = 0;
  let startedAt = 0;
  let currentLabel = "";
  let draftText = "";
  const interactive = Boolean(stream.isTTY);

  const render = () => {
    if (!interactive) return;
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    const frame = st.accent(FRAMES[frameIdx % FRAMES.length]!);
    frameIdx++;
    const draftPart = draftText ? `  ${st.accent("›")} ${st.text(draftText)}` : "";
    const maxW = Math.max(1, (stream.columns ?? 80) - 1);
    const line = truncateVisible(
      `${frame} ${st.gold(currentLabel)} ${st.dim(`· ${elapsed}s`)}${draftPart}`,
      maxW,
    );
    stream.write(`\r${ESC}[2K${line}`);
  };

  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (interactive && currentLabel) {
      stream.write(`\r${ESC}[2K`);
    }
    currentLabel = "";
  };

  const start = (label: string) => {
    stop();
    currentLabel = label;
    startedAt = Date.now();
    frameIdx = 0;
    if (!interactive) return;
    render();
    timer = setInterval(render, 85);
    timer.unref?.();
  };

  const update = (label: string) => {
    currentLabel = label;
    if (interactive && timer) render();
  };

  const setDraft = (draft: string) => {
    draftText = draft;
    if (interactive && timer) render();
  };

  return { start, update, setDraft, stop };
}
