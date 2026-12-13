import type { Config } from "./config.js";

/** `arguments` stays the RAW string the model produced; we validate it, never rewrite it. */
export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
}
export type Message =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | AssistantMessage
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** True when the server reported no usage and we guessed (chars / 4). */
  estimated: boolean;
}
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ChatRequest {
  model: string;
  messages: Message[];
  tools: ToolSpec[];
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
}
export interface ModelResponse {
  message: AssistantMessage;
  usage: Usage;
  finishReason: string;
}
export interface Provider {
  readonly name: string;
  chat(req: ChatRequest): Promise<ModelResponse>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}
export interface Sandbox {
  readonly name: string;
  exec(command: string, opts: { timeoutMs: number }): Promise<ExecResult>;
}

export interface ToolContext {
  cwd: string;
  config: Config;
  sandbox: Sandbox;
  signal?: AbortSignal;
  subagentRunner?: (
    task: string,
    opts?: { maxTurns?: number; signal?: AbortSignal },
  ) => Promise<string>;
}
