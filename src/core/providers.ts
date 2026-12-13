import { createAnthropic } from "../providers/anthropic.js";
import { readOpenAISseStream } from "../providers/stream.js";
import type { Config } from "./config.js";
import type {
  AssistantMessage,
  ChatRequest,
  Message,
  ModelResponse,
  Provider,
  ToolCall,
} from "./types.js";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

type Fetch = typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

// OpenAI/Anthropic function names allow only [A-Za-z0-9_-]. MCP tools are "server.tool",
// so the dot (and anything else) is mapped to "__" on the wire and mapped back here.
export const toWireName = (name: string) => name.replace(/[^A-Za-z0-9_-]/g, "__");
const toWire = toWireName;

function toWireMessage(m: Message, wire: (n: string) => string): Record<string, unknown> {
  if (m.role === "assistant") {
    return {
      role: "assistant",
      content: m.content,
      ...(m.tool_calls?.length
        ? {
            tool_calls: m.tool_calls.map((c) => ({
              id: c.id,
              type: "function",
              function: { name: wire(c.name), arguments: c.arguments },
            })),
          }
        : {}),
    };
  }
  if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
  return { role: m.role, content: m.content };
}

/** Plain-fetch adapter for any /chat/completions server. No vendor SDK. */
export function createOpenAICompatible(
  cfg: Config["model"],
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: Fetch = fetch,
): Provider {
  const key = cfg.api_key_env ? env[cfg.api_key_env] : undefined;
  const url = `${cfg.base_url.replace(/\/+$/, "")}/chat/completions`;
  // Never let the secret reach a log or an error message.
  const redact = (s: string) => (key ? s.split(key).join("***") : s);

  return {
    name: "openai-compatible",
    async chat(req: ChatRequest): Promise<ModelResponse> {
      const fromWire = new Map<string, string>();
      for (const t of req.tools) {
        const w = toWire(t.name);
        if (fromWire.has(w)) throw new ProviderError(`tool names collide on the wire: ${t.name}`);
        fromWire.set(w, t.name);
      }
      const ov = cfg.overrides[req.model] ?? {};
      const streaming = Boolean(req.onDelta);
      const body = {
        model: req.model,
        messages: req.messages.map((m) => toWireMessage(m, toWire)),
        ...(streaming ? { stream: true, stream_options: { include_usage: true } } : {}),
        ...(req.tools.length
          ? {
              tools: req.tools.map((t) => ({
                type: "function",
                function: {
                  name: toWire(t.name),
                  description: t.description,
                  parameters: t.parameters,
                },
              })),
            }
          : {}),
        ...(ov.temperature !== undefined ? { temperature: ov.temperature } : {}),
        ...(ov.max_tokens !== undefined ? { max_tokens: ov.max_tokens } : {}),
        ...ov.extra_body,
      };
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (key) headers.authorization = `Bearer ${key}`;

      let lastErr: unknown;
      for (let attempt = 0; attempt <= cfg.max_retries; attempt++) {
        if (attempt > 0) await sleep(cfg.retry_delay_ms * 2 ** (attempt - 1));
        const signals = [AbortSignal.timeout(cfg.timeout_seconds * 1000)];
        if (req.signal) signals.push(req.signal);
        let res: Response;
        try {
          res = await fetchFn(url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.any(signals),
          });
        } catch (e) {
          if (req.signal?.aborted) throw e; // user abort: do not retry
          lastErr = new ProviderError(redact(`request failed: ${(e as Error).message}`));
          continue;
        }
        if (!res.ok) {
          const errText = await res.text();
          if (res.status === 429 || res.status >= 500) {
            lastErr = new ProviderError(
              redact(`HTTP ${res.status}: ${errText.slice(0, 300)}`),
              res.status,
            );
            continue;
          }
          throw new ProviderError(
            redact(`HTTP ${res.status}: ${errText.slice(0, 300)}`),
            res.status,
          );
        }
        const ct = res.headers.get("content-type") ?? "";
        if (streaming && ct.toLowerCase().includes("text/event-stream")) {
          return await readOpenAISseStream(res, req, fromWire);
        }
        const text = await res.text();
        return parseResponse(text, req, fromWire);
      }
      throw lastErr instanceof Error ? lastErr : new ProviderError("request failed");
    },
  };
}

function parseResponse(
  text: string,
  req: ChatRequest,
  fromWire: Map<string, string>,
): ModelResponse {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ProviderError(`server returned non-JSON: ${text.slice(0, 200)}`);
  }
  const choice =
    isObj(json) && Array.isArray(json.choices) ? (json.choices[0] as unknown) : undefined;
  const msg = isObj(choice) && isObj(choice.message) ? choice.message : undefined;
  if (!msg) throw new ProviderError(`unexpected response shape: ${text.slice(0, 200)}`);

  const rawCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as unknown[]) : [];
  const calls: ToolCall[] = rawCalls.map((c, i) => {
    const fn = isObj(c) && isObj(c.function) ? c.function : {};
    const wireName = typeof fn.name === "string" ? fn.name : "";
    // Some local servers return arguments as an object, not a string. Serialising it
    // preserves what the model produced; it is not a repair.
    const args =
      typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    const id =
      isObj(c) && typeof c.id === "string" && c.id ? c.id : `call_${req.messages.length}_${i}`;
    return { id, name: fromWire.get(wireName) ?? wireName, arguments: args };
  });
  const message: AssistantMessage = {
    role: "assistant",
    content: typeof msg.content === "string" ? msg.content : null,
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  const u = isObj(json) && isObj(json.usage) ? json.usage : undefined;
  const pt = u && typeof u.prompt_tokens === "number" ? u.prompt_tokens : undefined;
  const ct = u && typeof u.completion_tokens === "number" ? u.completion_tokens : undefined;
  const estimated = pt === undefined || ct === undefined;
  const approx = (s: string) => Math.ceil(s.length / 4);
  return {
    message,
    usage: {
      inputTokens: pt ?? approx(JSON.stringify(req.messages)),
      outputTokens: ct ?? approx(JSON.stringify(message)),
      estimated,
    },
    finishReason:
      isObj(choice) && typeof choice.finish_reason === "string" ? choice.finish_reason : "unknown",
  };
}

export function createProvider(
  cfg: Config["model"],
  env?: NodeJS.ProcessEnv,
  fetchFn?: Fetch,
): Provider {
  if (cfg.provider === "anthropic") return createAnthropic(cfg, env, fetchFn);
  return createOpenAICompatible(cfg, env, fetchFn);
}
