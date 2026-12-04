# Signet threat model

Signet assumes the agent's language model can be fooled. Each threat below names the defence that stops
it and the test that fails if that defence is removed. Checks fail closed: a check that cannot run is a no.

**Assets:** the owner's funds; the owner's personal data; the merchant's goods; the integrity of both logs.

**Trust assumptions:** Concordium consensus and the identity providers are honest; the owner's wallet is
not compromised; at least one of the merchant and the witness is honest about the merchant's log.

| Threat | Attacker | Defence | Tests |
|---|---|---|---|
| Prompt injection changes payee or amount | page or email text | Tools take offer handles only; payee and price come from the signed offer and directory; the merchant re-checks | `attacks.test.ts` (1-7), `security.test.ts` |
| Fake, cloned or look-alike shop | phisher | Badge proof per order, Agent Card hash, signed directory with DNS binding, company proof | `attacks.test.ts` (2, 5, 6), `directory.test.ts`, `wallet-proofs.test.ts` |
| Price swap after listing | merchant | Listed price vs asked price; approval bound to order and text hash | `attacks.test.ts` (3), `directory.test.ts` |
| Smuggled items | page text | Owner approves the exact cart | `attacks.test.ts` (4) |
| Replay of payment, approval, request | anyone on the wire | Single-use orders and payments, session-bound challenges, order memo, RFC 9421 nonces | `replay.test.ts`, `attacks.test.ts` (8), `httpsig.test.ts` |
| Runaway spending | broken or hijacked loop | Daily limit, owner approval, agent balance as hard cap | `attacks.test.ts` (9), `allowance.test.ts` |
| Understating spend to a second merchant | agent | Spend proof recounted against the account nonce | `spendproof.test.ts` |
| Agent keeps paying after owner says stop | compromised runtime | CIS-4 credential revoked; every merchant reads status on chain | `credential.test.ts` |
| Request forged as the agent | impersonator | RFC 9421 signature by the active credential's holder key | `httpsig.test.ts` |
| Merchant over-asks personal data | merchant | Agent refuses proof requests beyond the age range | `wallet-proofs.test.ts` |
| Wrong or short delivery | merchant | Promise in the order hash, signed delivery note, owner-approved complaint, refund or arbiter ruling | `clearing.test.ts` |
| Payment approval reused as complaint | agent | Complaint approval bound to the complaint's own hash | `clearing.test.ts` |
| Log rewritten or split view | merchant | Witness cosigns only consistent checkpoints; agents check consistency; anchors | `witness.test.ts` |
| Runaway loop of small payments | broken or hijacked loop | Velocity limit (payments per hour), counted by merchants from chain | `velocity.test.ts` |
| Sub-agent given more than its parent holds | delegating agent | Each link must narrow every limit, category, merchant list, expiry and depth; owner must opt in (`maxDelegationDepth`) | `delegation.test.ts` |
| Forged delegation link | anyone | Each link signed by the delegator's badge account; parent hash chains links to the owner's mandate | `delegation.test.ts` |
| Sub-agents splitting the owner's budget | sub-agents | One budget: every account of the chain counted from chain; each level's limits cover its whole sub-tree; funding transfers inside the chain not double counted | `delegation.test.ts` |
| Sub-agent lying to itself about spending | compromised runtime | Merchants count ancestors' spending from chain themselves | `delegation.test.ts` |
| Sub-agents surviving Stop | sub-agents | Merchants check the root credential on every delegated payment | `delegation.test.ts` |
| One director approving what needs two | agent or a director | Approval matrix: merchants count distinct, verified directors' approvals for the amount's tier | `company.test.ts` |
| Purchase split to stay under an approval threshold | agent | Split-purchase window: payments added up from chain, across suppliers | `company.test.ts` |
| Merchant ignores a ruling against it | merchant | Refund bond: the paid amount locked for the buyer, payable only by the arbiter until appeals end (devnet locks) | `bond.test.ts` |
| Merchant takes the money and under-delivers | merchant | Pay on delivery: the agent pays with a lock only the merchant can be paid from and captures the price of what the merchant's own signed note says arrived; the rest is released back at once. The agent cannot void the hold early (no release or cancel), and if it stalls the arbiter pays the merchant from it. The hold counts against the budget when funded, the capture is not counted twice | `hold.test.ts` |
| A price argued in free text, or an agent that takes the first offer | merchant, injected content | Negotiation in code: at most 3 rounds of counters signed by the buyer's account, bound to the quote's order hash, session and round; the merchant answers with an ask or a new signed offer; an agreed price is an explicit discount in the order hash (listed prices unchanged, every check still applies); the agent never pays more than the first offer; the replaced quote can no longer be paid | `negotiation.test.ts` |
| Compromised agent pays two merchants at once on one spend proof (each fits the budget alone) | agent | Every payment must be the payer's next transaction after all those its spend proof counts (account nonce = spendFrom.nonce + proof length). Two payments on one proof share a nonce, so the chain finalizes one; one signed further ahead cannot be covered by a proof (refused). Found by the model-based check, 18 Nov 2026 | `model.test.ts` (F2) |
| External agent pays on Base: forged payee, replayed payment, overspend, Stop bypass | agent | The Base payee must be the address in the merchant's signed listing; the payer must be the CIS-8-bound key; the EIP-3009 nonce names the order (the token contract refuses a second payment for it); the daily limit is counted from Base's Transfer logs; revoking the CIS-8 binding on Concordium stops Base payments. **Limit:** EVM authorizations carry no account nonce, so two Base merchants checking at the same instant could both pass the budget check (bounded by the per-payment limit); the Concordium rail does not have this gap | `base-agent.test.ts` |
| Root agent pays after its sub-agents spent (they were not counted); or two accounts of one delegation tree pay at once | agent | Reservation: a delegation is a RegisterData transaction of the delegating account (found in its nonce-complete spend proof, so it cannot be hidden); its daily slice is set aside from the delegator's budget from that point, valid only if it still fits there; each check reads only the payer's own account. Found by the model-based check (F1); TLC shows counting actual spending across the tree is unsafe under concurrency and reservation + nonce-bound payments is safe (412,352 states) | `delegation.test.ts`, `model.test.ts`, `formal/` |
| Token rules bypassed | anyone | Allow list, deny list and pause checked before signing and settling | `allowance.test.ts` |
| Parser abuse (huge or deep input) | anyone | Caps on headers, requests, notes, SD-JWT, proofs | `security.test.ts`, `wallet-proofs.test.ts`, `spendproof.test.ts` |
| Merchant crash mid-settlement | operator | State written before replying; in-flight orders never paid twice | `persistence.test.ts` |
| Node outage | network | Reads retried; checks fail closed; sends never retried blindly | `retry.test.ts` |

## Residual risks

- **Stolen agent keys:** loss is bounded by the agent account's balance on testnet (the allowance); a
  protocol-level lock (devnet now, testnet in January 2027) limits recipients as well.
- **Merchant and witness colluding:** a split view could go undetected until the anchors are compared;
  more independent witnesses reduce this.
- **Within-mandate mistakes:** an agent can buy the wrong thing within its limits; clearing gives a
  refund path but not insurance.
- **Wallet compromise:** an attacker with the owner's wallet can approve anything; out of scope.
