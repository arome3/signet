import { describe, expect, it } from "vitest";
import { changeOneByte } from "../web/src/tamper.js";

describe("verifier: change one byte", () => {
  it("raises the amount paid by one atomic unit, one character", () => {
    const t = JSON.stringify({ receipt: { paid: "4300000", txHash: "ab".repeat(32) } }, null, 2);
    const c = changeOneByte(t)!;
    expect(c.text.length).toBe(t.length);
    expect(JSON.parse(c.text).receipt.paid).toBe("4300001");
    expect([...t].filter((ch, i) => ch !== c.text[i])).toHaveLength(1);
    expect(changeOneByte(JSON.stringify({ paid: "19" }))!.text).toContain('"18"');
  });
  it("without an amount, flips one character of a hash; nothing to change gives undefined", () => {
    const c = changeOneByte(JSON.stringify({ entry: { root: "0".repeat(64) } }))!;
    expect(JSON.parse(c.text).entry.root).toBe("1" + "0".repeat(63));
    expect(changeOneByte("{}")).toBeUndefined();
  });
});
