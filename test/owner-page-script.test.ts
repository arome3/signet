import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { ownerPageHtml } from "../src/owner/page.js";

// The page's script lives inside a TypeScript template literal, so the typecheck never sees it: a quoting
// slip there broke the whole page once (7 Dec). Compile every inline script of both page variants.
describe("owner page script", () => {
  for (const [name, html] of [["local", ownerPageHtml("t0k3n", "Moss")], ["public", ownerPageHtml(undefined, "Moss", true)]] as const) {
    it(`compiles (${name} page)`, () => {
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
      expect(scripts.length).toBeGreaterThan(0);
      for (const src of scripts) expect(() => new Script(src)).not.toThrow();
    });
  }
});
