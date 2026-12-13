import { spawn } from "node:child_process";
import type { ExecResult } from "../core/types.js";

const MAX_CAPTURE = 1_000_000; // bytes per stream; a runaway command must not eat memory

/** Minimal scrubbed environment that strips host API keys and secrets. */
export function safeEnv(cwd: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ["PATH", "LANG", "LC_ALL", "TERM", "TMPDIR"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  env.HOME = cwd;
  return env;
}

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

export interface BgJobInfo {
  id: string;
  cmd: string;
  pid?: number;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  bytes: number;
}

interface BgJob {
  id: string;
  cmd: string;
  cwd: string;
  startedAt: number;
  exitCode: number | null;
  running: boolean;
  output: string;
  child: ReturnType<typeof spawn>;
  killTimer?: ReturnType<typeof setTimeout>;
}

/** In-process background command manager (Hermes process_manage style). */
export class BackgroundProcessManager {
  private jobs = new Map<string, BgJob>();
  private seq = 0;

  start(cmd: string, cwd: string): BgJobInfo {
    const id = `bg-${++this.seq}`;
    const child = spawn("sh", ["-c", cmd], {
      cwd,
      env: safeEnv(cwd),
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin?.on("error", () => {});
    const job: BgJob = {
      id,
      cmd,
      cwd,
      startedAt: Date.now(),
      exitCode: null,
      running: true,
      output: "",
      child,
    };
    const append = (prefix: string, chunk: Buffer) => {
      const next = job.output + prefix + chunk.toString("utf8");
      job.output = next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next;
    };
    child.stdout?.on("data", (c: Buffer) => append("", c));
    child.stderr?.on("data", (c: Buffer) => append("[stderr] ", c));
    child.on("close", (code) => {
      if (job.killTimer) {
        clearTimeout(job.killTimer);
        delete job.killTimer;
      }
      job.running = false;
      job.exitCode = code;
    });
    child.on("error", (e) => {
      if (job.killTimer) {
        clearTimeout(job.killTimer);
        delete job.killTimer;
      }
      job.running = false;
      append("[error] ", Buffer.from(e.message));
    });
    this.jobs.set(id, job);
    return this.info(job);
  }

  list(): BgJobInfo[] {
    return [...this.jobs.values()].map((j) => this.info(j));
  }

  status(id: string, tailLines = 60): { info: BgJobInfo; tail: string } {
    const j = this.jobs.get(id);
    if (!j) throw new Error(`Unknown background job "${id}"`);
    const lines = j.output.split("\n");
    return { info: this.info(j), tail: lines.slice(-Math.max(1, tailLines)).join("\n") };
  }

  sendInput(id: string, text: string): void {
    const j = this.jobs.get(id);
    if (!j) throw new Error(`Unknown background job "${id}"`);
    if (!j.running || !j.child.stdin) throw new Error(`Job "${id}" is not accepting input`);
    j.child.stdin.write(text.endsWith("\n") ? text : `${text}\n`);
  }

  kill(id: string): BgJobInfo {
    const j = this.jobs.get(id);
    if (!j) throw new Error(`Unknown background job "${id}"`);
    if (j.running && j.child.pid && !j.killTimer) {
      const pid = j.child.pid;
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        /* ignore */
      }
      const t = setTimeout(() => {
        delete j.killTimer;
        if (!j.running) return;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }, 1500);
      t.unref?.();
      j.killTimer = t;
    }
    return this.info(j);
  }

  killAll(): void {
    for (const j of this.jobs.values()) {
      if (j.killTimer) {
        clearTimeout(j.killTimer);
        delete j.killTimer;
      }
      if (j.running && j.child.pid) {
        try {
          process.kill(-j.child.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
        j.running = false;
      }
    }
  }

  private info(j: BgJob): BgJobInfo {
    return {
      id: j.id,
      cmd: j.cmd,
      ...(j.child.pid !== undefined ? { pid: j.child.pid } : {}),
      running: j.running,
      exitCode: j.exitCode,
      startedAt: j.startedAt,
      bytes: j.output.length,
    };
  }
}

export const bgProcessManager = new BackgroundProcessManager();

export function killAll(): void {
  bgProcessManager.killAll();
}

process.once("exit", killAll);
