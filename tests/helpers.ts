import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtinTools } from "../src/builtin/tools.js";
import { loadConfig, type Config } from "../src/core/config.js";
import type { RunDeps } from "../src/core/loop.js";
import { Permissions } from "../src/core/permissions.js";
import { Session } from "../src/core/session.js";
import { ToolRegistry } from "../src/core/tools.js";
import type { AssistantMessage, ModelResponse, Provider, ToolCall } from "../src/core/types.js";
import { LocalSandbox } from "../src/sandbox/local.js";

export function tmp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "ibidem-test-")));
}

export interface Project {
  dir: string;
  home: string;
  config: Config;
}

/** A throwaway project + empty home, using the real defaults file with optional overrides. */
export function project(overrides: Record<string, unknown> = {}): Project {
  const dir = tmp();
  const home = tmp();
  mkdirSync(join(dir, ".ibidem"), { recursive: true });
  const { config } = loadConfig({
    cwd: dir,
    home,
    overrides: { sandbox: { backend: "local" }, model: { retry_delay_ms: 1 }, ...overrides },
  });
  return { dir, home, config };
}

export const call = (
  name: string,
  args: unknown,
  id = `c_${name}_${Math.random().toString(36).slice(2, 6)}`,
): ToolCall => ({
  id,
  name,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
});
export const say = (content: string): AssistantMessage => ({ role: "assistant", content });
export const useTools = (...calls: ToolCall[]): AssistantMessage => ({
  role: "assistant",
  content: null,
  tool_calls: calls,
});

/** A provider that replays a fixed script and records what it was asked. */
export function scripted(
  script: AssistantMessage[] | ((n: number) => AssistantMessage),
): Provider & { requests: number } {
  const p = {
    name: "scripted",
    requests: 0,
    async chat(): Promise<ModelResponse> {
      const n = p.requests++;
      const message = typeof script === "function" ? script(n) : script[n];
      if (!message) throw new Error(`script exhausted at request ${n}`);
      return {
        message,
        usage: { inputTokens: 10, outputTokens: 5, estimated: false },
        finishReason: message.tool_calls ? "tool_calls" : "stop",
      };
    },
  };
  return p;
}

export function deps(p: Project, provider: Provider, extra: Partial<RunDeps> = {}): RunDeps {
  const tools = new ToolRegistry();
  for (const t of builtinTools) tools.register(t);
  return {
    provider,
    tools,
    permissions: new Permissions(p.config.permissions, p.dir, { home: p.home }),
    session: Session.create(null),
    config: p.config,
    ctx: { cwd: p.dir, config: p.config, sandbox: new LocalSandbox(p.dir) },
    model: p.config.model.default,
    ...extra,
  };
}
