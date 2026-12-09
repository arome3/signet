import "./shims/buffer-global.js"; // first: later imports use Buffer as they load
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { ReceiptProof } from "../../src/core/protocol.js";
import { DISPUTE_CHECK_LABELS, type DisputeFile, type DisputeVerification } from "../../src/core/dispute.js";
import { formatAmount } from "../../src/core/mandate.js";
import { isTrustBundle, TRUST_LABELS, type TrustCard, type TrustSection } from "../../src/core/trustcard.js";
import { changeOneByte } from "./tamper.js";
import { fetchTrustBundle, NETWORK, verifyDisputeInBrowser, verifyInBrowser, verifyTrustInBrowser, type VerifyResult } from "./verify.js";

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

/** Failures that mean "this browser cannot decide", not "the record is wrong". */
const NOT_HERE: Record<string, string> = {
  approval_unverifiable: "Wallet approvals are checked in Node (npm test, or the merchant's own check); a browser has no presentation checker.",
  arbiter_not_trusted: "A ruling counts only for an arbiter you trust; this page trusts none.",
};
const notHere = (detail?: string) => Object.keys(NOT_HERE).find((k) => detail?.startsWith(k));

const AUTHORISED: Record<DisputeVerification["findings"]["authorised"], string> = {
  within_mandate: "Inside the owner's mandate; no approval needed",
  owner_approved: "Outside the mandate's limits, approved by the owner",
  not_shown: "Not shown by this file",
};
const DELIVERY: Record<DisputeVerification["findings"]["delivery"], string> = {
  in_full: "Delivered in full (merchant's signed note)",
  short: "Short delivery (merchant's signed note)",
  not_shown: "Not shown by this file",
};

function short(s?: string, n = 10) {
  return s ? (s.length > 2 * n ? `${s.slice(0, n)}…${s.slice(-6)}` : s) : "–";
}

type Parsed = { kind: "receipt"; proof: ReceiptProof } | { kind: "dispute"; file: DisputeFile } | { kind: "trust"; bundle: unknown };

function parse(json: string): Parsed {
  const v = JSON.parse(json) as Record<string, unknown>;
  if (v?.kind === "signet-dispute-file") return { kind: "dispute", file: v as unknown as DisputeFile };
  if (isTrustBundle(v)) return { kind: "trust", bundle: v };
  if (v?.receipt && v?.entry && v?.anchor) return { kind: "receipt", proof: v as unknown as ReceiptProof };
  throw new Error("not a Signet receipt proof (receipt, entry, anchor, path) or dispute file (kind: signet-dispute-file)");
}

function App() {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<VerifyResult>();
  const [proof, setProof] = useState<ReceiptProof>();
  const [dispute, setDispute] = useState<{ file: DisputeFile; v: DisputeVerification }>();
  const [trust, setTrust] = useState<{ card: TrustCard; from?: string }>();
  const [changed, setChanged] = useState<{ original: string; what: string }>();

  const run = async (json: string, expectHash?: string, from?: string) => {
    setError(undefined);
    setResult(undefined);
    setDispute(undefined);
    setTrust(undefined);
    let p: Parsed;
    try {
      p = parse(json);
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    setBusy(true);
    try {
      if (p.kind === "receipt") {
        setProof(p.proof);
        setResult(await verifyInBrowser(p.proof));
      } else if (p.kind === "trust") {
        setTrust({ card: await verifyTrustInBrowser(p.bundle, expectHash), from });
      } else {
        setDispute({ file: p.file, v: await verifyDisputeInBrowser(p.file) });
      }
    } catch (e) {
      setError(`Could not reach Concordium: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  const tamper = async () => {
    const c = changeOneByte(text);
    if (!c) return setError("Nothing to change here: load a receipt or a dispute file first.");
    setChanged({ original: text, what: c.what });
    setText(c.text);
    await run(c.text);
  };
  const putBack = async () => {
    if (!changed) return;
    const t = changed.original;
    setChanged(undefined);
    setText(t);
    await run(t);
  };

  const load = async (url: string) => {
    setChanged(undefined);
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

  const upload = async (f: File | undefined) => {
    if (!f) return;
    setChanged(undefined);
    if (f.size > 4 * 1024 * 1024) return setError("That file is over 4 MB; a dispute file is much smaller.");
    const t = await f.text();
    setText(t);
    await run(t);
  };

  // signet.arnen.ai/r/<receipt-hash>?m=<merchant origin>: the receipt's trust card, from its merchant.
  const openLink = async (hash: string, merchant?: string) => {
    setChanged(undefined);
    setBusy(true);
    setError(undefined);
    try {
      const { bundle, from } = await fetchTrustBundle(hash, merchant);
      const t = JSON.stringify(bundle, null, 2);
      setText(t);
      await run(t, hash, from);
    } catch (e) {
      setError(`Could not fetch the trust card for ${hash.slice(0, 12)}…: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const link = /^\/r\/([0-9a-fA-F]{64})\/?$/.exec(location.pathname);
    if (link) return void openLink(link[1].toLowerCase(), q.get("m") ?? undefined);
    const u = q.get("r");
    if (u && /^https:\/\//.test(u)) void load(u);
  }, []);

  const v = result?.verification;
  const r = proof?.receipt;
  return (
    <main>
      <header>
        <p className="eyebrow">Signet · public verifier · Concordium {NETWORK.name}</p>
        <h1>Check a receipt or a dispute file against the chain</h1>
        <p className="lead">
          Paste a Signet receipt proof, or a dispute file exported from an owner page or a merchant. Your browser checks it against Concordium directly over
          gRPC-web: signatures, the owner's mandate on the agent's badge, the logs, the anchors, the payment and any refund. No Signet server is involved, so
          there is no one to trust but the chain.
        </p>
      </header>

      <section className="input">
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder='{"v":1,"receipt":{…},"entry":{…},"anchor":{…},"path":[…]}  or  {"kind":"signet-dispute-file",…}' spellCheck={false} aria-label="Receipt proof or dispute file JSON" />
        <div className="row">
          <button className="primary" disabled={busy || !text.trim()} onClick={() => run(text)}>
            {busy ? "Checking…" : "Verify"}
          </button>
          <label className="upload">
            or upload a file
            <input type="file" accept="application/json,.json" disabled={busy} onChange={(e) => void upload(e.target.files?.[0])} />
          </label>
          {(result || dispute || trust) && !changed && (
            <button className="ghost" disabled={busy} onClick={() => void tamper()} title="Edit one character of this record and check it again">
              Change one byte
            </button>
          )}
          <span className="muted">· real testnet receipts:</span>
          {SAMPLES.map((id) => (
            <button key={id} className="ghost" disabled={busy} onClick={() => load(`/samples/${id}.json`)}>
              {id}
            </button>
          ))}
        </div>
        <p className="muted small">
          No sample dispute file here: the ones the offline demo exports are signed by mock accounts and anchored on a mock chain, so against testnet they
          would fail every chain check. Export one from a testnet owner page (each order's "Dispute file") to check it here.
        </p>
        {changed && (
          <p className="tampered" aria-live="polite">
            <span>
              Changed one character: {changed.what}. The checks below that depend on it now fail, so an edited record cannot pass for the real one.
            </span>
            <button className="ghost" disabled={busy} onClick={() => void putBack()}>
              Put it back
            </button>
          </p>
        )}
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

      {dispute && <DisputeCard file={dispute.file} v={dispute.v} />}
      {trust && <TrustCardView card={trust.card} from={trust.from} />}

      <footer className="muted small">
        Signet · proof of authorization and clearing for AI agent payments ·{" "}
        <a href="https://github.com/arome3/signet" target="_blank" rel="noreferrer">
          source
        </a>
      </footer>
    </main>
  );
}

const SECTIONS: { key: TrustSection; title: string }[] = [
  { key: "receipt", title: "Receipt and payment" },
  { key: "log", title: "Witnessed log" },
  { key: "authority", title: "Who authorised it" },
  { key: "clearing", title: "After payment" },
];
const STEP: Record<TrustCard["clearing"][number]["step"], string> = {
  paid: "Paid",
  held: "Held (pay on delivery)",
  delivered: "Delivered (merchant's signed note)",
  captured: "Captured from the hold",
  released: "Rest released to the payer",
  disputed: "Complaint filed",
  refunded: "Refunded",
  rejected: "Complaint rejected",
};

function TrustCardView({ card, from }: { card: TrustCard; from?: string }) {
  const tx = (h?: string) =>
    h ? (
      <a href={NETWORK.explorer(h)} target="_blank" rel="noreferrer">
        {short(h, 10)}
      </a>
    ) : null;
  const failedCount = card.checks.filter((c) => !c.ok).length;
  return (
    <section className={`card ${card.ok ? "good" : "bad"}`} aria-live="polite">
      <div className="verdict">
        <span className="badge">{card.ok ? "Every check passed" : `${failedCount} of ${card.checks.length} checks not passed`}</span>
        <span className="muted">
          trust card for receipt {short(card.receiptHash, 10)}
          {from ? ` · material from ${from}` : ""}
        </span>
      </div>
      {card.credential && (
        <p className="muted small">
          Mandate credential: {card.credential.atPayment ?? "unknown"} when the agent paid{card.credential.now && card.credential.now !== card.credential.atPayment ? `, ${card.credential.now} now` : ""}.
          {card.finality ? ` Outcome ${card.finality}.` : ""}
        </p>
      )}
      {SECTIONS.map(({ key, title }) => {
        const rows = card.checks.filter((c) => c.section === key);
        if (!rows.length && key !== "clearing") return null;
        return (
          <div key={key}>
            <h2>{title}</h2>
            {key === "clearing" && (
              <ol className="checks">
                {card.clearing.map((st, i) => (
                  <li key={i} className={st.status === "checked" ? "ok" : st.status === "failed" ? "fail" : "warn"}>
                    <span className="mark" aria-hidden>
                      {st.status === "checked" ? "✓" : st.status === "failed" ? "✕" : "·"}
                    </span>
                    <span className="grow">
                      {STEP[st.step]} {st.at && <span className="muted">· {st.at}</span>} {tx(st.tx)}
                    </span>
                    <span className={`pill${st.status === "checked" ? "" : st.status === "failed" ? " bad" : " warn"}`}>{st.status === "shown" ? "shown, nothing to check" : st.status}</span>
                  </li>
                ))}
              </ol>
            )}
            {rows.length > 0 && (
              <ul className="checks">
                {rows.map((c) => (
                  <li key={c.check} className={c.ok ? "ok" : "fail"}>
                    <span className="mark" aria-hidden>
                      {c.ok ? "✓" : "✕"}
                    </span>
                    <span className="grow">
                      {TRUST_LABELS[c.check] ?? c.check} {c.tx && tx(c.tx)}
                      {c.detail && <code className="detail">{c.detail}</code>}
                    </span>
                    <span className={`pill${c.ok ? "" : " bad"}`}>{c.ok ? "passed" : "failed"}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {NETWORK.witnessVkeys.length === 0 && <p className="note">This copy of the verifier pins no witness key, so no checkpoint counts as witnessed here.</p>}
      <p className="muted small">The merchant only supplies the material; your browser checked it against Concordium and the keys pinned in this page. A check that cannot run counts as failed, never as passed.</p>
    </section>
  );
}

function DisputeCard({ file, v }: { file: DisputeFile; v: DisputeVerification }) {
  const f = v.findings;
  const order = file.offer?.order;
  const pending = v.checks.filter((c) => !c.ok && notHere(c.detail));
  const tx = (h?: string) =>
    h ? (
      <a href={NETWORK.explorer(h)} target="_blank" rel="noreferrer">
        {short(h, 12)}
      </a>
    ) : (
      "–"
    );
  return (
    <section className={`card ${v.ok ? "good" : "bad"}`} aria-live="polite">
      <div className="verdict">
        <span className="badge">{v.ok ? "Every check passed" : `${v.checks.filter((c) => !c.ok).length} of ${v.checks.length} checks not passed`}</span>
        {order && <strong>{formatAmount(order.total, 6, order.asset)}</strong>}
        <span className="muted">
          dispute file for order {file.orderId}, exported by the {file.exporter?.side}
        </span>
      </div>

      <h2>What the checked records say</h2>
      <dl>
        <dt>Authorised</dt>
        <dd>{AUTHORISED[f.authorised]}</dd>
        <dt>Paid</dt>
        <dd>{f.paid ? <>{formatAmount(f.paid.amount, 6, f.paid.asset)} in {tx(f.paid.txHash)}</> : "Not shown on chain"}</dd>
        <dt>Delivered</dt>
        <dd>
          {DELIVERY[f.delivery]}
          {f.failed.length > 0 && <span className="muted"> · {f.failed.join(", ")}{f.shortfallValue && order ? ` (${formatAmount(f.shortfallValue, 6, order.asset)})` : ""}</span>}
        </dd>
        <dt>Outcome</dt>
        <dd>
          {f.outcome === "none" ? "No complaint" : f.outcome === "disputed" ? "Complaint open" : f.outcome === "rejected" ? "Complaint rejected" : "Refunded"}
          {f.refund && order && <> · {formatAmount(f.refund.amount, 6, order.asset)} by the {f.refund.by} in {tx(f.refund.tx)}</>}
          {f.finality && <span className="muted"> · {f.finality}</span>}
        </dd>
        <dt>Agent</dt>
        <dd>
          <code>{short(file.parties?.agent, 12)}</code> <span className="muted">owner {short(file.parties?.owner, 8)}</span>
        </dd>
        <dt>Merchant</dt>
        <dd>
          <code>{short(file.parties?.merchant, 12)}</code>
        </dd>
      </dl>

      <h2>Checks</h2>
      <ul className="checks">
        {v.checks.map((c) => {
          const here = !c.ok && notHere(c.detail);
          return (
            <li key={c.check} className={c.ok ? "ok" : here ? "warn" : "fail"}>
              <span className="mark" aria-hidden>
                {c.ok ? "✓" : here ? "?" : "✕"}
              </span>
              <span className="grow">
                {DISPUTE_CHECK_LABELS[c.check] ?? c.check}
                {c.detail && <code className="detail">{c.detail}</code>}
              </span>
              <span className={`pill${c.ok ? "" : here ? " warn" : " bad"}`}>{c.ok ? "passed" : here ? "not checkable here" : "failed"}</span>
            </li>
          );
        })}
      </ul>
      {pending.length > 0 && (
        <p className="note">
          {[...new Set(pending.map((c) => NOT_HERE[notHere(c.detail)!]))].join(" ")} These count as not passed: a check that cannot run never passes.
        </p>
      )}
      <p className="muted small">The findings above hold only as far as the checks pass. A check that cannot run counts as failed, never as passed.</p>
    </section>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
