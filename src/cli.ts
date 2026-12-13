#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CLI_ALIAS, CLI_NAME, DATA_DIR, TAGLINE, VERSION } from "./constants.js";
import { builtinTools } from "./builtin/tools.js";
import { compactMessages, estimateMessagesTokens } from "./compact/index.js";
import { ConfigError, DEFAULTS_PATH, loadConfig, parseSetFlags } from "./core/config.js";
import type { RunDeps } from "./core/loop.js";
import { Permissions } from "./core/permissions.js";
import { createProvider } from "./core/providers.js";
import { evolveTask, reflectOnSession } from "./evolve/engine.js";
import { getProfile } from "./profiles/index.js";
import { replay } from "./replay.js";
import { Session, hashConfig, listSessions } from "./core/session.js";
import { ToolRegistry } from "./core/tools.js";
import type { Message } from "./core/types.js";
import { createSandbox } from "./sandbox/index.js";
import { getToolsForProfile } from "./tools/index.js";
import { makeSubagentRunner } from "./tools/subagent.js";
import { loadProfilePrompt } from "./ui/commands.js";
import { runJson, runPrint } from "./ui/headless.js";
import { makeStyle } from "./ui/style.js";
import { runInteractive } from "./ui/terminal.js";
import { createVerificationGate } from "./verify/gate.js";

const HELP = `${CLI_NAME} (alias: ${CLI_ALIAS}) ${VERSION}
${TAGLINE}

Usage:
  ${CLI_NAME} [options] [prompt...]     interactive session (or one-shot with -p / --json)
  ${CLI_NAME} init                      write ./${DATA_DIR}/config.toml from the defaults
  ${CLI_NAME} sessions                  list saved sessions
  ${CLI_NAME} evolve "<task>"           run Harness^2 Propose-Probe-Compose self-improvement
  ${CLI_NAME} reflect                   distill lessons from a saved session into Experience Library

Options:
  -p, --print            run once; print only the final answer (stdin is the prompt if none given)
      --json             run once; stream every event as a JSON line
      --resume <id|last> continue a saved session
      --fork <id|last>   copy a session and continue the copy
      --fork-at <n>      with --fork: keep only the first n user turns
      --replay <id|last> re-run a session from its log with recorded outputs; report differences
      --profile <name>   zero-config profile: default | math | sec | quant | patent | history
      --no-verify        disable the deterministic verification stop-gate
      --evolve           enable automatic post-run Experience Reflection (Harness^2)
      --model <name>     override model.default
      --set key=value    override any config key (repeatable), e.g. --set permissions.write=auto
      --cwd <dir>        project directory (default: current directory)
      --yolo             approve every "ask" automatically (path rules still apply)
      --trust-project    let ./${DATA_DIR}/config.toml loosen permissions or change the API endpoint
  -v, --version   -h, --help

Exit codes: 0 finished, 1 usage/config error, 2 run stopped early (limit, provider error, bad tool calls).`;

function readStdin(): string {
  const chunks: Buffer[] = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n = 0;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EOF") break;
      throw e;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<number> {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      print: { type: "boolean", short: "p" },
      json: { type: "boolean" },
      resume: { type: "string" },
      fork: { type: "string" },
      "fork-at": { type: "string" },
      replay: { type: "string" },
      profile: { type: "string" },
      "no-verify": { type: "boolean" },
      evolve: { type: "boolean" },
      model: { type: "string" },
      set: { type: "string", multiple: true },
      cwd: { type: "string" },
      yolo: { type: "boolean" },
      "trust-project": { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (v.help) return (console.log(HELP), 0);
  if (v.version) return (console.log(VERSION), 0);

  const cwd = resolve(v.cwd ?? process.cwd());
  if (positionals[0] === "init") {
    const target = join(cwd, DATA_DIR, "config.toml");
    if (existsSync(target)) return (console.error(`${target} already exists`), 1);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(DEFAULTS_PATH, target);
    return (console.log(`wrote ${target}`), 0);
  }

  const overrides = parseSetFlags(v.set ?? []);
  if (v.model) overrides.model = { ...(overrides.model as object | undefined), default: v.model };
  if (v.profile) {
    getProfile(v.profile);
    overrides.agent = { ...(overrides.agent as object | undefined), profile: v.profile };
  }
  if (v["no-verify"]) {
    overrides.verify = { ...(overrides.verify as object | undefined), enabled: false };
  }
  if (v.evolve) {
    overrides.evolve = { ...(overrides.evolve as object | undefined), auto_reflect: true };
  }
  const { config, warnings } = loadConfig({
    cwd,
    overrides,
    trustProject: v["trust-project"] ?? false,
  });
  for (const w of warnings) console.error(`warning: ${w}`);
  const sessionDir = resolve(cwd, config.session.dir);

  if (positionals[0] === "sessions") {
    for (const s of listSessions(sessionDir))
      console.log(`${s.id}  ${String(s.bytes).padStart(8)} B  ${s.firstUser}`);
    return 0;
  }
  if (v.yolo)
    console.error("warning: --yolo approves every action that would ask. Path rules still apply.");

  const profile = getProfile(config.agent.profile);
  const registry = new ToolRegistry();
  for (const t of getToolsForProfile(profile.id, builtinTools)) registry.register(t);
  const permissions = new Permissions(config.permissions, cwd, { yolo: v.yolo ?? false });
  const provider = createProvider(config.model);
  const sandbox = createSandbox(config.sandbox, cwd);
  const subagentApprover = v.yolo ? async () => "allow" as const : undefined;
  const ctx = {
    cwd,
    config,
    sandbox,
    subagentRunner: makeSubagentRunner({
      provider,
      tools: registry,
      permissions,
      config,
      cwd,
      sandbox,
      model: config.model.default,
      ...(subagentApprover ? { approver: subagentApprover } : {}),
    }),
  };
  const base = { tools: registry, permissions, config, ctx, model: config.model.default };

  if (v.replay) {
    const src = Session.open(sessionDir, v.replay);
    const r = await replay(src.events, base);
    console.log(
      r.ok
        ? `replay OK: ${r.toolCalls} tool calls reproduced`
        : `replay DIFFERS:\n${r.diffs.join("\n")}`,
    );
    return r.ok ? 0 : 2;
  }

  const systemPrompt = loadProfilePrompt(
    cwd,
    config.agent.system_prompt_file,
    profile.promptFile,
    profile.id,
  );

  if (positionals[0] === "reflect") {
    const target = v.resume ?? "last";
    const src = Session.open(sessionDir, target);
    const focus = positionals.slice(1).join(" ").trim();
    const res = await reflectOnSession({
      events: src.events,
      cwd,
      config,
      profileId: profile.id,
      provider,
      ...(focus ? { focus } : {}),
    });
    if (res.status === "no_entry" || !res.record) {
      console.log("NO_ENTRY: trajectory showed no failure or verification contrast.");
    } else {
      console.log(
        `Recorded ${res.record.entryId} (${res.record.confidence}): ${res.record.lesson}`,
      );
    }
    return 0;
  }

  if (positionals[0] === "evolve") {
    const task = positionals.slice(1).join(" ").trim();
    if (!task) return (console.error("a task prompt is required for `evolve`"), 1);
    const res = await evolveTask({
      task,
      basePrompt: systemPrompt,
      deps: { ...base, provider },
      cwd,
      profileId: profile.id,
      ...(subagentApprover ? { approver: subagentApprover } : {}),
    });
    console.log(
      JSON.stringify(
        {
          adopted: res.adoptedLabel,
          reason: res.reason,
          candidates: res.candidates.map((c) => ({
            id: c.anonId,
            label: c.label,
            score: c.score,
            failures: c.result.toolFailures,
            verifyGates: c.digest.verifyGates,
          })),
          reflection: res.reflection.status,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  // Build the session and the message list.
  let session: Session;
  if (v.resume) {
    session = Session.open(sessionDir, v.resume);
    const closed = session.closeDanglingCalls();
    if (closed)
      console.error(`warning: closed ${closed} interrupted tool call(s) from the previous run`);
  } else if (v.fork) {
    const at = v["fork-at"] === undefined ? undefined : Number(v["fork-at"]);
    session = Session.fork(
      Session.open(sessionDir, v.fork),
      sessionDir,
      at === undefined ? {} : { atUserTurn: at },
    );
  } else {
    session = Session.create(sessionDir, {
      model: base.model,
      config_hash: hashConfig(config),
      cwd,
    });
    session.append("system", { content: systemPrompt });
  }
  const messages: Message[] = session.messages();
  const stopGate = config.verify.enabled
    ? createVerificationGate({
        profileId: profile.id,
        session,
        maxAttempts: config.verify.max_attempts,
      })
    : undefined;
  const preTurn =
    config.compact.auto_threshold_tokens > 0
      ? async (msgs: Message[]) => {
          if (estimateMessagesTokens(msgs) < config.compact.auto_threshold_tokens) return;
          const out = await compactMessages({
            messages: msgs,
            config,
            profileId: profile.id,
            args: { preview: false, keepTurns: config.compact.protect_last_turns },
            provider,
            session,
            sessionDir,
          });
          if (out.status === "compacted") msgs.splice(0, msgs.length, ...out.messages);
        }
      : undefined;
  const deps: Omit<RunDeps, "approver" | "observer"> = {
    ...base,
    provider,
    session,
    ...(stopGate ? { stopGate } : {}),
    ...(preTurn ? { preTurn } : {}),
  };

  let prompt = positionals.join(" ").trim();
  const headless = v.print || v.json;
  if (headless) {
    if (!prompt && !process.stdin.isTTY) prompt = readStdin().trim();
    if (!prompt) return (console.error("a prompt is required with --print / --json"), 1);
    const r = await (v.json ? runJson : runPrint)(deps, messages, prompt);
    if (config.evolve.auto_reflect) {
      await reflectOnSession({
        events: session.events,
        cwd,
        config,
        profileId: profile.id,
        provider,
      });
    }
    return r.stopReason === "done" ? 0 : 2;
  }
  if (!process.stdin.isTTY) {
    console.error(`stdin is not a terminal; use --print for scripts`);
    return 1;
  }
  await runInteractive(deps, messages, makeStyle(config.ui.theme), {
    sessionDir,
    systemPrompt,
    ...(prompt ? { initial: prompt } : {}),
    ...(subagentApprover ? { subagentApprover } : {}),
  });
  if (config.evolve.auto_reflect) {
    await reflectOnSession({
      events: session.events,
      cwd,
      config,
      profileId: profile.id,
      provider,
    });
  }
  return 0;
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof ConfigError ? e.message : `error: ${(e as Error).message}`);
    process.exit(1);
  },
);
