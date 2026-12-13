import type { Sandbox } from "../core/types.js";
import { runProcess, safeEnv } from "./proc.js";

/**
 * Runs commands directly on this machine, in the project directory, with a
 * scrubbed environment (so API keys do not leak into commands) and a timeout.
 * This is NOT a security boundary: a command can still read or write anything
 * your user account can. Use the docker backend for isolation.
 */
export class LocalSandbox implements Sandbox {
  readonly name = "local";
  constructor(private cwd: string) {}

  exec(command: string, opts: { timeoutMs: number }) {
    return runProcess("sh", ["-c", command], {
      cwd: this.cwd,
      env: safeEnv(this.cwd),
      timeoutMs: opts.timeoutMs,
    });
  }
}
