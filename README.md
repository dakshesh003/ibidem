# Ibidem (`ibid`)

> _A tiny, hackable research agent that cites everything and invents nothing._

## Install

```bash
# From GitHub (builds dist/ automatically)
npm install -g github:dakshesh003/ibidem

# Or from source
git clone https://github.com/dakshesh003/ibidem.git
cd ibidem
pnpm install
pnpm build
npm link
```

## Usage

```bash
ibidem                                  # Interactive UI (default profile: 26+ core tools)
npx ibidem --profile history            # Archival & Humanities research profile
npx ibidem --profile math               # Formal Math & Theoretical Physics (SymPy, Lean/Coq, arXiv, LaTeX)
npx ibidem --profile sec                # Local-First Security Audit (AST-grep, Semgrep, CVE/OSV, dry-run diff)
npx ibidem --profile quant              # Quantitative & SEC Filings (EDGAR, DuckDB/SQL, backtesting)
npx ibidem --profile patent             # Patent & Prior-Art Intelligence (USPTO/EPO, claim diff, cite tree)
ibid --set ui.theme='"slate"'           # Cool steel-blue palette
ibidem -p "Verify integral" --profile math # Headless single-shot output
ibidem --json "Scan repo" --profile sec # JSONL event stream
```

## Core Toolset (26+ Tools)

Every profile ships with 26+ core tools across workspace inspection, runtime execution, web retrieval, and persistent agent state:

- **Files & Code**: `read`, `write`, `edit`, `patch`, `search_files`, `glob_files`, `list_dir`, `file_info`, `head_tail`, `json_jq`
- **Runtime & Web**: `bash`, `execute_code`, `process_manage`, `git_inspect`, `sandbox_env`, `web_search`, `web_extract`, `http_request`
- **Agentic & Memory**: `memory`, `todo_list`, `session_search`, `skills_list`, `skill_view`, `skill_manage`, `delegate_task`, `checkpoint_manage`

Each niche profile adds specialized domain tools (`sympy_eval`, `lean_check`, `arxiv_fetch`, `latex_compile`, `semgrep_scan`, `ast_grep`, `cve_lookup`, `sandbox_diff`, `edgar_fetch`, `duckdb_query`, `backtest_run`, `uspto_epo_search`, `claim_diff`, `cite_tree`).

## Profiles, Verification Guardrails & `/compact`

- **Zero-Config `--profile`**: Preloads domain system prompts, precision toolsets, and verification policies.
- **Deterministic Verification Stop-Gate**: When verifiable files (`.lean`, `.v`, `.tex`, `.py`, `.sql`, `.ts`, etc.) are edited, `ibidem` intercepts premature completion and requires a passing verification run (`--no-verify` to opt out).
- **Domain-Specific `/compact`**: Strips/archives large tool outputs to `.ibidem/sessions/pruned/`, extracts exact domain anchors (`arXiv`, theorems, `CVE-`/`CWE-`, `10-K`, patent IDs, file paths) mechanically, and separates verified facts from working hypotheses. Supports `/compact --preview`, `/compact keep 3`, and `/compact <focus topic>`.
- **Recursive Self-Improvement (Harness²)**:
  - `ibidem evolve --profile math "<task>"` or `/evolve <task>`: runs **Propose–Probe–Compose** (`INVARIANT` + `DOMAIN` candidate proposals → isolated rollout probes → blind anonymized selection).
  - `ibidem reflect` or `/reflect` (or `--evolve` auto-reflect): distills trajectory tool errors and verification nudges into `.ibidem/harness/<profile>/` (`guardrails.md`, on-demand `skills/*/SKILL.md`, and `INDEX.md`).
  - `/library`: inspect learned guardrails, skills, and recorded `EXPERIENCE.md` lessons.

## Themes & Color Support

Colors work automatically in any real TTY terminal (`maroon` default, `slate`, or `plain`), using 24-bit truecolor when `COLORTERM` is set and 256-color ANSI fallback everywhere else. Set `NO_COLOR=1` or `ui.theme = "plain"` to disable colors cleanly.

## Slash Commands & Hermes-Style UI

- **Command Palette**: press `Ctrl+P` / `Ctrl+K` or enter `/palette` (or `/`) to open the searchable scrollable palette with sub-pickers for profiles, themes, models, compaction, and sessions.
- **Live Status Bar & Turn Footer**: displays active profile, model, color-coded context bar, verification gate status, per-turn tool tally, and token/cost telemetry.
- `/help` (`/?`) — categorized command reference & shortcuts
- `/btw <question>` — ask an ephemeral side question on current context (works mid-run without mutating session)
- `/steer <instruction>` (`/s`) — inject mid-run guidance right after the active step/tool call
- `/queue [<prompt>|list|clear]` (`/q`) — queue follow-up prompts while busy (plain text typed mid-run auto-queues)
- `/stop` — abort the currently running turn cleanly
- `/undo [N]` · `/retry` — rewind `N` user turns via clean session fork, or rewind and re-submit the last prompt
- `/compact [--preview | keep N | <focus>]` — Hermes-style archive-and-anchor context compaction
- `/reflect [focus]` · `/evolve <task>` · `/library` — Harness² self-improvement and Experience Library
- `/profile [default|math|sec|quant|patent|history]` — inspect or switch profile live
- `/model [name|default|cheap]` — inspect or switch active model and check API key env status
- `/theme [maroon|slate|plain]` — switch color palette live
- `/sessions` · `/resume <id|last>` · `/fork [turn]` · `/clear` — session management
- `/tools` · `/config` · `/status` · `/exit` (`/quit`)
