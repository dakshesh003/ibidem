import type { Sandbox } from "../core/types.js";
import { runProcess } from "./proc.js";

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
    const env: NodeJS.ProcessEnv = {};
    for (const k of ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR"])
      if (process.env[k]) env[k] = process.env[k];
    env.HOME = this.cwd;
    return runProcess("sh", ["-c", command], { cwd: this.cwd, env, timeoutMs: opts.timeoutMs });
  }
}
