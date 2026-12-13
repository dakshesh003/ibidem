import type { Tool } from "../core/tools.js";
import type { ProfileId } from "../profiles/index.js";
import { hermesAgenticTools } from "./hermes_agentic.js";
import { hermesFsTools } from "./hermes_fs.js";
import { hermesRuntimeTools } from "./hermes_runtime.js";
import { mathTools } from "./math.js";
import { patentTools } from "./patent.js";
import { quantTools } from "./quant.js";
import { secTools } from "./sec.js";

export const hermesCoreTools: Tool[] = [
  ...hermesFsTools,
  ...hermesRuntimeTools,
  ...hermesAgenticTools,
];

const ALL_EXTENDED: Record<string, Tool> = Object.fromEntries(
  [...hermesCoreTools, ...mathTools, ...secTools, ...quantTools, ...patentTools].map((t) => [
    t.name,
    t,
  ]),
);

export function getToolsForProfile(profile: ProfileId, builtin: Tool[]): Tool[] {
  const extras: Record<ProfileId, Tool[]> = {
    default: [],
    history: [],
    math: mathTools,
    sec: secTools,
    quant: quantTools,
    patent: patentTools,
  };
  return [...builtin, ...hermesCoreTools, ...(extras[profile] ?? [])];
}

export function getDomainTool(name: string): Tool | undefined {
  return ALL_EXTENDED[name];
}
