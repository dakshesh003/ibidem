# Ibidem Signature Terminal UI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a zero-dependency, Pi/Hermes-inspired interactive terminal UI under `src/ui/` with Ibidem's signature branding, crimson-and-gold palette, ANSI markdown, live spinner, tool/approval cards, and slash-command cockpit, then build and verify across TypeScript, ESLint, Prettier, Vitest, and `check:core`.

**Architecture:** All interactive presentation and command dispatch lives inside `src/ui/` (`style.ts`, `markdown.ts`, `banner.ts`, `spinner.ts`, `commands.ts`, `terminal.ts`) with minimal plumbing in `src/cli.ts`. Headless (`--print`, `--json`) and `src/core/` remain untouched (`1,071 / 1,500` lines).

**Tech Stack:** TypeScript (`--strict`), Node.js >=22 (`node:readline/promises`), Vitest, ESLint (`eslint-plugin-security`, `eslint-plugin-no-secrets`), Prettier.

**Spec:** `docs/superpowers/specs/2026-12-07-ibidem-signature-ui-design.md`

## Global Constraints

- Zero new runtime dependencies in `package.json`.
- `src/core/` must remain `<= 1,500` code lines (`pnpm check:core`).
- Product name (`APP_NAME`, `CLI_NAME`, `CLI_ALIAS`, `TAGLINE`, `VERSION`) sourced strictly from `src/constants.ts`.
- Full `NO_COLOR` and non-TTY graceful degradation.
- Must pass `tsc --noEmit`, `eslint .`, `prettier --check .`, `vitest run`, and `pnpm build`.

## Review Focus

- Narrow Termux portrait widths (`< 60` columns): banner, boxes, and markdown wrapping must never overflow or throw on `repeat(negative)`.
- Non-TTY / `NO_COLOR` mode: zero ANSI escape codes emitted, spinner never emits carriage-return control noise.
- Unknown `/slash` commands: report a crisp local hint instead of silently sending `/foo` to the LLM API.
- Unset `api_key_env` on remote HTTPS endpoints: visibly warn in banner and `/model` without printing any secret values.
- Live `/theme` and `/model` mutations: update subsequent prompts, spinner, and `submit()` calls cleanly within the active session.

---

### Task 1: Upgrade `src/ui/style.ts` with Signature Palettes & ANSI Width Helpers

**Files:**

- Modify: `src/ui/style.ts`
- Test: `tests/ui.test.ts`

- [ ] Write failing unit tests for `makeStyle` (`maroon`, `slate`, `plain`, `NO_COLOR`, non-TTY), `stripAnsi`, `visibleLength`, `padRightVisible`, and `wrapText`.
- [ ] Expand `Style` in `src/ui/style.ts` with truecolor + 256-color fallback (`gold`, `text`, `muted`, `border`, `ok`, `code`, `bold`, `italic`, `color`), preserving `accent`, `dim`, `warn`, `err`.
- [ ] Run tests and verify PASS.

### Task 2: Add Zero-Dependency ANSI Markdown Renderer (`src/ui/markdown.ts`)

**Files:**

- Create: `src/ui/markdown.ts`
- Test: `tests/ui.test.ts`

- [ ] Write failing tests for headings, fenced code block boxes, blockquotes, lists, inline bold/italic/code, and narrow width wrapping.
- [ ] Implement `renderMarkdown(text: string, st: Style, width: number): string` in `src/ui/markdown.ts`.
- [ ] Run tests and verify PASS.

### Task 3: Add Responsive Startup Banner (`src/ui/banner.ts`) & Activity Spinner (`src/ui/spinner.ts`)

**Files:**

- Create: `src/ui/banner.ts`
- Create: `src/ui/spinner.ts`
- Test: `tests/ui.test.ts`

- [ ] Write failing tests for wide (`>= 88`) and compact (`< 88` and `45`) banner rendering using `APP_NAME`/`CLI_NAME` from `src/constants.ts`, plus unset-key diagnostics and `Spinner` non-TTY behavior.
- [ ] Implement `renderBanner` and `createSpinner`.
- [ ] Run tests and verify PASS.

### Task 4: Add Slash-Command Cockpit (`src/ui/commands.ts`) & Interactive REPL (`src/ui/terminal.ts` + `src/cli.ts`)

**Files:**

- Create: `src/ui/commands.ts`
- Modify: `src/ui/terminal.ts`
- Modify: `src/cli.ts:150-170`
- Test: `tests/ui.test.ts`

- [ ] Write failing tests for slash commands (`/help`, `/model`, `/theme`, `/tools`, `/config`, `/status`, `/sessions`, `/clear`, unknown `/foo` guard) and `completeSlashCommand`.
- [ ] Implement `src/ui/commands.ts`, upgrade `src/ui/terminal.ts` (boxed approval card, guttered tool cards, elapsed timer, markdown output, telemetry footer, live `/model` & `/theme` & `/resume`/`/fork`/`/clear`), and pass `sessionDir`/`systemPrompt` options from `src/cli.ts`.
- [ ] Run full verification: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `vitest run`, `pnpm check:core`, `pnpm build`.
