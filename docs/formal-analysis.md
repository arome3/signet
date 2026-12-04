# Signet against "A Formal Analysis of Agent Payment Protocols"

Jiang, Yu, Chang, Jangid, Niu, Wang, Zhang, arXiv 2609.00060 (30 Aug 2026). Tamarin models of x402, MPP, AP2
and ACP under a Dolev-Yao attacker, with an agent that is not trusted to keep the user's intent. 18 security
properties (P1-P18), 40 new findings, 46 known or calibration cases. The findings are model-relative and
are not shown to be production vulnerabilities.

Signet runs x402 `exact` on Concordium and issues AP2 v0.2 mandates. The rows below say how Signet meets
each finding that applies to it, and point to the test that checks it. Signet's own formal work:
`formal/SignetPayment.spthy` (Tamarin, the same tool and attacker model as the paper) for the payment
messages, `formal/Signet.tla` (TLC) for the shared budget under concurrency, and model-based tests of the
real code (`test/model.test.ts`).

| Tamarin lemma (`npm run formal:protocol`) | Paper property | Result |
|---|---|---|
| agent_pays_only_real_offers | P18, x402-01 | verified; falsified when the agent skips the merchant's proof |
| merchant_settles_only_agent_commitments (injective agreement) | P1, P3, P18 | verified |
| stolen_account_key_alone_is_not_enough | P11 | verified (the attacker also needs the holder key or the owner's key) |
| no_replay | P3 | verified; falsified when quotes stay open after settling |
| settles_only_under_owners_mandate | P2, P7 | verified |

## Findings that apply to Signet

| Finding (paper) | Property | Signet | Checked by |
|---|---|---|---|
| x402-01: a synthetic 402 with attacker-chosen amount, asset, network, payTo reaches payload creation | P18 | The agent pays only an offer the merchant signed with its badge for this session and order hash, listed in the signed directory at the listed price, with payTo bound to the badge's account and the order memo. Nothing from an unauthenticated 402 is payable | `attacks.test.ts` (payee swap, price inflation, clone shop), `offerreceipt.test.ts` |
| x402-02: the payment does not bind the resource | P1 | Every transfer carries `signet:<orderHash>` as its on-chain memo; agent, merchant and the public verifier require it | `memo.test.ts` |
| x402-04: delivery before a failed settlement | P4, P6 | The merchant delivers (receipt, delivery note, content) only after the facilitator reports a finalized settlement | `clearing.test.ts`, `agent-commerce.test.ts` |
| x402-06/07, -21/22: allowance and duplicate-settlement races | P3, P8 | Orders are single-use (claimed before the first await, persisted), payment payloads are single-use, and every payment must be the payer's next nonce after the transactions its spend proof counts, so concurrent payments cannot both pass one budget check | `replay.test.ts`, `persistence.test.ts`, `model.test.ts` (F2), `formal/` |
| x402-09: service delivered, the later claim fails | P4 | Settled before delivery; pay on delivery reserves the full amount in a lock only the merchant can be paid from before anything is delivered (the paper's fix: reserve before delivery) | `hold.test.ts` |
| x402-10, -13: idempotency id unbound; nonce tracking only recommended | P3 | Session-bound challenges (nonce, session, audience, order hash), single-use orders and payments, request-signature nonces kept until expiry | `replay.test.ts`, `httpsig.test.ts` |
| x402-20: a leaked payment credential settled by someone else | P11, P18 | The payer must be the account that proved the badge, plus a holder-key proof bound to audience, order and session, plus an RFC 9421 signature over the request | `attacks.test.ts`, `httpsig.test.ts` |
| x402-27: mempool status treated as final | P5 | The facilitator runs with `requireFinalization: true`; spend proofs and receipts read only finalized transactions; a committed-not-final transaction is not seen | `live-chaos.test.ts` |
| x402-28: conflicting text and structured MCP challenges | P9 | Signet's MCP and Claude tools take offer handles and quantities only; the payment is built from the merchant-signed offer, never from tool text | `attacks.test.ts`, `mcp.test.ts` |
| MPP-07, -14: payment accepted, response or delivery lost, a retry pays again | P3, P4 | An unknown outcome keeps the agent's spend hold and the order stays in flight on the merchant: it is never paid twice; clearing records survive restarts | `chaos.test.ts`, `persistence.test.ts` |
| AP2-02: the payment mandate verified without the final checkout binding | P1 | The closed mandate must name the exact order being paid (`transaction_id` = order hash), plus audience, per-order nonce, payee and amount (added after this review) | `ap2.test.ts`, `ap2-payments.test.ts` |
| AP2-03: no consume-once | P3 | The closed mandate is bound to the per-order challenge nonce of a single-use order | `ap2-payments.test.ts` |
| AP2-07, -14: budget and recurrence checks | P8 | AP2 leaves the running total open; Signet computes it from chain (spend proof) and checks the budget constraint with it, across merchants and sub-agents | `ap2.test.ts`, `delegation.test.ts`, `formal/` |
| AP2-11: cnf / sd_hash binding skipped | P11 | The key-binding JWT is verified with the open mandate's `cnf` key (the CIS-4 holder key) and its `sd_hash` must match the presented credential | `ap2.test.ts` |
| AP2-17: empty ids make payee matching fall back to display fields | P18 | A payee needs a non-empty id; the merchant also requires it to equal its own badge (hardened after this review) | `ap2.test.ts` |
| ACP-18: mutating requests need not bind body, method, path, freshness | P18 | `/pay` is signed with RFC 9421 over method, authority, path, the payment header and a content digest, with created/expires and a nonce | `httpsig.test.ts` |

## The 18 properties

| Property | Signet |
|---|---|
| P1 Complete terms binding | Order hash covers lines, prices, promise (delivery, refund, appeal, arbiter, bond or hold); memo, receipt, AP2 and hold metadata all name it |
| P2 Authorization completeness | Mandate (signed, on-chain hash, CIS-4 status) checked by agent and merchant; anything outside it needs an owner (or director quorum) approval proven in the wallet |
| P3 Single payment, single effect | Single-use orders and payloads, nonce-bound payments, restart-safe state |
| P4 Pay, service, compensation correspondence | Signed delivery notes; refunds, arbiter rulings, refund bonds, pay on delivery |
| P5 Settlement and finality soundness | Finalized only (facilitator, spend proofs, receipts) |
| P6 Failure atomicity or compensation | Unknown outcomes held, never retried blindly; a merchant that cannot refund leaves the complaint to the arbiter and the bond |
| P7 Subject and entitlement consistency | Badge owner = mandate owner; payer = badge account; external keys bound to the owner in CIS-8 |
| P8 Budget and metering conservation | Chain-counted spend, reservation for sub-agents, nonce-bound payments; TLC-checked |
| P9 Canonical transport semantics | Handles only at the model boundary; the signed offer is the single source of terms |
| P10 Discovery-runtime consistency | Signed directory (brand, DNS-bound domain, endpoint, listed prices) checked at payment time |
| P11 Credential and capability containment | Holder key per credential; delegation links only narrow; AP2 cnf binding |
| P12 Downgrade safety | The payment scheme must be the one the signed offer promised (`payment_scheme_not_promised`); unknown AP2 constraints fail. x402 version negotiation itself is not hardened beyond the library |
| P13 Availability, backpressure, cost-DoS | Partial: the merchant sponsors fees only after every check passes; gRPC deadlines and bounded retries; no rate limiting beyond the mandate's velocity limit |
| P14 Agent intent preservation | The owner's limits, categories and approvals bind the agent; prompt injections are refused by the rails (9 published attacks) |
| P15 Tool invocation accountability | Every tool call and refusal is a ledger entry; evidence pack and signed dispute file per order |
| P16 Sensitive artifact disclosure | Public ledger entries carry no personal data; private records are committed with a random nonce (erasable); AP2 discloses only the payee being paid |
| P17 Credential lifecycle, revocation, recovery | CIS-4 Stop and Resume (from the owner's wallet), permanent badge retirement, CIS-8 key revocation checked per payment |
| P18 Actor, endpoint and key authenticity | Both sides prove their badges per session; keys resolved from chain; Web Bot Auth key directory |
