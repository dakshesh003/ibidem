import { describe, expect, it } from "vitest";
import { builtinTools } from "../src/builtin/tools.js";
import { ToolRegistry } from "../src/core/tools.js";

const reg = new ToolRegistry();
for (const t of builtinTools) reg.register(t);

describe("tool argument validation", () => {
  it("accepts valid arguments and returns them untouched", () => {
    const v = reg.validate("read", '{"path":"a.txt","range":[1,3]}');
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.args).toEqual({ path: "a.txt", range: [1, 3] });
  });
  it("rejects invalid JSON", () => {
    const v = reg.validate("read", '{"path": "a.txt"');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.kind).toBe("invalid_json");
  });
  it("rejects non-object arguments, including an empty string", () => {
    for (const raw of ["", "[]", '"x"', "null", "3"])
      expect(reg.validate("read", raw).ok).toBe(false);
  });
  it("rejects missing required fields and says which", () => {
    const v = reg.validate("edit", '{"path":"a.txt","old":"x"}');
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.error).toContain("new");
  });
  it("rejects extra properties instead of dropping them", () => {
    expect(reg.validate("read", '{"path":"a.txt","mode":"fast"}').ok).toBe(false);
  });
  it("does not coerce types: a string where a number belongs is an error", () => {
    expect(reg.validate("bash", '{"cmd":"ls","timeout":"5"}').ok).toBe(false);
    expect(reg.validate("read", '{"path":"a.txt","range":["1","2"]}').ok).toBe(false);
  });
  it("reports unknown tools with the list of real ones", () => {
    const v = reg.validate("rm_rf", "{}");
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.kind).toBe("unknown_tool");
      expect(v.error).toContain("read, write, edit, bash");
    }
  });
  it("refuses duplicate registration", () => {
    const r = new ToolRegistry();
    r.register(builtinTools[0]!);
    expect(() => r.register(builtinTools[0]!)).toThrow("already registered");
  });
});
