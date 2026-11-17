# Signet

**Proof of authorization, and clearing, for AI agents that pay. Built on Concordium.**

A Verified-by-Concordium badge proves a verified human or business stands behind an agent. It does *not*
prove the agent may spend, that the shop it pays is real, or what happens when the order goes wrong.
Signet adds those pieces, and fills four gaps the big agent-payment standards leave open:

| Gap | Left open by | Signet |
|---|---|---|
| Shared budget across verifiers | AP2 leaves the running total to each verifier | The chain is the counter: a nonce-complete spend proof any merchant checks alone |
| Spending limits | x402 has none in its core protocol | Owner-signed mandate, checked by agent and merchant; agent balance as hard cap; lock on devnet |
| The merchant proving itself to the agent | Web Bot Auth, Visa TAP, Agent Pay prove only the agent | Badge proof, signed directory with DNS binding, ZK company proof |
| Witnessed payment logs | none found | C2SP checkpoints cosigned by a witness, anchored on chain |

**An LLM can be fooled; the rails cannot.** Every payment passes three independent lines of defence:
the agent refuses outside its mandate, the merchant refuses without proof, and the chain refuses what the
balance (or lock) forbids. Then clearing settles what happens if the order still goes wrong.

## What it does

- **Mandate as a revocable credential (CIS-4).** The owner signs limits (per payment, per day, hard cap,
  categories, verified businesses only) and registers the mandate as a CIS-4 credential in their own
  registry (Concordium's template module, no Rust). Merchants read its status on chain before every
  settlement and require a holder-key signature on each order. **Stop** = one revocation; the agent is
  refused everywhere from the next block (`npm run credential -- revoke`, reversible; `npm run testnet --
  retire agent --permanently` revokes the badge itself).
- **Owner approval in their own wallet.** Anything outside the mandate goes to the owner's Concordium
  Browser Wallet; the request is anchored (CCDVRA) and bound to the exact approval text; the merchant
  checks the ZK proof on chain and anchors the check (CCDVAA).
- **Verify & Pay.** Age proofs bound to one order and to the owner; the agent refuses requests that ask
  for more than the age range.
- **Proven merchants.** Badge proof per session and order, signed directory (brand, domain via DNS TXT,
  endpoint, listed prices), and a ZK company proof (legal name, country) from Global FinReg.
- **Shared budget counter.** With `spendFrom` in the mandate, each payment carries the hashes of every
  transaction the agent's account sent; the merchant recounts them against the account nonce, so two shops
  that never talk enforce one daily limit.
- **Signed requests (RFC 9421, Web Bot Auth profile).** `/pay` requests, x402 payment included, are signed
  with the credential's holder key (plus a Visa TAP `agent-payer-auth` signature); the merchant resolves the
  key from chain, not from a URL. Offers and receipts are signed too (x402 `offer-receipt`), with the signing
  key authorised by the merchant's DNS.
- **Payments.** x402 `exact` on Concordium (`@x402/concordium`): sponsored by the merchant, so the agent
  holds no CCD for fees; a `signet:<orderHash>` memo on every transfer; stablecoin PLTs with allow-list
  checks; `npm run allowance` keeps the agent's balance at its daily limit (the testnet hard cap).
- **Clearing.** Each offer carries a promise; after capture the merchant signs a delivery note; a shortfall
  becomes an owner-approved complaint; the merchant refunds (memo `signet-refund:<orderHash>`) or a named
  human arbiter rules. Outcomes are provisional until the appeal window passes.
- **Witnessed log.** C2SP checkpoints of the merchant's ledger, cosigned by a witness only if they extend
  the last one (`npm run witness`), anchored on chain; agents refuse a merchant that shows a forked history.
  The agent's own log is witnessed the same way.
- **Evidence pack per order.** Who authorised what, every decision with its reason, what moved, and how to
  check it, mapped to EU AI Act Art. 12, 14 and 26 (voluntary) with six-month retention. No personal data.
- **Interop.** AP2 v0.2 open-mandate export (SD-JWT; issuer = the owner's CIS-4 registry, cnf = the
  holder key) and verifier; A2A Agent Card extension `signet-mandate/v1` beside Concordium's badge extension.
- **A real agent.** A Claude agent (Claude Agent SDK) whose only tools take offer handles and quantities:
  it never writes a payee, an amount or a URL.

## Quick start (offline, about a minute)

```bash
npm install
npm test               # 321 tests, including property (fast-check) and chaos tests
npm run demo           # 9 scenarios on a local mock of Concordium
npm run demo:attacks   # "try to break it": 9 published attacks, a compromised agent, all refused
npm run app            # the app at http://127.0.0.1:4040: give Kit tasks, approve on the page, Stop, evidence
```

`npm run demo`: groceries (paid); wine with an age proof (paid); champagne over limits, owner approves in
her wallet (paid); cigarettes (blocked); impostor FreshMart (refused); teen-owned agent buying wine
(refused); anonymous script (403); short delivery, owner complains, merchant refunds; owner presses Stop
(refused). Ledgers are anchored, the merchant's log is witnessed, receipts are verified, and an evidence
pack is written per order to `out/evidence/`.

`npm run demo:attacks` replays ranking and cart injections (Whispers of Wealth, arXiv 2601.22569),
"system override" and fake sellers (Magentic Marketplace, arXiv 2510.25779), a payee swap, price
inflation, a clone shop, a phishing invoice, a replay and a runaway loop, with an agent that obeys every
injection. Each is refused by the defence it targets. `--claude` runs the same world with the real model
(needs `ANTHROPIC_API_KEY`); `npm run agent -- "<task>"` runs any task.

## Run on Concordium testnet

1. Create identities and accounts in the Concordium Wallet (testnet): owner and agent (Concordium testnet IP),
   merchant (Global FinReg). Export keys to `keys/` and fill `.env` from `.env.example`.
2. `npm run testnet -- card|register|wallet|pin` for both badges (the owner owns the agent's badge).
3. Kill switch: `npm run credential -- init`, `npm run credential -- holder`, set `CREDENTIAL_REGISTRY`.
4. `SIGNET_SPEND_PROOF=1 npm run mandate:sign`, `npm run testnet -- publish-mandate`, `npm run credential -- register`.
5. DNS TXT `_signet.<domain>` = `signet-account=<merchant account>`, then `npm run directory:build`.
6. Optional: `npm run witness`, `npm run allowance -- top-up`, `npm run ap2 -- export`, `npm run company:prove`.
7. `npm run testnet -- check`, then `OWNER_APPROVAL=wallet npm run demo:live`; `npm run evidence -- all`.

Signet trusts badges only from the official registry instance (testnet `<12802,0>`, mainnet `<10082,0>`).

## Layout

```
src/core        mandate, credential (CIS-4), spend proof, consent, proofs, clearing, ledger, receipts,
                directory, RFC 9421 signatures, C2SP log + witness, AP2/SD-JWT, A2A extension, evidence
src/buyer       SignetBuyer: check merchant + log -> mandate + credential -> approval -> prove -> sign -> pay
src/seller      merchant: quote with promise, check everything, settle, deliver, complaints, rulings, log
src/agent       Claude agent (Agent SDK) and its toolbox (handles only)
src/concordium  live adapters: registry, x402 rail, anchors, Verify & Access, CIS-4 reader, spend reader
src/witness     C2SP witness server
src/owner       owner approval page for the Browser Wallet
src/mock        offline Concordium stand-in (registry, CIS-4, PLT, sponsored tx, nonces, RegisterData)
scripts         testnet setup, credential, allowance, ap2, evidence, company proof, agent
demo            offline scenarios, attack scene, testnet runner
docs            threat model, standards mapping (interop.md), path to production (production.md)
```

Status (16 Nov 2026): everything above is built and tested offline against the mock chain. On testnet so
far: badges, mandate publication, and a sponsored payment with an order memo. The wallet approval, CIS-4
registry, spend proof, witness and refunds are wired for testnet but have not been run there yet.
Protocol-level locks exist only on devnet (simple locks reach testnet in January 2027).
