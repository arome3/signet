// Node's Buffer as a browser global. Shared modules (e.g. src/core/credential.ts) call Buffer while they load,
// and ES modules run every import before the importer's own code, so this must be its own module, imported first.
import { Buffer } from "buffer";

(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
