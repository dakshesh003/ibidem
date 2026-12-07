import { submit, type RunDeps, type RunResult } from "../core/loop.js";
import type { Message } from "../core/types.js";

/** --print: final answer on stdout, everything else on stderr. */
export async function runPrint(
  deps: Omit<RunDeps, "approver" | "observer">,
  messages: Message[],
  prompt: string,
): Promise<RunResult> {
  const result = await submit(
    {
      ...deps,
      observer: { notice: (m) => console.error(m), toolCall: (n) => console.error(`[tool] ${n}`) },
    },
    messages,
    prompt,
  );
  if (result.text) console.log(result.text);
  if (result.stopReason !== "done")
    console.error(`stopped: ${result.stopReason}${result.error ? ` (${result.error})` : ""}`);
  return result;
}

/** --json: every session event as one JSON line, then a final {"type":"result"} line. */
export async function runJson(
  deps: Omit<RunDeps, "approver" | "observer">,
  messages: Message[],
  prompt: string,
): Promise<RunResult> {
  deps.session.onAppend((e) => console.log(JSON.stringify(e)));
  const result = await submit(deps, messages, prompt);
  console.log(JSON.stringify({ type: "result", ...result }));
  return result;
}
