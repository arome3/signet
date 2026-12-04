import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The public verifier: a static site that checks receipts against Concordium over gRPC-web, in the browser.
export default defineConfig({
  root: here("."),
  plugins: [react()],
  resolve: {
    alias: {
      "node:crypto": here("./src/shims/node-crypto.ts"),
      "node:fs": here("./src/shims/node-fs.ts"),
      "node:readline/promises": here("./src/shims/node-readline.ts"),
    },
  },
  define: { global: "globalThis" },
  build: { outDir: here("../dist/web"), emptyOutDir: true, target: "es2022" },
});
