// The terminal consent prompt (core/consent.ts) is never used by the verifier; it only has to load.
export function createInterface(): never {
  throw new Error("no terminal in the browser");
}
