import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;

import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ReceiptProof } from "../../src/core/protocol.js";
import { formatAmount } from "../../src/core/mandate.js";
import { NETWORK, verifyInBrowser, type VerifyResult } from "./verify.js";

const SAMPLES = ["ord_936ded396b24", "ord_5456e039c4dd", "ord_03eae0ebd2d7"];

const LABELS: Record<string, string> = {
  receipt_signature: "The merchant signed this receipt",
  entry_hash: "The merchant's log entry is intact",
  entry_commits_to_receipt: "That log entry commits to this exact receipt",
  merkle_inclusion: "The entry is inside the anchored batch (Merkle proof)",
  anchor_on_chain: "The batch root is anchored on Concordium by the merchant",
  payment_on_chain: "The payment is on chain: payer, payee, amount and the order memo",
  payer_bound_to_buyer: "The payer is the buyer agent's own account",
};

function short(s?: string, n = 10) {
  return s ? (s.length > 2 * n ? `${s.slice(0, n)}…${s.slice(-6)}` : s) : "–";
}

function App() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<VerifyResult>();
  const [proof, setProof] = useState<ReceiptProof>();

  const run = async (json: string) => {
    setError(undefined);
    setResult(undefined);
    let p: ReceiptProof;
    try {
      p = JSON.parse(json) as ReceiptProof;
      if (!p?.receipt || !p?.entry || !p?.anchor) throw new Error("not a Signet receipt proof (needs receipt, entry, anchor, path)");
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    setProof(p);
    setBusy(true);
    try {
      setResult(await verifyInBrowser(p));
    } catch (e) {
      setError(`Could not reach Concordium: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const load = async (url: string) => {
    try {
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const t = JSON.stringify(await r.json(), null, 2);
      setText(t);
      await run(t);
    } catch (e) {
      setError(`Could not load ${url}: ${(e as Error).message}`);
    }
  };

  useEffect(() => {
    const u = new URLSearchParams(location.search).get("r");
    if (u && /^https:\/\//.test(u)) void load(u);
  }, []);

  const v = result?.verification;
  const r = proof?.receipt;
  return (
    <main>
      <header>
        <p className="eyebrow">Signet · public verifier · Concordium {NETWORK.name}</p>
        <h1>Check a receipt against the chain</h1>
        <p className="lead">
          Paste a Signet receipt proof. Your browser checks it against Concordium directly over gRPC-web: the merchant's signature, its log, the anchor and
          the payment. No Signet server is involved, so there is no one to trust but the chain.
        </p>
      </header>

      <section className="input">
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder='{"v":1,"receipt":{…},"entry":{…},"anchor":{…},"path":[…]}' spellCheck={false} aria-label="Receipt proof JSON" />
        <div className="row">
          <button className="primary" disabled={busy || !text.trim()} onClick={() => run(text)}>
            {busy ? "Checking…" : "Verify"}
          </button>
          <span className="muted">or try a real testnet receipt:</span>
          {SAMPLES.map((id) => (
            <button key={id} className="ghost" disabled={busy} onClick={() => load(`./samples/${id}.json`)}>
              {id}
            </button>
          ))}
        </div>
        {error && <p className="error">{error}</p>}
      </section>

      {v && r && (
        <section className={`card ${v.ok ? "good" : "bad"}`} aria-live="polite">
          <div className="verdict">
            <span className="badge">{v.ok ? "Verified" : "Not verified"}</span>
            <strong>{formatAmount(r.paid, 6, r.asset)}</strong>
            <span className="muted">order {r.orderId}</span>
          </div>
          <ul className="checks">
            {Object.entries(v.checks).map(([k, c]) => (
              <li key={k} className={c.ok ? "ok" : "fail"}>
                <span className="mark" aria-hidden>
                  {c.ok ? "✓" : "✕"}
                </span>
                <span>
                  {LABELS[k] ?? k}
                  {!c.ok && <code className="detail">{c.detail}</code>}
                </span>
              </li>
            ))}
          </ul>
          <dl>
            <dt>Merchant</dt>
            <dd>
              <code>{short(r.merchant, 12)}</code> {result?.merchant?.verified ? <span className="pill">badge active, card hash matches</span> : <span className="pill warn">{result?.merchant?.issues.join(", ") || "unknown"}</span>}
            </dd>
            <dt>Buyer agent</dt>
            <dd>
              <code>{short(r.buyer, 12)}</code> {result?.buyer?.verified ? <span className="pill">badge active</span> : <span className="pill warn">{result?.buyer?.issues.join(", ") || "unknown"}</span>}
              {result?.buyer?.mandateHash && <span className="muted"> · mandate {short(result.buyer.mandateHash, 8)}</span>}
            </dd>
            <dt>Payment</dt>
            <dd>
              <a href={NETWORK.explorer(r.txHash)} target="_blank" rel="noreferrer">
                {short(r.txHash, 12)}
              </a>{" "}
              <span className="muted">memo signet:{short(r.orderHash, 8)}</span>
            </dd>
            <dt>Anchor</dt>
            <dd>
              <a href={NETWORK.explorer(proof!.anchor.txHash)} target="_blank" rel="noreferrer">
                {short(proof!.anchor.txHash, 12)}
              </a>{" "}
              <span className="muted">
                entries {proof!.anchor.from}–{proof!.anchor.to - 1}, root {short(proof!.anchor.root, 8)}
              </span>
            </dd>
          </dl>
          <p className="muted small">A check that cannot run counts as failed, never as passed.</p>
        </section>
      )}

      <footer className="muted small">
        Signet · proof of authorization and clearing for AI agent payments ·{" "}
        <a href="https://github.com/arome3/signet" target="_blank" rel="noreferrer">
          source
        </a>
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
