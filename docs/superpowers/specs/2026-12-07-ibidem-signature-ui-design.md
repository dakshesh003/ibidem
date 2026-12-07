# Ibidem Signature Terminal UI Design

**Date:** 2026-12-07
**Status:** Approved by user

## Intent & Identity

Upgrade `ibidem`'s interactive CLI/TUI from a bare 83-line `readline` loop (`src/ui/terminal.ts`) into a structured, responsive terminal cockpit inspired by Hermes Agent and Pi Agent, while preserving **Ibidem's own brand name (`Ibidem` / `ibid`), scholarly crimson-and-gold visual identity, zero external UI dependencies, and strict `src/core/` (`<= 1,500` line) budget**.

## Goals & Non-Goals

- **Goals:**
  - Rich, portable ANSI truecolor + 256-color fallback palette (`maroon` default "Archival Crimson", `slate` cool steel, `plain` / `NO_COLOR` / non-TTY safe).
  - Responsive startup banner (wide `IBIDEM` ASCII wordmark + 2-column info panel at `>= 88` cols; compact single-column card on narrow Termux screens).
  - Live Braille activity spinner + elapsed timer during model calls and tool execution.
  - Guttered tool execution cards (`⚙` call, `✓`/`✗` result with duration and compact summary) and bordered `Permission Required` approval boxes.
  - Zero-dependency ANSI markdown renderer (fenced code block boxes, headings, bold/italic, inline code, lists, blockquotes, wrapped to terminal width).
  - Full slash-command cockpit (`/help`, `/model`, `/theme`, `/sessions`, `/resume`, `/fork`, `/clear`, `/tools`, `/config`, `/status`, `/exit`, `/quit`) with `Tab` completion.
  - Endpoint/credential diagnostics in banner and `/model` (explicitly flagging unset `api_key_env` or project-vs-user endpoint mismatches).
- **Non-Goals:**
  - No alternate-screen full-screen takeover (`ncurses`/Ink) that breaks Termux scrollback and touch copy-paste.
  - No edits to `src/core/` (`1,071 / 1,500` lines remains untouched).
  - No breaking changes to `--print`, `--json` (`["user", "model_output", "run_end", "result"]`), or headless exit codes.

## Approaches Considered

1. **Zero-Dependency Modular `src/ui/` Architecture (Chosen):** Split into `style.ts`, `banner.ts`, `markdown.ts`, `spinner.ts`, `commands.ts`, `terminal.ts`. Ships compiled JS inside `dist/ui/` (`package.json` `"files": ["dist", "defaults", "prompts"]`), requires zero runtime dependencies, preserves native Termux scrollback, and keeps `src/core/` untouched.
2. **React/Ink Alternate-Screen TUI (Rejected):** Heavy dependency footprint and poor mobile Termux scrollback ergonomics.
