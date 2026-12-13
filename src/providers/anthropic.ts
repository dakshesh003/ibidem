import { ProviderError, toWireName } from "../core/providers.js";
import type {
  AssistantMessage,
  ChatRequest,
  Message,
  ModelResponse,
  Provider,
  ToolCall,
} from "../core/types.js";
import type { Config } from "../core/config.js";

type Fetch = typeof fetch;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

interface AnthropicBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string;
}

function parseJsonInput(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw) as unknown;
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

function toAnthropicMessages(
  messages: Message[],
  wire: (name: string) => string,
): { system?: string; messages: Array<{ role: "user" | "assistant"; content: unknown }> } {
  const sysParts: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: unknown }> = [];

  for (const m of messages) {
    if (m.role === "system") {
      if (m.content) sysParts.push(m.content);
      continue;
    }
    if (m.role === "user") {
      const prev = out.at(-1);
      if (prev && prev.role === "user" && Array.isArray(prev.content)) {
        (prev.content as AnthropicBlock[]).push({ type: "text", text: m.content });
      } else {
        out.push({ role: "user", content: m.content });
      }
      continue;
    }
    if (m.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      if (m.content) blocks.push({ type: "text", text: m.content });
      for (const tc of m.tool_calls ?? []) {
        blocks.push({
          type: "tool_use",
          id: tc.id,
          name: wire(tc.name),
          input: parseJsonInput(tc.arguments),
        });
      }
      out.push({ role: "assistant", content: blocks.length ? blocks : "" });
      continue;
    }
    if (m.role === "tool") {
      const block: AnthropicBlock = {
        type: "tool_result",
        tool_use_id: m.tool_call_id,
        content: m.content,
      };
      const prev = out.at(-1);
      if (prev && prev.role === "user") {
        if (Array.isArray(prev.content)) {
          (prev.content as AnthropicBlock[]).push(block);
        } else {
          prev.content = [{ type: "text", text: String(prev.content) }, block];
        }
      } else {
        out.push({ role: "user", content: [block] });
      }
    }
  }
  const sys = sysParts.join("\n\n").trim();
  return sys ? { system: sys, messages: out } : { messages: out };
}

function parseAnthropicResponse(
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
  if (!isObj(json) || !Array.isArray(json.content)) {
    throw new ProviderError(`unexpected Anthropic response shape: ${text.slice(0, 200)}`);
  }
  const texts: string[] = [];
  const calls: ToolCall[] = [];
  for (const b of json.content as unknown[]) {
    if (!isObj(b)) continue;
    if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
    if (b.type === "tool_use") {
      const wireName = typeof b.name === "string" ? b.name : "";
      const id =
        typeof b.id === "string" && b.id ? b.id : `call_${req.messages.length}_${calls.length}`;
      calls.push({
        id,
        name: fromWire.get(wireName) ?? wireName,
        arguments: JSON.stringify(b.input ?? {}),
      });
    }
  }
  const joined = texts.join("");
  const message: AssistantMessage = {
    role: "assistant",
    content: joined.length > 0 ? joined : null,
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  const u = isObj(json.usage) ? json.usage : undefined;
  const it = u && typeof u.input_tokens === "number" ? u.input_tokens : undefined;
  const ot = u && typeof u.output_tokens === "number" ? u.output_tokens : undefined;
  const estimated = it === undefined || ot === undefined;
  const approx = (s: string) => Math.ceil(s.length / 4);
  return {
    message,
    usage: {
      inputTokens: it ?? approx(JSON.stringify(req.messages)),
      outputTokens: ot ?? approx(JSON.stringify(message)),
      estimated,
    },
    finishReason: typeof json.stop_reason === "string" ? json.stop_reason : "unknown",
  };
}

async function readAnthropicStream(
  res: Response,
  req: ChatRequest,
  fromWire: Map<string, string>,
): Promise<ModelResponse> {
  if (!res.body) throw new Error("streaming response has no body");
  const dec = new TextDecoder();
  let buf = "";
  let content = "";
  let finishReason = "unknown";
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  const calls = new Map<number, { id: string; name: string; args: string }>();

  const consume = (raw: string) => {
    const line = raw.trim();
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
    if (json.type === "error" && isObj(json.error)) {
      const errMsg =
        typeof json.error.message === "string" ? json.error.message : JSON.stringify(json.error);
      throw new ProviderError(`stream error: ${errMsg}`);
    }
    if (json.type === "message_start" && isObj(json.message) && isObj(json.message.usage)) {
      const u = json.message.usage;
      if (typeof u.input_tokens === "number") inputTokens = u.input_tokens;
      if (typeof u.output_tokens === "number") outputTokens = u.output_tokens;
    }
    if (json.type === "content_block_start" && isObj(json.content_block)) {
      const idx = typeof json.index === "number" ? json.index : calls.size;
      const cb = json.content_block;
      if (cb.type === "tool_use") {
        calls.set(idx, {
          id: typeof cb.id === "string" && cb.id ? cb.id : `call_${req.messages.length}_${idx}`,
          name: typeof cb.name === "string" ? cb.name : "",
          args: "",
        });
      }
    }
    if (json.type === "content_block_delta" && isObj(json.delta)) {
      const idx = typeof json.index === "number" ? json.index : 0;
      const d = json.delta;
      if (d.type === "text_delta" && typeof d.text === "string" && d.text.length > 0) {
        content += d.text;
        req.onDelta?.(d.text);
      } else if (d.type === "input_json_delta" && typeof d.partial_json === "string") {
        const cur = calls.get(idx);
        if (cur) cur.args += d.partial_json;
      }
    }
    if (json.type === "message_delta") {
      if (isObj(json.delta) && typeof json.delta.stop_reason === "string") {
        finishReason = json.delta.stop_reason;
      }
      if (isObj(json.usage) && typeof json.usage.output_tokens === "number") {
        outputTokens = json.usage.output_tokens;
      }
    }
  };

  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      consume(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  buf += dec.decode();
  for (const tail of buf.split("\n")) {
    if (tail.trim()) consume(tail);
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
  const estimated = inputTokens === undefined || outputTokens === undefined;
  const approx = (s: string) => Math.ceil(s.length / 4);
  return {
    message,
    usage: {
      inputTokens: inputTokens ?? approx(JSON.stringify(req.messages)),
      outputTokens: outputTokens ?? approx(JSON.stringify(message)),
      estimated,
    },
    finishReason,
  };
}

/** Plain-fetch adapter for Anthropic /v1/messages. No vendor SDK. */
export function createAnthropic(
  cfg: Config["model"],
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: Fetch = fetch,
): Provider {
  const key = cfg.api_key_env ? env[cfg.api_key_env] : undefined;
  const base = cfg.base_url.replace(/\/+$/, "");
  const url = base.endsWith("/messages") ? base : `${base}/messages`;
  const redact = (s: string) => (key ? s.split(key).join("***") : s);

  return {
    name: "anthropic",
    async chat(req: ChatRequest): Promise<ModelResponse> {
      const fromWire = new Map<string, string>();
      for (const t of req.tools) {
        const w = toWireName(t.name);
        if (fromWire.has(w)) throw new ProviderError(`tool names collide on the wire: ${t.name}`);
        fromWire.set(w, t.name);
      }
      const ov = cfg.overrides[req.model] ?? {};
      const streaming = Boolean(req.onDelta);
      const mapped = toAnthropicMessages(req.messages, toWireName);
      const body = {
        model: req.model,
        max_tokens: ov.max_tokens ?? 4096,
        ...(mapped.system ? { system: mapped.system } : {}),
        messages: mapped.messages,
        ...(streaming ? { stream: true } : {}),
        ...(req.tools.length
          ? {
              tools: req.tools.map((t) => ({
                name: toWireName(t.name),
                description: t.description,
                input_schema: t.parameters,
              })),
            }
          : {}),
        ...(ov.temperature !== undefined ? { temperature: ov.temperature } : {}),
        ...ov.extra_body,
      };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      };
      if (key) headers["x-api-key"] = key;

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
          if (req.signal?.aborted) throw e;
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
          return await readAnthropicStream(res, req, fromWire);
        }
        return parseAnthropicResponse(await res.text(), req, fromWire);
      }
      throw lastErr instanceof Error ? lastErr : new ProviderError("request failed");
    },
  };
}
