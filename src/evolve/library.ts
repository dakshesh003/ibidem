import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../constants.js";
import type { ProfileId } from "../profiles/index.js";

export interface HarnessTree {
  guardrails: string;
  /** Keyed by skill directory slug, value is full SKILL.md markdown. */
  skills: Record<string, string>;
}

export interface ExperienceRecord {
  entryId: string;
  cue: string;
  lesson: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
  verdict: "helped" | "hurt" | "no observed effect" | "confounded";
  editsSummary?: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/;
const LEAK_RE = /\{\{|\{%|the grader expects/i;

export function parseSkillFrontmatter(md: string): { name?: string; description?: string } {
  if (!md.startsWith("---")) return {};
  const end = md.indexOf("\n---", 3);
  if (end === -1) return {};
  const block = md.slice(3, end);
  const out: { name?: string; description?: string } = {};
  for (const line of block.split("\n")) {
    const m = /^([a-z_]+)\s*:\s*(.+)$/.exec(line.trim());
    if (!m) continue;
    const val = m[2]!.trim().replace(/^["']|["']$/g, "");
    if (m[1] === "name") out.name = val;
    if (m[1] === "description") out.description = val;
  }
  return out;
}

/**
 * Validate Harness^2 surface invariants before adopting any self-improvement proposal:
 * 1) Always-on guardrails stay within maxGuardrailChars.
 * 2) No raw Jinja template tags or grader-leakage phrases.
 * 3) Every skill has valid frontmatter AND is triggered verbatim in guardrails.md.
 */
export function validateHarnessTree(tree: HarnessTree, maxGuardrailChars = 2400): string[] {
  const errors: string[] = [];
  if (tree.guardrails.length > maxGuardrailChars) {
    errors.push(
      `guardrails.md exceeds budget (${tree.guardrails.length} > ${maxGuardrailChars} chars); move situation-specific procedures into skills/<name>/SKILL.md.`,
    );
  }
  if (LEAK_RE.test(tree.guardrails)) {
    errors.push("guardrails.md contains forbidden template braces or grader-leakage text.");
  }
  for (const [slug, body] of Object.entries(tree.skills)) {
    if (!SLUG_RE.test(slug)) {
      errors.push(`Skill slug "${slug}" must match /^[a-z0-9][a-z0-9_-]{0,48}$/.`);
      continue;
    }
    const fm = parseSkillFrontmatter(body);
    if (!fm.name || fm.name !== slug) {
      errors.push(`skills/${slug}/SKILL.md frontmatter must declare "name: ${slug}".`);
    }
    if (!fm.description || fm.description.length < 6) {
      errors.push(`skills/${slug}/SKILL.md frontmatter must declare a non-empty "description:".`);
    }
    if (!tree.guardrails.includes(slug)) {
      errors.push(
        `Skill "${slug}" is untriggered: guardrails.md must mention "${slug}" verbatim with its trigger condition.`,
      );
    }
  }
  return errors;
}

export class ExperienceLibrary {
  readonly root: string;

  constructor(
    readonly cwd: string,
    readonly profileId: ProfileId,
  ) {
    this.root = join(cwd, DATA_DIR, "harness", profileId);
  }

  get indexPath(): string {
    return join(this.root, "INDEX.md");
  }

  get guardrailsPath(): string {
    return join(this.root, "guardrails.md");
  }

  get skillsDir(): string {
    return join(this.root, "skills");
  }

  get entriesDir(): string {
    return join(this.root, "entries");
  }

  readTree(): HarnessTree {
    const guardrails = existsSync(this.guardrailsPath)
      ? readFileSync(this.guardrailsPath, "utf8")
      : "";
    const skills: Record<string, string> = {};
    if (existsSync(this.skillsDir)) {
      for (const ent of readdirSync(this.skillsDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const p = join(this.skillsDir, ent.name, "SKILL.md");
        if (existsSync(p)) skills[ent.name] = readFileSync(p, "utf8");
      }
    }
    return { guardrails, skills };
  }

  writeTree(tree: HarnessTree, maxGuardrailChars = 2400): void {
    const errs = validateHarnessTree(tree, maxGuardrailChars);
    if (errs.length > 0) throw new Error(`Invalid harness tree:\n- ${errs.join("\n- ")}`);
    mkdirSync(this.root, { recursive: true });
    writeFileSync(
      this.guardrailsPath,
      tree.guardrails.trimEnd() + (tree.guardrails ? "\n" : ""),
      "utf8",
    );
    if (existsSync(this.skillsDir)) {
      for (const ent of readdirSync(this.skillsDir, { withFileTypes: true })) {
        if (ent.isDirectory() && !Object.hasOwn(tree.skills, ent.name)) {
          rmSync(join(this.skillsDir, ent.name), { recursive: true, force: true });
        }
      }
    }
    for (const [slug, body] of Object.entries(tree.skills)) {
      const dir = join(this.skillsDir, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), body.trimEnd() + "\n", "utf8");
    }
  }

  addExperience(
    record: ExperienceRecord,
    adoptedTree?: HarnessTree,
    maxGuardrailChars = 2400,
  ): string {
    if (adoptedTree) this.writeTree(adoptedTree, maxGuardrailChars);
    const entryDir = join(this.entriesDir, record.entryId);
    mkdirSync(entryDir, { recursive: true });
    const md = [
      `# Experience Entry: ${record.entryId}`,
      "",
      `- **verdict**: ${record.verdict}`,
      `- **confidence**: ${record.confidence}`,
      `- **cue**: ${record.cue}`,
      `- **lesson**: ${record.lesson}`,
      `- **evidence**: ${record.evidence}`,
      ...(record.editsSummary ? ["", "## Component Edits", record.editsSummary] : []),
    ].join("\n");
    const expPath = join(entryDir, "EXPERIENCE.md");
    writeFileSync(expPath, `${md}\n`, "utf8");
    this.rebuildIndex();
    return expPath;
  }

  listEntries(): Array<{ id: string; cue: string; lesson: string; verdict: string }> {
    if (!existsSync(this.entriesDir)) return [];
    const out: Array<{ id: string; cue: string; lesson: string; verdict: string }> = [];
    for (const ent of readdirSync(this.entriesDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const p = join(this.entriesDir, ent.name, "EXPERIENCE.md");
      if (!existsSync(p)) continue;
      const text = readFileSync(p, "utf8");
      const pick = (k: string) => {
        const line = text.split("\n").find((l) => l.startsWith(`- **${k}**:`));
        return line ? line.slice(`- **${k}**:`.length).trim() : "";
      };
      out.push({
        id: ent.name,
        cue: pick("cue"),
        lesson: pick("lesson"),
        verdict: pick("verdict"),
      });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  rebuildIndex(): string {
    mkdirSync(this.root, { recursive: true });
    const tree = this.readTree();
    const entries = this.listEntries();
    const skillNames = Object.keys(tree.skills).sort();
    const lines = [
      `# Harness^2 Experience Library (${this.profileId})`,
      "",
      `Active surface: ${skillNames.length} skill(s), ${tree.guardrails.length} always-on guardrail chars.`,
      "",
      ...(skillNames.length
        ? ["## Active Skills", ...skillNames.map((s) => `- \`skills/${s}/SKILL.md\``), ""]
        : []),
      "## Recorded Lessons",
      ...(entries.length
        ? entries.flatMap((e) => [
            `### ${e.id} (${e.verdict})`,
            `- **cue**: ${e.cue}`,
            `- **lesson**: ${e.lesson}`,
            "",
          ])
        : ["_(empty — run /reflect or /evolve to record lessons)_"]),
    ];
    writeFileSync(this.indexPath, lines.join("\n"), "utf8");
    return this.indexPath;
  }

  /** Build the concise startup system-prompt overlay (always-on guardrails + on-demand skill index). */
  renderPromptOverlay(): { text: string; guardrailChars: number; skillCount: number } {
    const tree = this.readTree();
    const parts: string[] = [];
    if (tree.guardrails.trim()) {
      parts.push(`## Learned Harness Guardrails (${this.profileId})\n\n${tree.guardrails.trim()}`);
    }
    const skillLines: string[] = [];
    for (const [slug, body] of Object.entries(tree.skills).sort(([a], [b]) => a.localeCompare(b))) {
      const fm = parseSkillFrontmatter(body);
      const rel = `${DATA_DIR}/harness/${this.profileId}/skills/${slug}/SKILL.md`;
      skillLines.push(
        `- \`${slug}\`: ${fm.description ?? "procedural skill"} (read \`${rel}\` when triggered)`,
      );
    }
    if (skillLines.length) {
      parts.push(`## On-Demand Learned Skills\n\n${skillLines.join("\n")}`);
    }
    return {
      text: parts.join("\n\n"),
      guardrailChars: tree.guardrails.length,
      skillCount: skillLines.length,
    };
  }
}
