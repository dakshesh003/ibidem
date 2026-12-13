import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DATA_DIR } from "../constants.js";
import type { Config, Mode } from "./config.js";
import type { Tool } from "./tools.js";
import type { ToolContext } from "./types.js";

export type Decision =
  | { action: "allow"; by: "policy" | "yolo" | "remembered" }
  | { action: "ask"; reason: string }
  | { action: "deny"; reason: string };

const exists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/**
 * Resolve symlinks on the deepest EXISTING ancestor, then re-append the rest.
 * This lets us judge a file that does not exist yet (write) without letting a
 * symlinked directory smuggle it outside the allow-list. Returns null when the
 * path cannot be resolved safely (e.g. a dangling symlink).
 */
export function realish(p: string): string | null {
  let cur = resolve(p);
  const rest: string[] = [];
  while (!exists(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    rest.unshift(basename(cur));
    cur = parent;
  }
  try {
    return join(realpathSync(cur), ...rest);
  } catch {
    return null;
  }
}

export function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export class Permissions {
  private remembered = new Set<string>();
  private readonly protectedDirs: string[];

  constructor(
    private cfg: Config["permissions"],
    private cwd: string,
    private opts: { yolo?: boolean; home?: string } = {},
  ) {
    this.protectedDirs = [join(cwd, DATA_DIR), join(opts.home ?? homedir(), DATA_DIR)]
      .map((d) => realish(d))
      .filter((d): d is string => d !== null);
  }

  /** "Always allow for this session" from an approval prompt. */
  remember(toolName: string): void {
    this.remembered.add(toolName);
  }

  withCwd(cwd: string): Permissions {
    const copy = new Permissions(this.cfg, cwd, this.opts);
    for (const name of this.remembered) copy.remember(name);
    return copy;
  }

  check(tool: Tool, args: unknown, ctx: ToolContext): Decision {
    // 1. Path rules apply in every mode, --yolo included.
    for (const { path, access } of tool.paths?.(args, ctx) ?? []) {
      const real = realish(resolve(this.cwd, path));
      if (real === null) return { action: "deny", reason: `cannot safely resolve path "${path}"` };
      if (access === "write" && this.protectedDirs.some((d) => isInside(d, real)))
        return { action: "deny", reason: `"${path}" is inside a protected ${DATA_DIR} directory` };
      const names =
        access === "write"
          ? this.cfg.write_paths
          : [...this.cfg.read_paths, ...this.cfg.write_paths];
      const roots = names
        .map((r) => realish(resolve(this.cwd, r)))
        .filter((r): r is string => r !== null);
      if (!roots.some((r) => isInside(r, real)))
        return {
          action: "deny",
          reason: `"${path}" is outside the allowed ${access} paths (${names.join(", ")})`,
        };
    }
    // 2. Mode: per-tool override, else the class named by the tool. Unknown class = ask.
    const classes: Record<string, Mode> = {
      read: this.cfg.read,
      write: this.cfg.write,
      bash: this.cfg.bash,
      network: this.cfg.network,
      ledger_status_change: this.cfg.ledger_status_change,
    };
    const mode = this.cfg.tools[tool.name] ?? classes[tool.permission] ?? "ask";
    if (mode === "deny")
      return { action: "deny", reason: `permission "${tool.name}" is set to deny` };
    if (mode === "auto") return { action: "allow", by: "policy" };
    if (this.remembered.has(tool.name)) return { action: "allow", by: "remembered" };
    if (this.opts.yolo) return { action: "allow", by: "yolo" };
    return { action: "ask", reason: `${tool.name} requires approval` };
  }
}
