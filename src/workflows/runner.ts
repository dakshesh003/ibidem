import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export interface WorkflowStep {
  id: string;
  prompt: string;
  profile?: string;
  requires_human_review?: boolean;
}

export interface WorkflowSpec {
  name: string;
  description: string;
  steps: WorkflowStep[];
  filePath: string;
}

function unquote(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** Parse simple workflow YAML files without adding external runtime dependencies. */
export function parseWorkflowYaml(raw: string, filePath = "<memory>"): WorkflowSpec {
  let name = basename(filePath).replace(/\.ya?ml$/i, "");
  let description = "";
  const steps: WorkflowStep[] = [];
  let cur: Partial<WorkflowStep> | null = null;
  let inSteps = false;

  const flush = () => {
    if (cur && cur.id && cur.prompt) {
      steps.push({
        id: cur.id,
        prompt: cur.prompt,
        ...(cur.profile ? { profile: cur.profile } : {}),
        ...(cur.requires_human_review ? { requires_human_review: true } : {}),
      });
    }
    cur = null;
  };

  for (const rawLine of raw.split("\n")) {
    const clean = rawLine.replace(/\r$/, "");
    const trimmed = clean.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!inSteps && trimmed.startsWith("name:")) {
      name = unquote(trimmed.slice(5));
      continue;
    }
    if (!inSteps && trimmed.startsWith("description:")) {
      description = unquote(trimmed.slice(12));
      continue;
    }
    if (trimmed === "steps:") {
      inSteps = true;
      continue;
    }
    if (!inSteps) continue;
    if (trimmed.startsWith("- ")) {
      flush();
      cur = {};
      const rest = trimmed.slice(2).trim();
      if (rest.includes(":")) {
        const idx = rest.indexOf(":");
        const k = rest.slice(0, idx).trim();
        const v = unquote(rest.slice(idx + 1));
        if (k === "id") cur.id = v;
        else if (k === "prompt") cur.prompt = v;
        else if (k === "profile") cur.profile = v;
        else if (k === "requires_human_review") cur.requires_human_review = v === "true";
      }
      continue;
    }
    if (cur && trimmed.includes(":")) {
      const idx = trimmed.indexOf(":");
      const k = trimmed.slice(0, idx).trim();
      const v = unquote(trimmed.slice(idx + 1));
      if (k === "id") cur.id = v;
      else if (k === "prompt") cur.prompt = v;
      else if (k === "profile") cur.profile = v;
      else if (k === "requires_human_review") cur.requires_human_review = v === "true";
    }
  }
  flush();
  return { name, description, steps, filePath };
}

export function listWorkflows(cwd: string, builtinRoot?: string): WorkflowSpec[] {
  const dirs = [join(cwd, "workflows"), ...(builtinRoot ? [join(builtinRoot, "workflows")] : [])];
  const seen = new Set<string>();
  const out: WorkflowSpec[] = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).sort()) {
      if (!/\.ya?ml$/i.test(f)) continue;
      const full = resolve(dir, f);
      const spec = parseWorkflowYaml(readFileSync(full, "utf8"), full);
      if (seen.has(spec.name)) continue;
      seen.add(spec.name);
      out.push(spec);
    }
  }
  return out;
}

export function loadWorkflow(name: string, cwd: string, builtinRoot?: string): WorkflowSpec {
  const found = listWorkflows(cwd, builtinRoot).find((w) => w.name === name);
  if (!found) throw new Error(`Workflow "${name}" not found.`);
  return found;
}

export async function runWorkflowSteps(
  spec: WorkflowSpec,
  opts: {
    executeStep: (step: WorkflowStep) => Promise<string>;
    approveReview?: (step: WorkflowStep) => Promise<boolean>;
  },
): Promise<Array<{ stepId: string; status: "completed" | "halted_for_review"; output?: string }>> {
  const results: Array<{
    stepId: string;
    status: "completed" | "halted_for_review";
    output?: string;
  }> = [];
  for (const step of spec.steps) {
    if (step.requires_human_review) {
      const ok = opts.approveReview ? await opts.approveReview(step) : false;
      if (!ok) {
        results.push({ stepId: step.id, status: "halted_for_review" });
        break;
      }
    }
    const output = await opts.executeStep(step);
    results.push({ stepId: step.id, status: "completed", output });
  }
  return results;
}
