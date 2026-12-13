import process from "node:process";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const entry = process.argv[2];
if (!entry) {
  process.stderr.write("missing extension entry path\n");
  process.exit(1);
}

let mod;
try {
  mod = await import(pathToFileURL(entry).href);
} catch (e) {
  process.stderr.write(
    `failed to import extension ${entry}: ${e instanceof Error ? e.message : String(e)}\n`,
  );
  process.exit(1);
}

const hooks = mod.default ?? mod;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined || id === null) return;
  try {
    if (method === "ping") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true } }) + "\n");
      return;
    }
    const fn = typeof hooks[method] === "function" ? hooks[method] : undefined;
    if (!fn) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { pass: true } }) + "\n");
      return;
    }
    const result = await fn(params ?? {});
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id, result: result ?? { pass: true } }) + "\n",
    );
  } catch (e) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: e instanceof Error ? e.message : String(e) },
      }) + "\n",
    );
  }
});
