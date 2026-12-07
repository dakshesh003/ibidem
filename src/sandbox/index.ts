import type { Config } from "../core/config.js";
import type { Sandbox } from "../core/types.js";
import { DockerSandbox } from "./docker.js";
import { LocalSandbox } from "./local.js";

export function createSandbox(cfg: Config["sandbox"], cwd: string): Sandbox {
  switch (cfg.backend) {
    case "local":
      return new LocalSandbox(cwd);
    case "docker":
      return new DockerSandbox(cwd, cfg);
    case "ssh":
      throw new Error('sandbox.backend = "ssh" is not implemented yet (planned for a later stage)');
  }
}
