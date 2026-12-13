import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DATA_DIR } from "../constants.js";
import { resolveModel, type Config } from "../core/config.js";
import { submit, type Approver, type RunDeps, type RunResult } from "../core/loop.js";
import { Session, type SessionEvent } from "../core/session.js";
import type { Message, Provider } from "../core/types.js";
import { getProfile, type ProfileId } from "../profiles/index.js";
import { createSandbox } from "../sandbox/index.js";
import { LocalSandbox } from "../sandbox/local.js";
import { makeSubagentRunner } from "../tools/subagent.js";
import { createVerificationGate } from "../verify/gate.js";
import {
  ExperienceLibrary,
  validateHarnessTree,
  type ExperienceRecord,
  type HarnessTree,
} from "./library.js";

export interface TrajectoryDigest {
  userTurns: number;
  modelTurns: number;
  verifyGates: number;
  toolErrors: Array<{ tool: string; detail: string }>;
  toolsUsed: Record<string, number>;
  finalText: string;
}

export function summarizeTrajectory(events: readonly SessionEvent[]): TrajectoryDigest {
  let userTurns = 0;
  let modelTurns = 0;
  let verifyGates = 0;
  let finalText = "";
  const toolErrors: Array<{ tool: string; detail: string }> = [];
  const toolsUsed: Record<string, number> = {};

  const str = (v: unknown, fb = ""): string => (typeof v === "string" ? v : fb);

  for (const e of events) {
    if (e.type === "user") userTurns++;
    else if (e.type === "verify_gate") verifyGates++;
    else if (e.type === "model_output") {
      modelTurns++;
      const msg = e.message as { content?: string | null } | undefined;
      if (typeof msg?.content === "string" && msg.content.trim()) finalText = msg.content.trim();
    } else if (e.type === "tool_call" && e.valid === true) {
      const name = str(e.name, "unknown");
      toolsUsed[name] = (toolsUsed[name] ?? 0) + 1;
    } else if (e.type === "tool_result" && e.is_error === true) {
      toolErrors.push({
        tool: str(e.name, "tool"),
        detail: str(e.content).slice(0, 180),
      });
    } else if (e.type === "tool_error") {
      toolErrors.push({
        tool: str(e.name, "tool"),
        detail: str(e.detail).slice(0, 180),
      });
    }
  }

  return { userTurns, modelTurns, verifyGates, toolErrors, toolsUsed, finalText };
}

function extractTag(text: string, tag: string): string {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const i = text.indexOf(open);
  const j = i === -1 ? -1 : text.indexOf(close, i + open.length);
  return i !== -1 && j !== -1 ? text.slice(i + open.length, j).trim() : "";
}

function parseJsonBlock<T>(text: string): T | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

export interface ReflectResult {
  status: "recorded" | "no_entry";
  record?: ExperienceRecord;
  adoptedTree?: HarnessTree;
  entryPath?: string;
  usedLlm: boolean;
}

interface LlmReflectPayload {
  status?: "entry" | "no_entry";
  cue?: string;
  lesson?: string;
  evidence?: string;
  confidence?: "high" | "medium" | "low";
  verdict?: "helped" | "hurt" | "no observed effect" | "confounded";
  guardrail_line?: string;
  skill?: { slug: string; description: string; body: string };
}

function applyProposalToTree(
  base: HarnessTree,
  payload: LlmReflectPayload | null,
  maxGuardrailChars: number,
): { tree: HarnessTree; errors: string[] } {
  if (!payload) return { tree: base, errors: [] };
  const next: HarnessTree = {
    guardrails: base.guardrails,
    skills: { ...base.skills },
  };
  if (payload.guardrail_line?.trim()) {
    const line = payload.guardrail_line.trim();
    if (!next.guardrails.includes(line)) {
      next.guardrails = [next.guardrails.trim(), `- ${line.replace(/^-\s*/, "")}`]
        .filter(Boolean)
        .join("\n");
    }
  }
  if (payload.skill?.slug && payload.skill.body) {
    const slug = payload.skill.slug.trim().toLowerCase();
    const desc = (payload.skill.description || "Reusable domain workflow").trim();
    const body = payload.skill.body.trim().startsWith("---")
      ? payload.skill.body.trim()
      : `---\nname: ${slug}\ndescription: ${desc}\n---\n\n${payload.skill.body.trim()}`;
    next.skills[slug] = body;
    if (!next.guardrails.includes(slug)) {
      const trig = `- When ${payload.cue || desc}, load skill \`${slug}\`.`;
      next.guardrails = [next.guardrails.trim(), trig].filter(Boolean).join("\n");
    }
  }
  const errors = validateHarnessTree(next, maxGuardrailChars);
  return { tree: errors.length === 0 ? next : base, errors };
}

/**
 * Harness^2 Level-2 Experience Reflector:
 * inspects a session trajectory (errors, verification nudges, edits) and distills
 * at most one transferable cue/lesson (+ optional skill/guardrail) into `.ibidem/harness/<profile>/`.
 */
export async function reflectOnSession(params: {
  events: readonly SessionEvent[];
  cwd: string;
  config: Config;
  profileId: ProfileId;
  provider?: Provider;
  focus?: string;
  apply?: boolean;
  skipLlm?: boolean;
}): Promise<ReflectResult> {
  const library = new ExperienceLibrary(params.cwd, params.profileId);
  const baseTree = library.readTree();
  const digest = summarizeTrajectory(params.events);
  const entryId = `exp-${new Date()
    .toISOString()
    .replace(/[-:T.Z]/g, "")
    .slice(0, 14)}`;

  let payload: LlmReflectPayload | null = null;
  let usedLlm = false;

  if (!params.skipLlm && params.provider) {
    const profile = getProfile(params.profileId);
    const model = resolveModel(params.config, "evolve");
    const sysPrompt = [
      "You are the Harness^2 Experience Reflector. Inspect the session trajectory digest and write at most ONE durable, evidence-supported harness lesson.",
      "RULES:",
      "- Never memorize task-specific constants; generalize to the recurring situation shape (cue) and concrete harness action (lesson).",
      "- Prefer an on-demand skill over always-on guardrail prose; keep guardrails concise.",
      '- If the trajectory shows NO concrete contrast or failure worth encoding, return {"status":"no_entry"}.',
      'Return ONLY valid JSON: {"status":"entry"|"no_entry","cue":"...","lesson":"...","evidence":"...","confidence":"high|medium|low","verdict":"helped|hurt|no observed effect|confounded","guardrail_line":"optional short rule","skill":{"slug":"optional_slug","description":"...","body":"..."}}',
    ].join("\n");

    const userPrompt = [
      `Profile: ${profile.id} (${profile.title})`,
      params.focus ? `Focus: ${params.focus}` : "",
      `Existing guardrails (${baseTree.guardrails.length} chars):\n${baseTree.guardrails || "(none)"}`,
      `Existing skills: ${Object.keys(baseTree.skills).join(", ") || "(none)"}`,
      `Trajectory digest:\n${JSON.stringify(digest, null, 2)}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const res = await params.provider.chat({
        model,
        tools: [],
        messages: [
          { role: "system", content: sysPrompt },
          { role: "user", content: userPrompt },
        ],
      });
      payload = parseJsonBlock<LlmReflectPayload>(res.message.content ?? "");
      if (payload) usedLlm = true;
    } catch {
      /* fall back to deterministic telemetry reflector */
    }
  }

  if (payload?.status === "no_entry") {
    return { status: "no_entry", usedLlm };
  }

  if (!payload) {
    // Deterministic telemetry fallback: only record when verification gates or tool errors occurred.
    if (digest.verifyGates === 0 && digest.toolErrors.length === 0) {
      return { status: "no_entry", usedLlm: false };
    }
    const firstErr = digest.toolErrors[0];
    const cue =
      digest.verifyGates > 0
        ? `when editing verifiable files under ${params.profileId}`
        : `when invoking ${firstErr?.tool ?? "tools"} under ${params.profileId}`;
    const lesson =
      digest.verifyGates > 0
        ? `In guardrails.md, remind the agent to run ${getProfile(params.profileId).verifierShellHint} immediately after file edits before summarizing.`
        : `Add tool-usage check for ${firstErr?.tool ?? "tool"} error signature: ${firstErr?.detail.slice(0, 80) ?? "invalid input"}.`;
    const evidence = `Observed ${digest.verifyGates} verify_gate nudge(s) and ${digest.toolErrors.length} tool failure(s) across ${digest.modelTurns} model turns.`;
    payload = {
      status: "entry",
      cue,
      lesson,
      evidence,
      confidence: digest.toolErrors.length > 0 || digest.verifyGates > 0 ? "medium" : "low",
      verdict: "helped",
      guardrail_line:
        digest.verifyGates > 0
          ? `Run ${getProfile(params.profileId).verifierShellHint} before finalizing any response after edits.`
          : undefined,
    };
  }

  const record: ExperienceRecord = {
    entryId,
    cue: (payload.cue ?? `when running ${params.profileId} tasks`).trim(),
    lesson: (payload.lesson ?? "Verify tool outputs before final answer.").trim(),
    evidence: (payload.evidence ?? "Derived from session trajectory digest.").trim(),
    confidence: payload.confidence ?? "medium",
    verdict: payload.verdict ?? "confounded",
  };

  const applied = applyProposalToTree(baseTree, payload, params.config.evolve.max_guardrail_chars);
  const treeToSave = applied.errors.length === 0 ? applied.tree : baseTree;
  const entryPath =
    params.apply !== false
      ? library.addExperience(record, treeToSave, params.config.evolve.max_guardrail_chars)
      : undefined;

  return {
    status: "recorded",
    record,
    adoptedTree: treeToSave,
    ...(entryPath ? { entryPath } : {}),
    usedLlm,
  };
}

export interface EvolveCandidate {
  label: "base" | "inv" | "dom";
  anonId: string;
  tree: HarnessTree;
  result: RunResult;
  digest: TrajectoryDigest;
  score: number;
}

export interface EvolveResult {
  task: string;
  adoptedLabel: "base" | "inv" | "dom";
  adoptedTree: HarnessTree;
  candidates: EvolveCandidate[];
  reason: string;
  reflection: ReflectResult;
}

function deterministicCandidateScore(r: RunResult, d: TrajectoryDigest): number {
  let s = 0;
  if (r.stopReason === "done") s += 100;
  if (r.text.trim().length > 0) s += 20;
  s -= r.toolFailures * 25;
  s -= d.verifyGates * 10;
  s -= Math.min(15, r.turns);
  return s;
}

function assignAnonIds(
  labels: readonly ("base" | "inv" | "dom")[],
  task: string,
): Record<string, string> {
  const hash = createHash("sha1").update(task).digest();
  const copy = [...labels];
  // Deterministic seeded Fisher-Yates shuffle matching Harness^2 selection anonymisation.
  for (let i = copy.length - 1; i > 0; i--) {
    const j = (hash[i % hash.length] ?? 0) % (i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  const letters = ["A", "B", "C"];
  const map: Record<string, string> = {};
  copy.forEach((lbl, idx) => {
    map[letters[idx]!] = lbl;
  });
  return map;
}

async function proposeDimensionTree(params: {
  dim: "INV" | "DOM";
  task: string;
  baseTree: HarnessTree;
  baseDigest: TrajectoryDigest;
  profileId: ProfileId;
  config: Config;
  provider: Provider;
}): Promise<HarnessTree> {
  const profile = getProfile(params.profileId);
  const dimRule =
    params.dim === "INV"
      ? "DIMENSION: INVARIANT — improve execution mechanics, verification discipline, and tool usage order (subject-independent)."
      : `DIMENSION: DOMAIN (${profile.title}) — encode field-specific verification checks, edge cases, or reusable skill procedures.`;
  const sys = [
    "You are a Harness^2 candidate editor. Given a task and its base rollout digest, propose a concise harness improvement (either a short guardrail line or a focused on-demand skill).",
    dimRule,
    "ALWAYS-ON PROSE IS EXPENSIVE: prefer a skill over adding always-on lines; keep guardrails concise.",
    'Return ONLY JSON: {"guardrail_line":"optional short line","skill":{"slug":"optional_slug","description":"...","body":"..."}} or {"keep_base":true}.',
  ].join("\n\n");

  const usr = [
    `Task: ${params.task}`,
    `Base guardrails:\n${params.baseTree.guardrails || "(none)"}`,
    `Base rollout digest:\n${JSON.stringify(params.baseDigest, null, 2)}`,
  ].join("\n\n");

  try {
    const res = await params.provider.chat({
      model: resolveModel(params.config, "evolve"),
      tools: [],
      messages: [
        { role: "system", content: sys },
        { role: "user", content: usr },
      ],
    });
    const parsed = parseJsonBlock<LlmReflectPayload & { keep_base?: boolean }>(
      res.message.content ?? "",
    );
    if (!parsed || parsed.keep_base) return params.baseTree;
    const { tree, errors } = applyProposalToTree(
      params.baseTree,
      parsed,
      params.config.evolve.max_guardrail_chars,
    );
    return errors.length === 0 ? tree : params.baseTree;
  } catch {
    return params.baseTree;
  }
}

const PROBE_SKIP = new Set([".git", "node_modules", "dist", DATA_DIR, ".venv", "__pycache__"]);

function createProbeDir(cwd: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ibidem-probe-"));
  if (existsSync(cwd)) {
    cpSync(cwd, dir, {
      recursive: true,
      filter: (src) => {
        const rel = relative(cwd, src);
        if (!rel) return true;
        return !rel.split(/[/\\]/).some((seg) => PROBE_SKIP.has(seg));
      },
    });
  }
  return dir;
}

async function runProbeRollout(params: {
  task: string;
  basePrompt: string;
  tree: HarnessTree;
  deps: Omit<RunDeps, "approver" | "observer" | "signal" | "session">;
  profileId: ProfileId;
  approver?: Approver;
}): Promise<{ result: RunResult; digest: TrajectoryDigest; events: SessionEvent[] }> {
  const probeDir = createProbeDir(params.deps.ctx.cwd);
  try {
    const probeSession = Session.create(null, { probe: true, profile: params.profileId });
    const overlayParts: string[] = [];
    if (params.tree.guardrails.trim()) {
      overlayParts.push(`## Learned Harness Guardrails\n${params.tree.guardrails.trim()}`);
    }
    const skillEntries = Object.entries(params.tree.skills);
    if (skillEntries.length) {
      overlayParts.push(
        `## Probe Skills\n${skillEntries.map(([slug, body]) => `### ${slug}\n${body}`).join("\n\n")}`,
      );
    }
    const fullSystem = [params.basePrompt, ...overlayParts].filter(Boolean).join("\n\n");
    probeSession.append("system", { content: fullSystem });
    const messages: Message[] = [{ role: "system", content: fullSystem }];
    const stopGate = params.deps.config.verify.enabled
      ? createVerificationGate({
          profileId: params.profileId,
          session: probeSession,
          maxAttempts: params.deps.config.verify.max_attempts,
        })
      : undefined;

    const probeSandbox =
      params.deps.ctx.sandbox instanceof LocalSandbox || params.deps.ctx.sandbox.name === "docker"
        ? createSandbox(params.deps.config.sandbox, probeDir)
        : params.deps.ctx.sandbox;
    const probePermissions = params.deps.permissions.withCwd(probeDir);
    const probeCtx = {
      ...params.deps.ctx,
      cwd: probeDir,
      sandbox: probeSandbox,
      ...(params.deps.ctx.subagentRunner
        ? {
            subagentRunner: makeSubagentRunner({
              provider: params.deps.provider,
              tools: params.deps.tools,
              permissions: probePermissions,
              config: params.deps.config,
              cwd: probeDir,
              sandbox: probeSandbox,
              model: params.deps.model,
              ...(params.approver ? { approver: params.approver } : {}),
            }),
          }
        : {}),
    };

    const result = await submit(
      {
        ...params.deps,
        permissions: probePermissions,
        ctx: probeCtx,
        session: probeSession,
        ...(params.approver ? { approver: params.approver } : {}),
        ...(stopGate ? { stopGate } : {}),
      },
      messages,
      params.task,
    );
    return {
      result,
      digest: summarizeTrajectory(probeSession.events),
      events: probeSession.events,
    };
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

/**
 * Harness^2 Level-1 Task Recursion: Propose (INV + DOM) -> Probe -> Blind Contrastive Select -> Reflect.
 */
export async function evolveTask(params: {
  task: string;
  basePrompt: string;
  deps: Omit<RunDeps, "approver" | "observer" | "signal" | "session">;
  cwd: string;
  profileId: ProfileId;
  approver?: Approver;
  apply?: boolean;
}): Promise<EvolveResult> {
  const library = new ExperienceLibrary(params.cwd, params.profileId);
  const baseTree = library.readTree();

  const baseProbe = await runProbeRollout({
    task: params.task,
    basePrompt: params.basePrompt,
    tree: baseTree,
    deps: params.deps,
    profileId: params.profileId,
    ...(params.approver ? { approver: params.approver } : {}),
  });

  const [invTree, domTree] = await Promise.all([
    proposeDimensionTree({
      dim: "INV",
      task: params.task,
      baseTree,
      baseDigest: baseProbe.digest,
      profileId: params.profileId,
      config: params.deps.config,
      provider: params.deps.provider,
    }),
    proposeDimensionTree({
      dim: "DOM",
      task: params.task,
      baseTree,
      baseDigest: baseProbe.digest,
      profileId: params.profileId,
      config: params.deps.config,
      provider: params.deps.provider,
    }),
  ]);

  const rawCandidates: Array<{
    label: "base" | "inv" | "dom";
    tree: HarnessTree;
    probe: { result: RunResult; digest: TrajectoryDigest; events: SessionEvent[] };
  }> = [{ label: "base", tree: baseTree, probe: baseProbe }];

  const invChanged = JSON.stringify(invTree) !== JSON.stringify(baseTree);
  const domChanged = JSON.stringify(domTree) !== JSON.stringify(baseTree);

  const probeJobs: Array<
    Promise<{
      label: "inv" | "dom";
      tree: HarnessTree;
      probe: Awaited<ReturnType<typeof runProbeRollout>>;
    }>
  > = [];
  if (invChanged) {
    probeJobs.push(
      runProbeRollout({
        task: params.task,
        basePrompt: params.basePrompt,
        tree: invTree,
        deps: params.deps,
        profileId: params.profileId,
        ...(params.approver ? { approver: params.approver } : {}),
      }).then((probe) => ({ label: "inv" as const, tree: invTree, probe })),
    );
  }
  if (domChanged) {
    probeJobs.push(
      runProbeRollout({
        task: params.task,
        basePrompt: params.basePrompt,
        tree: domTree,
        deps: params.deps,
        profileId: params.profileId,
        ...(params.approver ? { approver: params.approver } : {}),
      }).then((probe) => ({ label: "dom" as const, tree: domTree, probe })),
    );
  }
  for (const done of await Promise.all(probeJobs)) {
    rawCandidates.push(done);
  }

  const anonMap = assignAnonIds(
    rawCandidates.map((c) => c.label),
    params.task,
  );
  const reverseAnon: Record<string, string> = Object.fromEntries(
    Object.entries(anonMap).map(([a, l]) => [l, a]),
  );

  const candidates: EvolveCandidate[] = rawCandidates.map((c) => ({
    label: c.label,
    anonId: reverseAnon[c.label] ?? "A",
    tree: c.tree,
    result: c.probe.result,
    digest: c.probe.digest,
    score: deterministicCandidateScore(c.probe.result, c.probe.digest),
  }));

  // Blind contrastive selection: prefer highest deterministic score, ties broken by base (KEEP_BASE).
  let best = candidates[0]!;
  for (const c of candidates.slice(1)) {
    if (c.score > best.score) best = c;
  }

  let reason = `Selected ${best.label} (${best.anonId}) with score ${best.score} (failures=${best.result.toolFailures}, verifyGates=${best.digest.verifyGates}).`;

  if (candidates.length > 1) {
    try {
      const selPrompt = [
        "You are the Harness^2 Blind Candidate Selector. Candidate IDs are anonymized and shuffled; picking the unmodified candidate is completely valid.",
        "Judge strictly by Coverage, Correctness, Verification Pass Rate, and Fidelity. Never reward unnecessary complexity.",
        `Task:\n${params.task}`,
        ...candidates.map(
          (c) =>
            `Candidate ${c.anonId}:\n- stopReason=${c.result.stopReason}, turns=${c.result.turns}, toolFailures=${c.result.toolFailures}, verifyGates=${c.digest.verifyGates}\n- output:\n${c.result.text.slice(0, 1200)}`,
        ),
        "Return <why>1-2 lines</why> and ```choice\n<A|B|C>\n```.",
      ].join("\n\n");
      const selRes = await params.deps.provider.chat({
        model: resolveModel(params.deps.config, "evolve"),
        tools: [],
        messages: [{ role: "user", content: selPrompt }],
      });
      const txt = selRes.message.content ?? "";
      const pickedMatch = /```choice\s*\n?\s*([A-C])\s*\n?\s*```/i.exec(txt);
      const pickedAnon = pickedMatch?.[1]?.toUpperCase();
      const pickedLabel = pickedAnon ? anonMap[pickedAnon] : undefined;
      const found = pickedLabel ? candidates.find((c) => c.label === pickedLabel) : undefined;
      if (found && found.result.toolFailures <= best.result.toolFailures) {
        best = found;
        const why = extractTag(txt, "why");
        if (why) reason = why;
      }
    } catch {
      /* keep deterministic selection */
    }
  }

  const winningEvents =
    rawCandidates.find((c) => c.label === best.label)?.probe.events ?? baseProbe.events;
  const reflection = await reflectOnSession({
    events: winningEvents,
    cwd: params.cwd,
    config: params.deps.config,
    profileId: params.profileId,
    provider: params.deps.provider,
    focus: params.task,
    ...(params.apply !== undefined ? { apply: params.apply } : {}),
  });

  if (params.apply !== false && best.label !== "base") {
    library.writeTree(best.tree, params.deps.config.evolve.max_guardrail_chars);
    library.rebuildIndex();
  }

  return {
    task: params.task,
    adoptedLabel: best.label,
    adoptedTree: best.tree,
    candidates,
    reason,
    reflection,
  };
}
