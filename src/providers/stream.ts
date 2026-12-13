import { ProviderError } from "../core/providers.js";
import type { AssistantMessage, ChatRequest, ModelResponse, ToolCall } from "../core/types.js";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

interface PartialCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Consume an OpenAI-compatible Server-Sent Events response stream (`data: {...}`)
 * and forward text deltas to `req.onDelta` as they arrive.
 */
export async function readOpenAISseStream(
  res: Response,
  req: ChatRequest,
  fromWire: Map<string, string>,
): Promise<ModelResponse> {
  if (!res.body) throw new Error("streaming response has no body");
  const dec = new TextDecoder();
  let buf = "";
  let content = "";
  let finishReason = "unknown";
  const calls = new Map<number, PartialCall>();
  let promptTokens: number | undefined;
  let completionTokens: number | undefined;

  const consumeLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    if (!isObj(json)) return;
    if (json.error !== undefined && json.error !== null) {
      const msg =
        isObj(json.error) && typeof json.error.message === "string"
          ? json.error.message
          : typeof json.error === "string"
            ? json.error
            : JSON.stringify(json.error);
      throw new ProviderError(`stream error: ${msg}`);
    }
    if (isObj(json.usage)) {
      if (typeof json.usage.prompt_tokens === "number") promptTokens = json.usage.prompt_tokens;
      if (typeof json.usage.completion_tokens === "number") {
        completionTokens = json.usage.completion_tokens;
      }
    }
    const choice = Array.isArray(json.choices) ? (json.choices[0] as unknown) : undefined;
    if (!isObj(choice)) return;
    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = isObj(choice.delta) ? choice.delta : undefined;
    if (!delta) return;
    const reasoning =
      typeof delta.reasoning === "string"
        ? delta.reasoning
        : typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : "";
    if (reasoning.length > 0) req.onReasoningDelta?.(reasoning);
    if (typeof delta.content === "string" && delta.content.length > 0) {
      content += delta.content;
      req.onDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        if (!isObj(tc)) continue;
        const idx =
          typeof tc.index === "number"
            ? tc.index
            : typeof tc.id === "string" && tc.id
              ? calls.size
              : Math.max(0, calls.size - 1);
        const cur = calls.get(idx) ?? {
          id: typeof tc.id === "string" && tc.id ? tc.id : `call_${req.messages.length}_${idx}`,
          name: "",
          args: "",
        };
        if (typeof tc.id === "string" && tc.id) cur.id = tc.id;
        const fn = isObj(tc.function) ? tc.function : undefined;
        if (fn && typeof fn.name === "string" && fn.name) cur.name += fn.name;
        if (fn && typeof fn.arguments === "string") cur.args += fn.arguments;
        calls.set(idx, cur);
      }
    }
  };

  for await (const value of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      consumeLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  buf += dec.decode();
  for (const tail of buf.split("\n")) {
    if (tail.trim()) consumeLine(tail);
  }

  const builtCalls: ToolCall[] = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, c]) => ({
      id: c.id,
      name: fromWire.get(c.name) ?? c.name,
      arguments: c.args || "{}",
    }));

  const message: AssistantMessage = {
    role: "assistant",
    content: content.length > 0 ? content : null,
    ...(builtCalls.length ? { tool_calls: builtCalls } : {}),
  };
  const estimated = promptTokens === undefined || completionTokens === undefined;
  const approx = (s: string) => Math.ceil(s.length / 4);
  return {
    message,
    usage: {
      inputTokens: promptTokens ?? approx(JSON.stringify(req.messages)),
      outputTokens: completionTokens ?? approx(JSON.stringify(message)),
      estimated,
    },
    finishReason,
  };
}
