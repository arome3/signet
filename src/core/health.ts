/**
 * What went wrong recently, outside Signet's control: the Concordium node, the hosted Agent Registry, the
 * witness. Each failure that ended in a refusal (after retries) is noted here, and the owner page shows a
 * health line while any is recent, so a refusal comes with its cause ("Concordium is busy") instead of
 * looking like a problem with the owner's rules. In memory only; nothing about orders is kept.
 */
export type Service = "chain" | "registry" | "witness";

const last = new Map<Service, { at: number; detail: string; count: number }>();

export function noteTrouble(service: Service, detail: string, now = Date.now()): void {
  const prev = last.get(service);
  const fresh = prev && now - prev.at < 120_000;
  last.set(service, { at: now, detail: detail.slice(0, 120), count: fresh ? prev.count + 1 : 1 });
}

/** Services with a failure in the last `windowMs` (default 2 minutes). */
export function recentTrouble(windowMs = 120_000, now = Date.now()): { service: Service; at: string; detail: string; count: number }[] {
  return [...last.entries()].filter(([, v]) => now - v.at < windowMs).map(([service, v]) => ({ service, at: new Date(v.at).toISOString(), detail: v.detail, count: v.count }));
}

export function clearTrouble(): void {
  last.clear();
}
