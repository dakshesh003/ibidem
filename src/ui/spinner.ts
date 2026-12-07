import type { Style } from "./style.js";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ESC = String.fromCharCode(27);

export interface Spinner {
  start(label: string): void;
  update(label: string): void;
  stop(): void;
}

/** In-place activity spinner on TTY; silent/no-control-chars in non-TTY tests. */
export function createSpinner(st: Style, stream: NodeJS.WriteStream = process.stdout): Spinner {
  let timer: ReturnType<typeof setInterval> | null = null;
  let frameIdx = 0;
  let startedAt = 0;
  let currentLabel = "";
  const interactive = Boolean(stream.isTTY) && st.color;

  const render = () => {
    if (!interactive) return;
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    const frame = st.accent(FRAMES[frameIdx % FRAMES.length]!);
    frameIdx++;
    stream.write(`\r${ESC}[2K${frame} ${st.gold(currentLabel)} ${st.dim(`· ${elapsed}s`)}`);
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

  return { start, update, stop };
}
