import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The owner page's wallet helper: one self-contained script (dist/owner/owner-wallet.js) the page loads.
export default defineConfig({
  resolve: { alias: { "node:crypto": here("./src/shims/node-crypto.ts"), "node:fs": here("./src/shims/node-fs.ts") } },
  define: { global: "globalThis", "process.env.NODE_ENV": '"production"' },
  build: {
    lib: { entry: here("./src/owner-wallet.ts"), name: "signetOwnerWallet", formats: ["iife"], fileName: () => "owner-wallet.js" },
    outDir: here("../dist/owner"),
    emptyOutDir: true,
    target: "es2022",
  },
});
