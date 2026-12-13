import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { DATA_DIR } from "../constants.js";
import { defineTool, type Tool } from "../core/tools.js";
import { shQuote } from "./shared.js";

const SYMPY_RUNNER = `
import base64, json, sys
payload = json.loads(base64.b64decode(sys.argv[1]).decode('utf-8'))
import sympy as sp
from sympy.parsing.sympy_parser import parse_expr, standard_transformations, implicit_multiplication_application, convert_xor
mode = payload.get('mode', 'simplify')
expr_str = payload['expression']
sym_name = payload.get('symbol', 'x')
trans = standard_transformations + (implicit_multiplication_application, convert_xor)
if mode == 'python':
    ns = {'sp': sp, 'sympy': sp}
    exec(compile(expr_str, '<sympy_eval>', 'exec'), ns, ns)
    out = ns.get('result', ns.get('res', None))
    if out is None:
        print(json.dumps({'ok': True, 'mode': mode, 'result': 'executed (no result variable set)'}))
    else:
        print(json.dumps({'ok': True, 'mode': mode, 'result': str(out), 'latex': sp.latex(out) if hasattr(out, 'free_symbols') or isinstance(out, sp.Basic) else None}))
    sys.exit(0)
x = sp.Symbol(sym_name)
local = {sym_name: x, 'pi': sp.pi, 'E': sp.E, 'I': sp.I, 'oo': sp.oo}
expr = parse_expr(expr_str, local_dict=local, transformations=trans)
if mode == 'simplify':
    res = sp.simplify(expr)
elif mode == 'solve':
    res = sp.solve(expr, x)
elif mode == 'diff':
    res = sp.diff(expr, x, int(payload.get('order') or 1))
elif mode == 'integrate':
    res = sp.integrate(expr, x)
elif mode == 'limit':
    pt = parse_expr(str(payload.get('point') or '0'), local_dict=local, transformations=trans)
    res = sp.limit(expr, x, pt)
elif mode == 'series':
    pt = parse_expr(str(payload.get('point') or '0'), local_dict=local, transformations=trans)
    res = sp.series(expr, x, pt, n=int(payload.get('order') or 6))
elif mode == 'eval':
    res = sp.N(expr)
else:
    raise ValueError(f'Unknown mode: {mode}')
out = {'ok': True, 'mode': mode, 'input': str(expr), 'result': str(res), 'latex': sp.latex(res)}
try:
    if isinstance(res, sp.Basic) and not res.free_symbols:
        out['numeric'] = str(sp.N(res, 15))
except Exception:
    pass
print(json.dumps(out))
`.trim();

const sympyEval = defineTool<{
  expression: string;
  mode?: "simplify" | "solve" | "diff" | "integrate" | "limit" | "series" | "eval" | "python";
  symbol?: string;
  point?: string;
  order?: number;
}>({
  name: "sympy_eval",
  description:
    "Execute exact symbolic math via Python SymPy (simplify, solve, diff, integrate, limit, series, eval, or python script setting `result`). Returns exact result and LaTeX.",
  parameters: {
    type: "object",
    properties: {
      expression: { type: "string", minLength: 1 },
      mode: {
        type: "string",
        enum: ["simplify", "solve", "diff", "integrate", "limit", "series", "eval", "python"],
      },
      symbol: { type: "string", minLength: 1 },
      point: { type: "string" },
      order: { type: "integer", minimum: 1, maximum: 20 },
    },
    required: ["expression"],
    additionalProperties: false,
  },
  permission: "bash",
  async run(a, ctx) {
    const b64 = Buffer.from(JSON.stringify(a), "utf8").toString("base64");
    const cmd = `python3 -c ${shQuote(SYMPY_RUNNER)} ${shQuote(b64)}`;
    const r = await ctx.sandbox.exec(cmd, {
      timeoutMs: Math.min(30, ctx.config.sandbox.default_timeout_seconds) * 1000,
    });
    if (r.exitCode !== 0) {
      throw new Error(
        `sympy_eval failed (exit ${String(r.exitCode)}): ${(r.stderr || r.stdout).trim()}`,
      );
    }
    return r.stdout.trim();
  },
});

const leanCheck = defineTool<{ path?: string; code?: string; checker?: "lean" | "coq" }>({
  name: "lean_check",
  description:
    "Run a formal proof checker (Lean 4 `lean`/`lake` or Coq `coqc`) on a file path or inline snippet and parse compiler diagnostics.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      code: { type: "string", minLength: 1 },
      checker: { type: "string", enum: ["lean", "coq"] },
    },
    additionalProperties: false,
  },
  permission: "bash",
  paths: (a) => (a.path ? [{ path: a.path, access: "read" }] : []),
  async run(a, ctx) {
    if (!a.path && !a.code) throw new Error("Provide either `path` or `code`.");
    const isCoq = a.checker === "coq" || Boolean(a.path?.endsWith(".v"));
    const bin = isCoq ? "coqc" : "lean";
    let cmd: string;
    if (a.path) {
      const target = shQuote(a.path);
      if (isCoq) {
        cmd = `command -v coqc >/dev/null 2>&1 || { echo "MISSING_BINARY:coqc"; exit 127; }; coqc ${target}`;
      } else {
        cmd = `if command -v lake >/dev/null 2>&1 && [ -f lakefile.lean -o -f lakefile.toml ]; then lake env lean ${target}; elif command -v lean >/dev/null 2>&1; then lean ${target}; else echo "MISSING_BINARY:lean"; exit 127; fi`;
      }
    } else {
      const b64 = Buffer.from(a.code ?? "", "utf8").toString("base64");
      const ext = isCoq ? "v" : "lean";
      cmd = `command -v ${bin} >/dev/null 2>&1 || { echo "MISSING_BINARY:${bin}"; exit 127; }; f=$(mktemp /tmp/ibidem_proof_XXXXXX.${ext}) && printf %s ${shQuote(b64)} | base64 -d > "$f" && ${bin} "$f"; rc=$?; rm -f "$f"; exit $rc`;
    }
    const r = await ctx.sandbox.exec(cmd, {
      timeoutMs: ctx.config.sandbox.default_timeout_seconds * 1000,
    });
    const combined = `${r.stdout}\n${r.stderr}`.trim();
    if (r.exitCode === 127 || combined.includes("MISSING_BINARY:")) {
      throw new Error(
        `Formal checker "${bin}" is not installed in the sandbox PATH. Install Lean 4 (elan) or Coq (coqc) to run formal proof verification.`,
      );
    }
    const diagnostics = combined
      .split("\n")
      .filter((l) => /error:|warning:|Syntax error|Type mismatch/i.test(l))
      .slice(0, 30);
    if (r.exitCode !== 0) {
      throw new Error(
        `${bin} verification FAILED (exit ${String(r.exitCode)}):\n${diagnostics.length ? diagnostics.join("\n") : combined}`,
      );
    }
    return JSON.stringify({
      status: "PASSED",
      checker: bin,
      target: a.path ?? "<inline>",
      warnings: diagnostics,
    });
  },
});

const latexCompile = defineTool<{
  path: string;
  engine?: "auto" | "tectonic" | "pdflatex" | "xelatex" | "latexmk";
}>({
  name: "latex_compile",
  description:
    "Compile a .tex file to PDF (auto-selecting tectonic, latexmk, pdflatex, or xelatex) and parse LaTeX errors, undefined references, and warnings.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", minLength: 1 },
      engine: { type: "string", enum: ["auto", "tectonic", "pdflatex", "xelatex", "latexmk"] },
    },
    required: ["path"],
    additionalProperties: false,
  },
  permission: "bash",
  paths: (a) => {
    const base = a.path.replace(/\.tex$/i, "");
    return [
      { path: a.path, access: "read" },
      { path: `${base}.pdf`, access: "write" },
    ];
  },
  async run(a, ctx) {
    const dir = dirname(a.path);
    const file = basename(a.path);
    const eng = a.engine ?? "auto";
    const runEng =
      eng === "auto"
        ? `if command -v tectonic >/dev/null 2>&1; then tectonic ${shQuote(file)}; elif command -v latexmk >/dev/null 2>&1; then latexmk -pdf -interaction=nonstopmode -halt-on-error ${shQuote(file)}; elif command -v pdflatex >/dev/null 2>&1; then pdflatex -interaction=nonstopmode -halt-on-error ${shQuote(file)}; elif command -v xelatex >/dev/null 2>&1; then xelatex -interaction=nonstopmode -halt-on-error ${shQuote(file)}; else echo "MISSING_BINARY:latex"; exit 127; fi`
        : eng === "tectonic"
          ? `tectonic ${shQuote(file)}`
          : eng === "latexmk"
            ? `latexmk -pdf -interaction=nonstopmode -halt-on-error ${shQuote(file)}`
            : `${eng} -interaction=nonstopmode -halt-on-error ${shQuote(file)}`;
    const cmd = `cd ${shQuote(dir)} && ${runEng}`;
    const r = await ctx.sandbox.exec(cmd, {
      timeoutMs: ctx.config.sandbox.default_timeout_seconds * 1000,
    });
    const combined = `${r.stdout}\n${r.stderr}`;
    if (r.exitCode === 127 || combined.includes("MISSING_BINARY:")) {
      throw new Error(
        "No LaTeX engine found (tectonic, latexmk, pdflatex, or xelatex). Install one to compile .tex sources.",
      );
    }
    const logPath = resolve(ctx.cwd, a.path.replace(/\.tex$/i, ".log"));
    const logText = existsSync(logPath) ? readFileSync(logPath, "utf8") : combined;
    const errors = logText
      .split("\n")
      .filter((l) => /^!|Emergency stop|Fatal error|Undefined control sequence/i.test(l))
      .slice(0, 20);
    const warnings = logText
      .split("\n")
      .filter((l) => /LaTeX Warning:.*(?:undefined|multiply defined)|Overfull \\hbox/i.test(l))
      .slice(0, 20);
    if (r.exitCode !== 0 || errors.length > 0) {
      throw new Error(
        `LaTeX compilation FAILED (exit ${String(r.exitCode)}):\n${(errors.length ? errors : combined.split("\n").slice(-20)).join("\n")}`,
      );
    }
    return JSON.stringify({
      status: "PASSED",
      pdf: a.path.replace(/\.tex$/i, ".pdf"),
      warningsCount: warnings.length,
      warnings,
    });
  },
});

function extractTarTexFiles(tarBytes: Buffer, outDir: string): string[] {
  mkdirSync(outDir, { recursive: true });
  const saved: string[] = [];
  let off = 0;
  while (off + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const sizeOct = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const typeFlag = String.fromCharCode(header[156] ?? 48);
    const size = Number.parseInt(sizeOct || "0", 8) || 0;
    off += 512;
    const data = tarBytes.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;
    if ((typeFlag === "0" || typeFlag === "\0") && rawName && !rawName.includes("..")) {
      const safeRel = rawName.replace(/^\/+/, "");
      if (/\.(?:tex|bib|cls|sty|md|txt)$/i.test(safeRel)) {
        const dest = join(outDir, safeRel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, data);
        saved.push(safeRel);
      }
    }
  }
  return saved;
}

const arxivFetch = defineTool<{ id: string; download_source?: boolean }>({
  name: "arxiv_fetch",
  description:
    "Fetch arXiv paper metadata and download/extract its LaTeX (.tex/.bib) source into .ibidem/cache/arxiv/<id>/.",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 4 },
      download_source: { type: "boolean" },
    },
    required: ["id"],
    additionalProperties: false,
  },
  permission: "network",
  async run(a, ctx) {
    const cleanId = a.id.replace(/^arXiv:/i, "").trim();
    const baseId = cleanId.replace(/v\d{1,3}$/i, "");
    if (!/^(?:\d{4}\.\d{4,5}|[a-z-]+\/\d{7})$/i.test(baseId)) {
      throw new Error(
        `Invalid arXiv ID "${a.id}". Expected e.g. "2301.00001" or "hep-th/9901001".`,
      );
    }
    const metaRes = await fetch(
      `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(cleanId)}`,
    );
    if (!metaRes.ok) throw new Error(`arXiv API HTTP ${metaRes.status}`);
    const xml = await metaRes.text();
    const tag = (name: string): string => {
      const open = `<${name}>`;
      const close = `</${name}>`;
      const i = xml.indexOf(open);
      const j = i === -1 ? -1 : xml.indexOf(close, i + open.length);
      return i !== -1 && j !== -1
        ? xml
            .slice(i + open.length, j)
            .replace(/\s+/g, " ")
            .trim()
        : "";
    };
    const entryStart = xml.indexOf("<entry>");
    const entryXml = entryStart === -1 ? xml : xml.slice(entryStart);
    const titleStart = entryXml.indexOf("<title>");
    const titleEnd = titleStart === -1 ? -1 : entryXml.indexOf("</title>", titleStart);
    const title =
      titleStart !== -1 && titleEnd !== -1
        ? entryXml
            .slice(titleStart + 7, titleEnd)
            .replace(/\s+/g, " ")
            .trim()
        : "";
    const abstract = tag("summary");
    const published = tag("published");

    const extractedFiles: string[] = [];
    const safeDirName = cleanId.replace(/[^A-Za-z0-9._-]/g, "_");
    const cacheDir = join(ctx.cwd, DATA_DIR, "cache", "arxiv", safeDirName);
    if (a.download_source !== false) {
      const srcRes = await fetch(`https://arxiv.org/e-print/${encodeURIComponent(cleanId)}`);
      if (!srcRes.ok) throw new Error(`arXiv e-print download HTTP ${srcRes.status}`);
      const buf = Buffer.from(await srcRes.arrayBuffer());
      mkdirSync(cacheDir, { recursive: true });
      const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
      const isTar = raw.length > 265 && raw.subarray(257, 262).toString("ascii") === "ustar";
      if (isTar) {
        extractedFiles.push(...extractTarTexFiles(raw, cacheDir));
      } else {
        writeFileSync(join(cacheDir, "paper.tex"), raw);
        extractedFiles.push("paper.tex");
      }
    }
    return JSON.stringify({
      id: cleanId,
      title,
      published,
      abstract,
      cacheDir: `${DATA_DIR}/cache/arxiv/${safeDirName}`,
      extractedFiles,
    });
  },
});

export const mathTools: Tool[] = [sympyEval, leanCheck, arxivFetch, latexCompile];
