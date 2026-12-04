import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The hosted verifier (signet.arnen.ai) went blank once: shared modules call Buffer while they load, and the
// global was set after main.tsx's imports had already run. The shim must be the very first import.
describe("web verifier entry", () => {
  it("installs the Buffer global before any other import", () => {
    const first = readFileSync("web/src/main.tsx", "utf8").split("\n").find((l) => l.startsWith("import "));
    expect(first).toMatch(/^import "\.\/shims\/buffer-global\.js";/);
  });

  it("loads the sample receipts by absolute path, so they also work on /r/<receipt-hash> pages", () => {
    const src = readFileSync("web/src/main.tsx", "utf8");
    expect(src).toContain("load(`/samples/${id}.json`)");
    expect(src).not.toContain("./samples/");
  });

  it("serves unknown paths as the app (for /r/<receipt-hash>) at signet.arnen.ai", () => {
    const cfg = readFileSync("web/wrangler.jsonc", "utf8");
    expect(cfg).toMatch(/"not_found_handling":\s*"single-page-application"/);
    expect(cfg).toMatch(/"pattern":\s*"signet\.arnen\.ai",\s*"custom_domain":\s*true/);
  });
});
