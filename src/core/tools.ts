import Ajv from "ajv";
import type { ToolContext, ToolSpec } from "./types.js";

export interface PathAccess {
  path: string;
  access: "read" | "write";
}

export interface Tool {
  readonly name: string;
  readonly description: string;
  /** JSON Schema for the arguments. Use additionalProperties:false. */
  readonly parameters: Record<string, unknown>;
  /** Key into [permissions] (read, write, bash, network, ledger_status_change). */
  readonly permission: string;
  /** Paths the call will touch, for the allow-list check. */
  readonly paths?: (args: unknown, ctx: ToolContext) => PathAccess[];
  readonly run: (args: unknown, ctx: ToolContext) => Promise<string>;
}

type ToolHandlers<A> = {
  paths?: (args: A, ctx: ToolContext) => PathAccess[];
  run(args: A, ctx: ToolContext): Promise<string>;
};

/**
 * Typed helper for tool authors. `run` is only ever called after the registry
 * has validated the raw arguments against `parameters` and passed them back
 * unchanged, so the cast inside is sound.
 */
export function defineTool<A extends object>(
  t: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    permission: string;
  } & ToolHandlers<A>,
): Tool {
  const pathsFn = (a: unknown, c: ToolContext): PathAccess[] => {
    const fn = (t as { paths?: (args: A, ctx: ToolContext) => PathAccess[] }).paths;
    if (!fn) return [];
    return fn(a as A, c);
  };
  const runFn = (a: unknown, c: ToolContext): Promise<string> => {
    const fn = (t as { run: (args: A, ctx: ToolContext) => Promise<string> }).run;
    if (!fn) return Promise.reject(new Error("tool has no run handler"));
    return fn(a as A, c);
  };
  const { name, description, parameters, permission } = t;
  return { name, description, parameters, permission, paths: pathsFn, run: runFn };
}

// ajv 8 reports `instancePath`, ajv 6 `dataPath`; accept both.
interface AjvError {
  instancePath?: string;
  dataPath?: string;
  message?: string;
}
type Validator = ((data: unknown) => boolean) & { errors?: AjvError[] | null };
type AjvCtor = new (opts: object) => { compile(schema: object): Validator };

// No coercion, no defaults, no stripping: "Never silently repair arguments."
const ajv = new (Ajv as unknown as AjvCtor)({
  allErrors: true,
  coerceTypes: false,
  useDefaults: false,
  removeAdditional: false,
  strict: false,
});

export type Validated =
  | { ok: true; args: unknown }
  | { ok: false; kind: "invalid_json" | "schema" | "unknown_tool"; error: string };

export class ToolRegistry {
  private tools = new Map<string, { tool: Tool; validate: Validator }>();

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) throw new Error(`tool already registered: ${tool.name}`);
    this.tools.set(tool.name, { tool, validate: ajv.compile(tool.parameters) });
  }
  get(name: string): Tool | undefined {
    return this.tools.get(name)?.tool;
  }
  list(): Tool[] {
    return [...this.tools.values()].map((t) => t.tool);
  }
  specs(): ToolSpec[] {
    return this.list().map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    }));
  }

  /** Parse and validate the raw argument string exactly as the model wrote it. */
  validate(name: string, raw: string): Validated {
    const entry = this.tools.get(name);
    if (!entry) {
      const known = [...this.tools.keys()].join(", ");
      return {
        ok: false,
        kind: "unknown_tool",
        error: `Unknown tool "${name}". Available tools: ${known}.`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return {
        ok: false,
        kind: "invalid_json",
        error: `Arguments for "${name}" are not valid JSON (${(e as Error).message}).`,
      };
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, kind: "schema", error: `Arguments for "${name}" must be a JSON object.` };
    }
    if (entry.validate(parsed)) return { ok: true, args: parsed };
    const problems = (entry.validate.errors ?? [])
      .map((e) => `${e.instancePath ?? e.dataPath ?? ""} ${e.message ?? "invalid"}`.trim())
      .join("; ");
    const schema = JSON.stringify(entry.tool.parameters);
    return {
      ok: false,
      kind: "schema",
      error: `Invalid arguments for "${name}": ${problems}. Expected schema: ${schema}`,
    };
  }
}
