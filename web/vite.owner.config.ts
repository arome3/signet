import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// WalletConnect project id for ID App approvals (public; from cloud.reown.com). VITE_WALLETCONNECT_PROJECT_ID overrides it.
process.env.VITE_WALLETCONNECT_PROJECT_ID ??= "dd196277e190bc5e5fdd7ef21785bc0b";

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
