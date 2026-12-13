import { extname } from "node:path";
import type { Session } from "../core/session.js";
import { getProfile, type ProfileId } from "../profiles/index.js";

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string") return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function findUnverifiedFiles(
  session: Session,
  profileId: ProfileId,
): {
  dirtyFiles: string[];
  verifierDenied: boolean;
} {
  const profile = getProfile(profileId);
  if (profile.verifiableExtensions.length === 0) {
    return { dirtyFiles: [], verifierDenied: false };
  }
  const verifiableExts = new Set(profile.verifiableExtensions.map((e) => e.toLowerCase()));
  const verifierTools = new Set(profile.verifierTools);

  // Scan events from the start of the latest human user turn.
  let startIdx = 0;
  for (let i = session.events.length - 1; i >= 0; i--) {
    if (session.events[i]?.type === "user") {
      startIdx = i + 1;
      break;
    }
  }

  const calls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const dirty = new Set<string>();
  let verifierDenied = false;

  for (let i = startIdx; i < session.events.length; i++) {
    const e = session.events[i]!;
    if (e.type === "tool_call" && e.valid === true) {
      calls.set(String(e.call_id), {
        name: String(e.name),
        args: parseJsonObject(e.arguments),
      });
      continue;
    }
    if (e.type === "approval" && e.decision === "deny") {
      const toolName = typeof e.tool === "string" ? e.tool : "";
      if (verifierTools.has(toolName) || toolName === "bash") verifierDenied = true;
      continue;
    }
    if (e.type !== "tool_result" || e.is_error === true) continue;
    const call = calls.get(String(e.call_id));
    if (!call) continue;

    if (call.name === "write" || call.name === "edit" || call.name === "patch") {
      const p = typeof call.args.path === "string" ? call.args.path : "";
      if (p && verifiableExts.has(extname(p).toLowerCase())) dirty.add(p);
      continue;
    }

    const content = typeof e.content === "string" ? e.content : "";
    const shellPassed = !/(?:^|\n)(?:exit code: (?:[1-9]\d*|none)|TIMED OUT)/.test(content);

    if (verifierTools.has(call.name)) {
      if (call.name === "execute_code" && !shellPassed) continue;
      const target =
        typeof call.args.path === "string"
          ? call.args.path
          : typeof call.args.script_path === "string"
            ? call.args.script_path
            : typeof call.args.draft_path === "string"
              ? call.args.draft_path
              : "";
      if (target) dirty.delete(target);
      else dirty.clear();
      continue;
    }

    if (
      call.name === "bash" &&
      shellPassed &&
      profile.verifierShellRegex &&
      typeof call.args.cmd === "string" &&
      profile.verifierShellRegex.test(call.args.cmd)
    ) {
      dirty.clear();
    }
  }

  return { dirtyFiles: [...dirty], verifierDenied };
}

export function createVerificationGate(opts: {
  profileId: ProfileId;
  session: Session;
  maxAttempts: number;
}): (info: { attempts: number }) => Promise<string | null> {
  const profile = getProfile(opts.profileId);
  return async ({ attempts }) => {
    if (opts.maxAttempts <= 0 || attempts >= opts.maxAttempts) return null;
    const { dirtyFiles, verifierDenied } = findUnverifiedFiles(opts.session, opts.profileId);
    if (dirtyFiles.length === 0 || verifierDenied) return null;
    const fileList = dirtyFiles.map((f) => `- ${f}`).join("\n");
    return [
      "[Verification Gate] You modified verifiable file(s) in this turn without a passing verification run afterward:",
      fileList,
      `Run ${profile.verifierShellHint || "the relevant verification tool"} to confirm they compile/pass with zero errors, fix any failures, and then provide your final verified response. If a required verifier binary is unavailable, report that blocker explicitly.`,
    ].join("\n\n");
  };
}
