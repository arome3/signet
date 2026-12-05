import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// Witnesses whose cosignatures this page accepts (C2SP vkeys, public). The hosted witness, a Cloudflare
// Worker apart from the merchant (src/witness/worker.ts). VITE_SIGNET_WITNESS_VKEYS overrides it.
const PINNED_WITNESSES = "witness.arnen.ai+5ac58d68+BGVPja1Q1vCF33ImpKZhAXTbf3fseO8Cg1TUBE92Rvin";
process.env.VITE_SIGNET_WITNESS_VKEYS ??= PINNED_WITNESSES;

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
