import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { DATA_DIR } from "../constants.js";

const Mode = z.enum(["auto", "ask", "deny"]);
export type Mode = z.infer<typeof Mode>;

// A key pasted into config must fail loudly instead of being sent around.
const EnvName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be the NAME of an environment variable, not the key");

const ModelOverride = z
  .object({
    temperature: z.number().min(0).max(2).optional(),
    max_tokens: z.number().int().positive().optional(),
    price_in_per_mtok: z.number().nonnegative().optional(),
    price_out_per_mtok: z.number().nonnegative().optional(),
    extra_body: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

// Every key is required: defaults/ibidem.toml is the single source of defaults.
export const ConfigSchema = z
  .object({
    model: z
      .object({
        provider: z.enum(["openai-compatible", "anthropic"]),
        base_url: z.string().url(),
        api_key_env: EnvName.optional(),
        default: z.string().min(1),
        cheap: z.string().min(1),
        timeout_seconds: z.number().positive(),
        max_retries: z.number().int().min(0).max(5),
        retry_delay_ms: z.number().int().min(0),
        overrides: z.record(z.string(), ModelOverride),
      })
      .strict(),
    tasks: z.record(z.string(), z.string()),
    agent: z
      .object({
        profile: z.enum(["default", "math", "sec", "quant", "patent", "history"]),
        system_prompt_file: z.string(),
      })
      .strict(),
    verify: z
      .object({
        enabled: z.boolean(),
        max_attempts: z.number().int().min(0).max(10),
      })
      .strict(),
    compact: z
      .object({
        auto_threshold_tokens: z.number().int().nonnegative(),
        protect_last_turns: z.number().int().positive(),
        min_prune_chars: z.number().int().positive(),
      })
      .strict(),
    evolve: z
      .object({
        auto_reflect: z.boolean(),
        max_guardrail_chars: z.number().int().min(200).max(20000),
        default_k: z.number().int().min(1).max(5),
      })
      .strict(),
    limits: z
      .object({
        max_turns: z.number().int().positive(),
        max_total_tokens: z.number().int().nonnegative(),
        max_cost_usd: z.number().nonnegative(),
        max_wall_seconds: z.number().positive(),
        max_tool_output_chars: z.number().int().positive(),
        max_read_bytes: z.number().int().positive(),
      })
      .strict(),
    permissions: z
      .object({
        read: Mode,
        write: Mode,
        bash: Mode,
        network: Mode,
        ledger_status_change: Mode,
        tools: z.record(z.string(), Mode),
        read_paths: z.array(z.string()),
        write_paths: z.array(z.string()),
      })
      .strict(),
    ledger: z
      .object({
        require_verbatim_quote: z.boolean(),
        verifier: z.boolean(),
        require_human_approval: z.boolean(),
      })
      .strict(),
    mcp: z
      .object({
        enabled: z.boolean(),
        servers: z.record(
          z.string(),
          z
            .object({
              transport: z.enum(["stdio", "http"]),
              command: z.string().optional(),
              args: z.array(z.string()).optional(),
              url: z.string().url().optional(),
              headers: z.record(z.string(), z.string()).optional(),
              timeout_seconds: z.number().positive().optional(),
            })
            .strict(),
        ),
      })
      .strict(),
    extensions: z
      .object({
        enabled: z.boolean(),
        allow_in_process: z.boolean(),
        paths: z.array(z.string()),
      })
      .strict(),
    scheduler: z
      .object({
        enabled: z.boolean(),
        inbox_file: z.string().min(1),
        jobs: z.record(
          z.string(),
          z
            .object({
              schedule: z.string().min(1),
              prompt: z.string().min(1),
              profile: z.string().optional(),
              enabled: z.boolean().optional(),
            })
            .strict(),
        ),
      })
      .strict(),
    sandbox: z
      .object({
        backend: z.enum(["local", "docker", "ssh"]),
        network: z.boolean(),
        image: z.string().min(1),
        memory: z.string().min(1),
        default_timeout_seconds: z.number().positive(),
        max_timeout_seconds: z.number().positive(),
      })
      .strict(),
    session: z.object({ dir: z.string().min(1) }).strict(),
    ui: z
      .object({ language: z.string().min(1), theme: z.enum(["maroon", "slate", "plain"]) })
      .strict(),
  })
  .strict();
export type Config = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

export function deepMerge(a: Obj, b: Obj): Obj {
  const out: Obj = { ...a };
  for (const [k, v] of Object.entries(b)) {
    const prev = out[k];
    out[k] = isObj(prev) && isObj(v) ? deepMerge(prev, v) : v;
  }
  return out;
}

function readToml(path: string): Obj {
  try {
    return parseToml(readFileSync(path, "utf8"));
  } catch (e) {
    throw new ConfigError(`${path}: ${(e as Error).message}`);
  }
}

const RANK: Record<string, number> = { deny: 0, ask: 1, auto: 2 };
const BACKEND_RANK: Record<string, number> = { local: 0, ssh: 1, docker: 2 };

/**
 * A project folder may come from a shared archive or a stranger. Its config
 * may tighten the rules but must not loosen them, or redirect where API keys
 * go. Anything that would loosen is dropped with a warning. The user can opt in
 * with --trust-project. Returns a filtered copy.
 */
export function restrictProjectLayer(acc: Obj, layer: Obj, warn: (m: string) => void): Obj {
  const out = structuredClone(layer);
  const drop = (parent: unknown, key: string, why: string) => {
    if (isObj(parent) && key in parent) {
      delete parent[key];
      warn(`project config ignored: ${why}`);
    }
  };
  const accPerm = isObj(acc.permissions) ? acc.permissions : {};
  const perm = out.permissions;
  if (isObj(perm)) {
    for (const key of ["read", "write", "bash", "network", "ledger_status_change"]) {
      const v = perm[key];
      const base = accPerm[key];
      if (typeof v === "string" && typeof base === "string" && (RANK[v] ?? 0) > (RANK[base] ?? 0)) {
        drop(perm, key, `permissions.${key}="${v}" would loosen "${base}"`);
      }
    }
    if (isObj(perm.tools)) {
      for (const [t, v] of Object.entries(perm.tools)) {
        if (v === "auto") drop(perm.tools, t, `permissions.tools.${t}="auto"`);
      }
    }
    for (const key of ["read_paths", "write_paths"]) {
      const list = perm[key];
      if (Array.isArray(list)) {
        const kept = list.filter(
          (p) => typeof p === "string" && !isAbsolute(p) && !normalize(p).startsWith(".."),
        );
        if (kept.length !== list.length)
          warn(`project config: ${key} entries outside the project were dropped`);
        perm[key] = kept;
      }
    }
  }
  const accSandbox = isObj(acc.sandbox) ? acc.sandbox : {};
  if (isObj(out.sandbox)) {
    if (out.sandbox.network === true && accSandbox.network === false)
      drop(out.sandbox, "network", "sandbox.network=true would enable network");
    const nb = BACKEND_RANK[String(out.sandbox.backend)];
    const ob = BACKEND_RANK[String(accSandbox.backend)];
    if (nb !== undefined && ob !== undefined && nb < ob)
      drop(
        out.sandbox,
        "backend",
        `sandbox.backend="${String(out.sandbox.backend)}" is weaker than "${String(accSandbox.backend)}"`,
      );
  }
  if (isObj(out.model)) {
    drop(out.model, "base_url", "model.base_url could redirect your API key and conversations");
    drop(out.model, "api_key_env", "model.api_key_env could send a different secret");
  }
  if (isObj(out.mcp) && out.mcp.enabled === true) {
    drop(out.mcp, "enabled", "mcp.enabled=true would allow external server execution");
  }
  if (isObj(out.extensions) && out.extensions.allow_in_process === true) {
    drop(out.extensions, "allow_in_process", "extensions.allow_in_process=true is untrusted");
  }
  if (isObj(out.scheduler) && out.scheduler.enabled === true) {
    drop(out.scheduler, "enabled", "scheduler.enabled=true is untrusted");
  }
  return out;
}

/** Parse `a.b.c=value` flags (value is TOML if it parses, else a plain string). */
export function parseSetFlags(flags: string[]): Obj {
  const out: Obj = {};
  for (const f of flags) {
    const i = f.indexOf("=");
    if (i < 1) throw new ConfigError(`--set expects key=value, got "${f}"`);
    const path = f.slice(0, i).split(".");
    const raw = f.slice(i + 1);
    let value: unknown = raw;
    try {
      value = parseToml(`v = ${raw}`).v;
    } catch {
      /* not TOML: keep the string */
    }
    let cur = out;
    for (const seg of path.slice(0, -1)) {
      const next = cur[seg];
      cur = isObj(next) ? next : (cur[seg] = {});
    }
    cur[path[path.length - 1] as string] = value;
  }
  return out;
}

export interface LoadOptions {
  cwd: string;
  home?: string;
  overrides?: Obj;
  trustProject?: boolean;
  defaultsPath?: string;
}
export interface Loaded {
  config: Config;
  layers: string[];
  warnings: string[];
}

export const DEFAULTS_PATH = fileURLToPath(new URL("../../defaults/ibidem.toml", import.meta.url));

/** Layers: defaults < user file < project file < CLI flags. */
export function loadConfig(opts: LoadOptions): Loaded {
  const warnings: string[] = [];
  const layers: string[] = [];
  const defaultsPath = opts.defaultsPath ?? DEFAULTS_PATH;
  let merged = readToml(defaultsPath);
  layers.push(defaultsPath);

  const userFile = join(opts.home ?? homedir(), DATA_DIR, "config.toml");
  const projectFile = join(opts.cwd, DATA_DIR, "config.toml");
  if (existsSync(userFile)) {
    merged = deepMerge(merged, readToml(userFile));
    layers.push(userFile);
  }
  if (existsSync(projectFile) && resolve(projectFile) !== resolve(userFile)) {
    let layer = readToml(projectFile);
    if (!opts.trustProject) layer = restrictProjectLayer(merged, layer, (m) => warnings.push(m));
    merged = deepMerge(merged, layer);
    layers.push(projectFile);
  }
  if (opts.overrides && Object.keys(opts.overrides).length) {
    merged = deepMerge(merged, opts.overrides);
    layers.push("command-line flags");
  }
  const parsed = ConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(
      `Invalid configuration (layers: ${layers.join(" < ")}):\n${lines.join("\n")}`,
    );
  }
  return { config: parsed.data, layers, warnings };
}

/** Per-task model choice: task table entry, else the default. "default"/"cheap" are aliases. */
export function resolveModel(cfg: Config, task?: string): string {
  const pick = (task && cfg.tasks[task]) || "default";
  return pick === "default" ? cfg.model.default : pick === "cheap" ? cfg.model.cheap : pick;
}
