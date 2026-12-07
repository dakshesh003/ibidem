import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { CLI_NAME, DATA_DIR } from "../constants.js";
import type { Config } from "../core/config.js";
import type { ExecResult, Sandbox } from "../core/types.js";
import { runProcess } from "./proc.js";

/**
 * One throwaway container per command. The project is mounted at /work; the
 * data directory is mounted read-only on top so a command cannot rewrite config,
 * extensions or session logs. Network is off unless sandbox.network = true.
 */
export class DockerSandbox implements Sandbox {
  readonly name = "docker";
  constructor(
    private cwd: string,
    private cfg: Config["sandbox"],
  ) {}

  async exec(command: string, opts: { timeoutMs: number }): Promise<ExecResult> {
    const name = `${CLI_NAME}-${randomBytes(4).toString("hex")}`;
    const mounts = ["-v", `${this.cwd}:/work`];
    if (existsSync(join(this.cwd, DATA_DIR)))
      mounts.push("-v", `${join(this.cwd, DATA_DIR)}:/work/${DATA_DIR}:ro`);
    const args = [
      "run",
      "--rm",
      "--name",
      name,
      "--network",
      this.cfg.network ? "bridge" : "none",
      "--memory",
      this.cfg.memory,
      "--pids-limit",
      "256",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      ...(process.getuid ? ["--user", `${process.getuid()}:${process.getgid?.() ?? 0}`] : []),
      ...mounts,
      "-w",
      "/work",
      this.cfg.image,
      "sh",
      "-c",
      command,
    ];
    const r = await runProcess("docker", args, {
      cwd: this.cwd,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      timeoutMs: opts.timeoutMs,
      // Killing the docker client does not stop the container, so ask docker to.
      onTimeout: () =>
        void runProcess("docker", ["kill", name], {
          cwd: this.cwd,
          env: { PATH: process.env.PATH },
          timeoutMs: 10_000,
        }),
    });
    if (r.exitCode === null && /ENOENT/.test(r.stderr))
      r.stderr += `\nDocker was not found. Install Docker, or set sandbox.backend = "local" (no isolation).`;
    return r;
  }
}
