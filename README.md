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
ibidem                         # Interactive terminal UI (maroon theme by default)
ibid --set ui.theme='"slate"'  # Cool steel-blue palette
ibidem -p "Summarize file.txt" # Headless single-shot output
ibidem --json "Check file.txt" # JSONL event stream
```

## Themes & Color Support

Colors work automatically in any real TTY terminal (`maroon` default, `slate`, or `plain`), using 24-bit truecolor when `COLORTERM` is set and 256-color ANSI fallback everywhere else. Set `NO_COLOR=1` or `ui.theme = "plain"` to disable colors cleanly.

## Slash Commands

- `/help` — command reference
- `/model [name|default|cheap]` — inspect or switch active model and check API key env status
- `/theme [maroon|slate|plain]` — switch color palette live
- `/sessions` · `/resume <id|last>` · `/fork [turn]` · `/clear` — session management
- `/tools` · `/config` · `/status` · `/exit`
