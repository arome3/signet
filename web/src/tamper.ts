/**
 * "Change one byte": the smallest change that still makes sense to a viewer. The amount paid goes up by one
 * atomic unit (one character); without an amount, one character of a hash flips. Signatures, log and anchor
 * checks then fail, which is the point: nobody can edit a Signet record quietly.
 */
export function changeOneByte(json: string): { text: string; what: string } | undefined {
  const at = (i: number, from: string, to: string) => json.slice(0, i) + to + json.slice(i + from.length);
  const paid = /"paid"\s*:\s*"(\d+)"/.exec(json);
  if (paid) {
    const v = paid[1];
    const last = v[v.length - 1];
    const nv = v.slice(0, -1) + (last === "9" ? "8" : String(Number(last) + 1));
    return { text: at(paid.index + paid[0].lastIndexOf(v), v, nv), what: `the amount paid, ${v} → ${nv} (atomic units, one character)` };
  }
  const hash = /"(receiptHash|orderHash|txHash|root)"\s*:\s*"([0-9a-f]{16,})"/.exec(json);
  if (hash) {
    const v = hash[2];
    const nv = (v[0] === "0" ? "1" : "0") + v.slice(1);
    return { text: at(hash.index + hash[0].lastIndexOf(v), v, nv), what: `${hash[1]}, first character ${v[0]} → ${nv[0]}` };
  }
  return undefined;
}
