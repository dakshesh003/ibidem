import { spawn } from "node:child_process";
import type { ExecResult } from "../core/types.js";

const MAX_CAPTURE = 1_000_000; // bytes per stream; a runaway command must not eat memory

export interface ProcOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Called on timeout so a backend can stop work the child process does not own (docker). */
  onTimeout?: () => void;
}

export function runProcess(cmd: string, args: string[], o: ProcOptions): Promise<ExecResult> {
  return new Promise((resolve) => {
    // detached = own process group, so a timeout can kill the whole tree.
    const child = spawn(cmd, args, {
      cwd: o.cwd,
      env: o.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const cap = (cur: string, chunk: Buffer) =>
      cur.length < MAX_CAPTURE ? cur + chunk.toString("utf8") : cur;
    child.stdout.on("data", (c: Buffer) => (stdout = cap(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = cap(stderr, c)));
    const timer = setTimeout(() => {
      timedOut = true;
      o.onTimeout?.();
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }, o.timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: `${stderr}${e.message}`, exitCode: null, timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}
