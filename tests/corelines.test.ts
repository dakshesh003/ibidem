import { describe, expect, it } from "vitest";
import { BUDGET, countDir, countLines } from "../scripts/check-core-lines.mjs";

describe("core line counter", () => {
  it("ignores blank lines, line comments and block comments", () => {
    const src = [
      "// header",
      "",
      "const a = 1; // trailing comment still counts the code",
      "/* one",
      "   two */",
      "const b = 2;",
      "/** doc */ const c = 3;",
      "  /*",
      " * x",
      " */",
    ].join("\n");
    expect(countLines(src)).toBe(3);
  });
  it("src/core stays within the budget", () => {
    const { total } = countDir(new URL("../src/core", import.meta.url).pathname);
    expect(total).toBeLessThan(BUDGET + 1);
  });
});
