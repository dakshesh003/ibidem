import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Config } from "../core/config.js";
import { scrubbedMcpEnv } from "../mcp/client.js";

export interface ExtensionManifest {
  name: string;
  version?: string;
  entry: string;
  trusted?: boolean;
  hooks?: Array<"before_tool" | "after_tool" | "on_message">;
}

export interface HookResult {
  allow?: boolean;
  reason?: string;
}

export interface LoadedExtension {
  name: string;
  mode: "subprocess" | "in-process";
  callHook(hook: string, params: Record<string, unknown>): Promise<HookResult>;
  close(): Promise<void>;
}

const WORKER_PATH = fileURLToPath(new URL("./worker.mjs", import.meta.url));
let cachedPermissionSupport: boolean | undefined;

/** Probe whether this Node runtime supports --permission cleanly. */
export function supportsNodePermissionFlag(): boolean {
  if (cachedPermissionSupport !== undefined) return cachedPermissionSupport;
  const r = spawnSync(process.execPath, ["--permission", "-e", "process.exit(0)"], {
    stdio: "ignore",
    timeout: 3000,
  });
  cachedPermissionSupport = r.status === 0;
  return cachedPermissionSupport;
}

function readManifest(extDir: string): ExtensionManifest {
  const mfPath = join(extDir, "manifest.json");
  if (!existsSync(mfPath)) throw new Error(`Extension manifest not found: ${mfPath}`);
  const mf = JSON.parse(readFileSync(mfPath, "utf8")) as ExtensionManifest;
  if (!mf.name || !mf.entry) throw new Error(`Invalid extension manifest in ${mfPath}`);
  return mf;
}

async function loadSubprocessExtension(
  extDir: string,
  mf: ExtensionManifest,
  apiKeyEnv?: string,
): Promise<LoadedExtension> {
  const entryAbs = resolve(extDir, mf.entry);
  const args = supportsNodePermissionFlag()
    ? ["--permission", `--allow-fs-read=${resolve(dirname(entryAbs))}`, WORKER_PATH, entryAbs]
    : [WORKER_PATH, entryAbs];
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: scrubbedMcpEnv(process.env, apiKeyEnv),
  });
  let nextId = 1;
  let buf = "";
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (typeof msg.id !== "number") continue;
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "extension error"));
        else p.resolve(msg.result);
      } catch {
        /* ignore */
      }
    }
  });

  const rpc = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  await rpc("ping", {});
  return {
    name: mf.name,
    mode: "subprocess",
    async callHook(hook, params) {
      const r = (await rpc(hook, params)) as HookResult | undefined;
      return r ?? { allow: true };
    },
    async close() {
      pending.clear();
      if (!child.killed) child.kill("SIGTERM");
    },
  };
}

export async function loadExtensions(
  config: Config,
  cwd: string,
  warn: (msg: string) => void = console.error,
): Promise<LoadedExtension[]> {
  if (!config.extensions.enabled) return [];
  const loaded: LoadedExtension[] = [];
  for (const rawPath of config.extensions.paths) {
    const extDir = resolve(cwd, rawPath);
    const mf = readManifest(extDir);
    if (mf.trusted === true && config.extensions.allow_in_process === true) {
      warn(`warning: loading extension "${mf.name}" in-process (trusted + allow_in_process=true)`);
      const mod = (await import(pathToFileURL(resolve(extDir, mf.entry)).href)) as Record<
        string,
        unknown
      >;
      const hooks = (mod.default ?? mod) as Record<
        string,
        ((p: Record<string, unknown>) => Promise<HookResult> | HookResult) | undefined
      >;
      loaded.push({
        name: mf.name,
        mode: "in-process",
        async callHook(hook, params) {
          const fn = hooks[hook];
          return fn ? ((await fn(params)) ?? { allow: true }) : { allow: true };
        },
        async close() {
          /* none */
        },
      });
    } else {
      loaded.push(await loadSubprocessExtension(extDir, mf, config.model.api_key_env));
    }
  }
  return loaded;
}
