# Signet

**One budget, enforced everywhere, by shops that never talk. Built on Concordium.**

An owner gives an AI agent a spending limit. The agent then pays many merchants, and hires other agents
that pay more. Today no one can enforce that limit: each merchant sees only its own sales, AP2 leaves the
running total to each verifier, and x402 has no limits at all. Signet makes the chain the counter. Every
payment carries a proof of everything the agent has spent, which each merchant checks alone against
Concordium, and must be the agent's next transaction, so shops that never talk to each other enforce one
limit across the agent and all its sub-agents. The design is model-checked (TLA+, 412,352 states), the
payment protocol is proved against a network attacker (Tamarin), and model-based tests of the real code
found two real budget flaws in an earlier design, now fixed. A Verified-by-Concordium badge says a real person stands behind the agent; Signet says how much
it may spend, at which verified shops, and what happens when the order goes wrong.

**For judges, in two minutes:**
- **Watch the demo** (3 minutes): [youtu.be/-j9YnPiAzHs](https://youtu.be/-j9YnPiAzHs)
- **Verify a real payment** at [signet.arnen.ai](https://signet.arnen.ai): pick a sample, then change one byte and watch it fail.
- **Watch the agent live** at [owner.arnen.ai](https://owner.arnen.ai): signed out, it shows Moss's checks read from the chain.
- **One transaction to open**: Claude Code asked Moss over MCP and Moss paid FreshMart 2.50 EUDemo, with the order hash in the memo
  ([transaction](https://ccdexplorer.io/testnet/transaction/a3a46aa376873f9f379b7f97e88e185ca330f3b5974d4e4436ec2ee0fdf59ff9)).
- **One command, offline**: `npm install && npm run demo` runs the scenarios on a mock chain.
- **Names**: Moss is the shopping agent, the only one that pays; other apps ask it. In the code it is still called `kit`.

**Try it, no wallet needed:**
- **[signet.arnen.ai](https://signet.arnen.ai)**: the public verifier. It runs in your browser and reads
  Concordium testnet directly. Click a sample to verify a real payment, or change one byte and watch it fail.
- **[owner.arnen.ai](https://owner.arnen.ai)**: the page of Moss, the shopping agent. Signed out, it shows
  Moss's live checks, read from the chain: badge active, the owner's signed rules on the badge, the Stop
  switch, and the last payment. Signing in needs the owner's wallet.
- **An outside check**: Lavra, another team's badge checker, passes both badges:
  [Moss](https://lavra.ajkadri.dev/check/1060) and [FreshMart](https://lavra.ajkadri.dev/check/1182).

| Gap | Left open by | Signet |
|---|---|---|
| **One budget across merchants that never talk** | AP2 leaves the running total to each verifier; card spending rules apply per card program | The chain is the counter: a nonce-complete spend proof any merchant checks alone, and every payment bound to the payer's next nonce; model-checked |
| **Budgets for agents that hire agents** | IETF delegation drafts narrow scopes, not money | Delegation by reservation: a sub-agent's slice is set aside on chain; model-checked |
| Spending limits | x402 has none in its core protocol | Owner-signed mandate, checked by agent and merchant; Protocol-Level Locks on devnet |
| The merchant proving itself to the agent | Web Bot Auth, Visa TAP, Agent Pay prove only the agent | Badge proof, signed directory with DNS binding, ZK company proof |
| What happens after payment | x402 `exact` and AP2 stop at settlement | Clearing: signed delivery notes, refunds, a named arbiter, refund bonds, and pay on delivery as x402 `auth-capture` bound to Concordium locks |
| Witnessed payment logs | none found | C2SP checkpoints cosigned by a witness, anchored on chain |

**An LLM can be fooled; the rails cannot.** Every payment passes three independent lines of defence: the
agent refuses outside its mandate, the merchant refuses without proof, and the chain refuses what the
balance, nonce or lock forbids. Then clearing settles what happens if the order still goes wrong.

## Concordium in Signet

**Your existing agent, made accountable.** Signet wraps agents people already run; it does not replace them.
A Claude agent (Agent SDK) or any MCP client calls Signet's tools unchanged. An agent that lives on Base or
XDC keeps its Ethereum key: the key is bound to the owner's verified Concordium account (CIS-8). The agent then
pays in USDC on its own chain, while its limits and Stop stay on Concordium.

**See it on chain:** Claude bought groceries from FreshMart on 23 Nov 2026, with the agent's key held in
Concordium's own signer (ccd-signer), within the owner's limits:
[transaction](https://ccdexplorer.io/testnet/transaction/1d29353d61095dea1595ae177a90ca9a2e66fa32a7269d70a03502fda8707354)
· [agent account](https://ccdexplorer.io/testnet/account/4UYEuowPxPRBVzuHsECy4UwMxprgyTQd74B7HRuFsCYPohJEM3).
More links are in [`docs/production.md`](docs/production.md#7-explorer-links-testnet).

| Concordium component | What Signet does with it | On testnet |
|---|---|---|
| **Concordium ID** | Owner and agent hold Concordium testnet IP identities; the merchant, Arnen Technologies, is a company verified by **Global FinReg** | Live |
| **Verify & Access** | 18+ proof bound to one order (Verify & Pay); owner approvals as proofs signed in the owner's own wallet; ZK company proof (legal name, country) | Live |
| **Agent Registry and Verified by Concordium badge** | Both agent and merchant hold badges. The owner owns the agent's badge. Cards are pinned and must agree with the chain. The mandate hash is published on the badge, and the merchant's pay wallet is set with `setAgentWallet` | Live |
| **Agent Registry MCP server** | Registry reads and transaction building through the hosted MCP; Signet's own MCP server lets any agent framework use Signet | Live |
| **x402** (`@x402/concordium`) | `exact` payments carrying a `signet:<orderHash>` memo; the merchant runs its own facilitator; signed offers and receipts | Live |
| **Sponsored transactions** | The merchant sponsors each payment, so agents and owners hold no CCD for fees | Live |
| **Protocol-Level Tokens** | Payments in EUDemo, an EU stablecoin with an allow list; token rules checked before signing | Live |
| **Web3 ID (CIS-4) credential** | The mandate is a revocable credential: **Stop** is one revocation, checked by every merchant | Live |
| **CIS-8 external keys** | An agent that is an Ethereum key, bound to the owner's verified account, signs its orders under its own owner-signed mandate and pays from the account its binding names (`signet.payer`); the merchant checks the binding on chain for every payment | Live on Concordium; Base and XDC payments offline |
| **CCD Agent Kit (ccd-signer)** | The agent's key never leaves Concordium's signer, which a person unlocks | Live |
| **RegisterData anchors** | The merchant's hash-chained ledger and witnessed log checkpoints are anchored on chain | Live |
| **Protocol-Level Locks** | Pay on delivery and metered sessions: hold, capture what arrived, release the rest | Devnet dry run; testnet in Jan 2027 |

Anyone can check a receipt against the chain at [signet.arnen.ai](https://signet.arnen.ai). The route to
mainnet and real users is in [`docs/production.md`](docs/production.md).

## How people and agents use it

Nobody clicks "buy" on a Signet page. The owner's usual assistant does the shopping; Signet decides
whether it may pay, and the owner page is where the owner watches, approves and stops.

1. **The owner signs their rules once** (per payment, per day, in total, blocked categories, verified
   businesses only). The hash goes on the agent's badge on Concordium.
2. **The owner connects the apps they already use.** On the owner page, *Who can spend for you* →
   *Connect an app* gives one token per app, and *Disconnect* revokes it. Claude Code, for example:
   `claude mcp add --transport http signet https://owner.example/mcp --header "Authorization: Bearer sgn_…"`.
   Cursor or any MCP client takes the same URL and header. The app gets Signet's shopping tools
   (`find_offers`, `buy`, `check_delivery`, `my_limits`), never the agent's key, which stays in the signer.
3. **The app asks in plain words** ("buy one sourdough loaf"). The agent checks the merchant on Concordium
   and the rules, signs the payment, and the purchase shows on the owner page live, labelled with the app
   that asked. Anything over the rules waits for the owner's wallet (and a Telegram ping, if set).
4. **The merchant checks everything again before taking money** (badge, signed rules, spending so far on
   chain) and returns a signed receipt that anyone can check at the public verifier.
5. **Stop** revokes the agent on chain: every app and every shop refuses it until the owner resumes.

The owner page also has an *Ask Moss* box (the same flow, driven by Claude inside Signet) and a *Test bench*
of scenarios for trying each rule on testnet.

## Adopt in one step, speak the standards

- **Merchants**: put any existing route behind Signet with one line,
  `app.get("/forecast", signet.paywall("forecast"), handler)`. Unpaid calls get an x402 402; paid ones run
  your handler unchanged, after every Signet check.
- **Agents**: any MCP client (Claude, other frameworks) uses Signet through `npm run mcp`: buy, check a
  merchant, check a delivery, metered sessions, evidence, disputes.
- **Standards in, standards out**: mandates export as **AP2** open mandates and as **Verifiable Intent**
  credentials (Mastercard/Google, draft v0.1, ES256), with both verifiers' rules implemented; pay on delivery
  is **x402 `auth-capture`** with a written Concordium binding (`docs/x402-auth-capture-concordium.md`), and
  on EVM it goes through the official `AuthCaptureEscrow` contract, with Signet's arbiter as the operator;
  external agents pay in USDC by **x402 `exact` on Base or XDC** while their mandate and Stop stay on Concordium.

## Business model

Signet is paid by the side that gains from agent traffic, and only for what it does:
- **Clearing fee** on payments that use holds, refunds or arbitration, charged to the merchant (a merchant
  that offers pay on delivery wins orders that agents' owners would otherwise block).
- **Verified merchant listing**: a yearly fee for the signed directory entry (brand, domain, endpoint, listed
  prices, company proof, track record) that agents check before paying.
- **Arbitration**: a fee per contested complaint, paid by the side the ruling goes against.
- **Company mode**: approval matrices, sub-agent budgets and the EU AI Act evidence pack, priced per agent.
- **Marketplaces embed it**: agent marketplaces whose agents are already verified by Concordium (XDC AI
  verifies its agents with Concordium badges and settles x402 in USDC on XDC; its docs show no refund or
  dispute process, and per-transaction caps are on its roadmap) can add Signet's limits and clearing, with a revenue share.

Prices are not set yet; the fees are designed to be smaller than what they replace (card disputes and
chargebacks, manual refunds, and agents blocked from paying at all).

## Where it goes

**Every agent payment, on any chain, carrying proof of how much it may spend, checked against Concordium.**
Concordium proves who stands behind an agent; Signet proves how much it may spend. Every owner starts with a
Concordium identity, every merchant with a Global FinReg company identity, and every payment reads Concordium
even when the money moves in USDC on Base or XDC: Concordium becomes the verification layer for agents on
every chain.

Next 12 months (targets): mainnet with a regulated stablecoin, Protocol-Level Locks and an independent audit
(months 0-3); agents on Base and XDC live, Signet as an x402 facilitator plug-in, and the mandate and spend
proof published as an open spec (3-6); a clearing network with independent arbiters, company mode, and private
spend proofs (6-12). Aim: 50 merchants, 5,000 owners, 3 chains, 2 agent marketplaces. Details and what funding
buys: [`docs/production.md`](docs/production.md#where-signet-goes).

## What it does

**Authorization**
- **Mandate as a revocable credential (CIS-4).** The owner signs limits (per payment, per day, hard cap,
  payments per hour, categories, verified businesses only) and registers the mandate as a credential in
  their own CIS-4 registry. Merchants check it on chain before every settlement. **Stop** is one revocation:
  the agent is refused everywhere from the next block. **Resume** restores it.
- **Owner approval in their own wallet.** Anything outside the mandate goes to the owner's Concordium
  Browser Wallet as an approval card (payment, refund or age), bound to the exact text; the merchant checks
  the zero-knowledge proof on chain. **Company mode**: approval tiers needing 1 or 2 of N directors, and
  split-purchase detection.
- **Verify & Pay.** Age proofs bound to one order and to the owner; the agent refuses requests asking for
  more than the age range.
- **Shared budget.** Each payment carries the hashes of every transaction the agent's account sent; the
  merchant recounts them against the account nonce, and requires the payment itself to be the account's
  very next transaction. Two shops that never talk enforce one daily limit, even under concurrent payments.
- **Sub-agents with a slice.** An agent may delegate part of its authority (if the owner allows): limits
  only narrow, the slice is reserved on chain by the delegating account, Stop cuts off the whole tree.
- **External agents (CIS-8), also on Base.** An agent identified by an Ethereum key, with no Concordium badge,
  pays under the owner's mandate once its key is bound to the owner's verified account in the External Key
  Registry: on Concordium, or in **USDC on Base** (x402 `exact`, EIP-3009) from that same key, while its
  mandate and Stop stay on Concordium. The EIP-3009 nonce names the order on chain, the merchant's Base address
  comes from its signed listing, and Base spending is counted from the chain's public logs.

**Proven merchants**
- Badge proof per session and order, a signed directory (brand, domain via DNS TXT, endpoint, listed
  prices), a ZK company proof (legal name, country) from Global FinReg, and a signed **track record** pinned
  to the merchant's witnessed log.

**Payments**
- x402 `exact` on Concordium, sponsored by the merchant so the agent holds no CCD for fees, with a
  `signet:<orderHash>` memo on every transfer; requests signed with RFC 9421 (Web Bot Auth profile, key
  directory served at the Signature-Agent URL) and a Visa TAP signature; signed offers and receipts.
- **Pay on delivery** (x402 `auth-capture`, escrow flow, bound to devnet locks: `docs/x402-auth-capture-concordium.md`): the agent pays with a lock only the merchant can
  be paid from, then captures exactly the price of what the signed delivery note says arrived.
  On Base and XDC the hold is the official x402 escrow (`AuthCaptureEscrow` v1.1). Our hashes match the
  deployed contract's. The operator is the arbiter, who captures only what the payer signs for and voids the
  rest; if nobody captures, the payer reclaims after the deadline. This runs offline only so far.
- **Metered** (x402 `upto` on a lock): the agent holds a cap, uses units in a session (each answer signed
  for that call), and pays only for what it used; the rest comes back at once.
- **Negotiation in code**: up to three counter-offers signed by the agent, never above the first price; an
  agreed price is a merchant-signed discount on a new offer that passes every check.
- **Agent to agent**: Moss pays a badge-verified data agent per use and gets signed data back.

**Clearing**
- Each offer carries a promise; the merchant signs a delivery note; a shortfall becomes an owner-approved
  complaint; the merchant refunds or a named human arbiter rules. **Refund bonds**: the merchant locks what
  the buyer paid, payable only by the arbiter. Outcomes are provisional until the appeal window passes.
- **Evidence pack** per order (EU AI Act Art. 12, 14, 26) and a signed, portable **dispute file**,
  verifiable in the public verifier. No personal data.
- **Trust card** per receipt at `<verifier>/r/<receipt-hash>`: the browser fetches the merchant's bundle
  and checks it against Concordium alone. It checks the receipt and payment; the merchant's log checkpoint,
  which must contain the receipt, carry a pinned witness's cosignature and be anchored on chain; whether the
  mandate credential was active in the block the payment finalized in, so a later Stop does not rewrite the
  past; and every clearing step (hold, delivery, capture, refund), each with its transaction.

**For agent builders**
- An MCP server (stdio or hosted HTTP with a token) gives any agent framework Signet's tools: limits,
  merchant check, buy, delivery check, evidence, dispute file, delegation.
- A Claude agent (Claude Agent SDK) whose tools take offer handles and quantities only: it never writes a
  payee, an amount or a URL.
- **A real Claude run, recorded and replayable**: Claude (`claude-opus-5-5`) ran the attack scene live. It
  went for an unverified shop's cheaper wine, which Signet refused (`merchant_not_verified`,
  `price_mismatch:wine`), then bought from FreshMart and flagged the scam invoice without paying it.
  `npm run demo:attacks -- --replay` replays that run offline, with no model and no key, and checks that
  the rails decide exactly as they did live (`test/fixtures/claude-attack-run.json`).
- **Claude on testnet**: `npm run agent:live -- "<task>"` runs the same agent against live FreshMart on
  Concordium testnet. While it runs, approvals are declined and spending is capped (AGENT_RUN_CAP, default 10).

**For people**
- **The app**: the owner's page (allowance, approval cards, tasks, orders with trust pills, Stop, evidence)
  and the merchant's console. `npm run app` runs both, offline or (`-- --live`) on testnet.
- **Refusal-rate alert** (EU AI Act Art. 26(5)): when at least 3 attempts in an hour are refused, and they
  are at least half of all attempts, the owner page says what is being refused and offers Stop. Refused
  attempts include merchant refusals, the owner's declines and invoices the agent tried to pay. Repeated
  refusals mean the agent is being steered or is set up wrong. The thresholds are configurable.

## How we know it holds

- **Formal model** (`formal/Signet.tla`, TLC): compromised agents, any number of merchants checking
  concurrently, a chain that orders each account's transactions by nonce. `npm run formal` checks four
  designs; only reservation plus nonce-bound payments keeps the whole tree within the owner's limit
  (412,352 states). The obvious alternative, counting actual spending across the tree, is shown unsafe.
  `formal/SignetHold.tla` checks pay on delivery and metered sessions on a lock: no lock pays out more than
  it was funded with, the merchant never gets more than was held, money is conserved.
- **Protocol model** (`formal/SignetPayment.spthy`, Tamarin): a Dolev-Yao attacker that controls the
  network and can steal keys. `npm run formal:protocol` proves that the agent pays only orders the
  merchant really offered, every settlement is one the agent committed to and settles once, a stolen agent
  account key alone pays nothing, and nothing settles without the badge owner's mandate. Two negative
  controls (no provenance check, no single-use quotes) are falsified, as they must be.
- **Model-based tests of the real code** (`test/model.test.ts`): random sequences of concurrent purchases by
  an agent and its sub-agent, Stop, Resume, merchant restarts and replays, with agents that lie about their
  own spending; after every step five safety properties are checked against the chain's actual transfers.
  This is how two budget gaps were found and fixed (18 Nov 2026), each kept as a regression test.
- **Property tests** (fast-check) for every parser of untrusted input, **chaos tests** for the mock and for
  the live adapters (a failing node never turns into a pass), restart tests, and 9 published attacks.

## Edge cases, answered

The questions builders kept asking each other in the hackathon channel, and what Signet does about each.

- **A payment times out halfway.** Each order can be paid once. The merchant marks it in flight before its
  first network call, on disk, so a retry or a restart sees it. If the chain has not said whether the
  payment landed, the order stays in flight with its transaction, never "not paid", until
  `POST /orders/:id/reconcile` reads the finalized result. A retry cannot pay twice.
- **The owner presses Stop, or a badge is revoked, just before a payment.** Before every settlement the
  merchant reads the owner's Stop switch (a CIS-4 credential) from the chain, with no cache, and refuses if
  it is not active. Badges are read through Concordium's hosted Agent Registry and kept for at most 30 s;
  Stop is the switch that cuts an agent off at once.
- **A slow node answers from the past.** Every state read is pinned to the newest finalized block Signet has
  seen, from the node's status and from every finalized payment it looked up. A node that reports an older
  block is not believed; one that has not reached the pinned block yet is asked once more, then the
  payment is refused (`src/concordium/fresh.ts`).
- **Two agents each stay under the limit, but together go over.** Agents that pay from the same account
  count each other's payments: every spending proof covers both ledgers, and the merchant checks the proof
  against the chain. Sub-agents draw on their parent's limit, and Stop on the root cuts off every agent below it.
- **Valid when paid, or valid now?** Kept apart on purpose. The verifier checks a receipt as it stood: the
  Stop switch's status is read at the payment's own block. If it changed later, that is shown as a separate
  fact ("active at block N; revoked since") and the receipt still verifies. The owner page shows the state now.
- **Which rules did the payment follow?** Every receipt names the hash of the owner-signed mandate it was paid
  under, and the agent's badge carries that hash on chain, so a payment can be traced to the exact rules
  months later.

## Quick start (offline, about a minute)

```bash
npm install
npm test               # unit, property, model-based, chaos, end-to-end
npm run demo           # 9 scenarios on a local mock of Concordium
npm run demo:attacks   # "try to break it": 9 published attacks, a compromised agent, all refused
npm run app            # owner page http://127.0.0.1:4040, merchant console :4041
npm run formal         # TLA+ model check (needs Java; TLA_JAR or ~/.local/tla/tla2tools.jar)
npm run formal:protocol # Tamarin proofs of the payment protocol (needs tamarin-prover)
```

In the app, give Moss tasks and watch each part of Signet: paid inside the limits, an approval card in your
wallet, an age proof, a blocked category, a short delivery refunded, price comparisons bought per use from
another agent, a pay-on-delivery order where only what arrived is paid, a basket bargained for at a market
stall, a sub-agent hired with a slice of your budget set aside on chain, and your external agent paying.

`npm run demo:attacks` replays ranking and cart injections (Whispers of Wealth, arXiv 2601.22569), "system
override" and fake sellers (Magentic Marketplace, arXiv 2510.25779), a payee swap, price inflation, a clone
shop, a phishing invoice, a replay and a runaway loop, with an agent that obeys every injection. Each is
refused by the defence it targets. `--claude` runs the same world with the real model (`ANTHROPIC_API_KEY`).

## Run on Concordium

**Testnet** (setup once):
1. Identities and accounts in the Concordium Wallet: owner and agent (Concordium testnet IP), merchant
   (Global FinReg). Export keys to `keys/`, fill `.env` from `.env.example`.
2. `npm run testnet -- card|register|wallet|pin` for both badges (the owner owns the agent's badge).
3. Stop switch: `npm run credential -- init` and `-- holder`, set `CREDENTIAL_REGISTRY`.
4. `SIGNET_SPEND_PROOF=1 npm run mandate:sign`, `npm run testnet -- publish-mandate`, `npm run credential -- register`.
5. DNS TXT `_signet.<domain>` = `signet-account=<merchant account>`, then `npm run directory:build`.
6. `npm run web:owner`, then `npm run app -- --live` (or `npm run e2e:testnet` for the scripted run).

**Agent key in Concordium's signer**: `AGENT_SIGNER=ccd-signer` keeps the agent's key in `ccd-signer` from
the CCD Agent Kit, unlocked by a person; Signet shows it every transaction and message whole and checks each
signature against the chain. Set up with `npm run signer:setup`, try it with `npm run ccd-signer:check` (sends nothing); each run asks for the unlock at start. See `docs/ccd-signer.md`.

**External agent**: `npm run external-agent -- keygen`, `-- mandate`, `-- plan-register` (dry run), then
the owner sends it with `--send`; run the buyer with `SIGNET_EXTERNAL_AGENT=1`.

**Devnet** (Protocol-Level Locks, protocol 11): `npm run devnet:mandate`, then in `devnet/`:
`npx tsx lock.ts status | create | send | hold-create | hold-capture | hold-release` (dry run without `--send`).

Signet trusts badges only from the official registry instance (testnet `<12802,0>`, mainnet `<10082,0>`).
A badge also needs its Agent Card to agree with the chain: the card's hash must match the pinned hash, and
the badge, owner, payment wallet and network it names must be the ones on chain. A pinned card that goes stale
(say the wallet moved) is refused, so an A2A client can't be pointed at an old payment account.

## Status (9 Dec 2026)

- **Connected apps, live** (9 Dec 2026): the owner connects an app on the owner page and gives it its own
  revocable token; the app then asks Moss over MCP (`owner.arnen.ai/mcp`), and Moss checks the rules and pays.
  Claude Code, with no code changes and no money of its own, asked Moss for a sourdough loaf, and Moss paid
  FreshMart 2.50 EUDemo ([transaction](https://ccdexplorer.io/testnet/transaction/a3a46aa376873f9f379b7f97e88e185ca330f3b5974d4e4436ec2ee0fdf59ff9)).
  The order and its record in Moss's log name the app that asked.
- **Ask Moss, live** (9 Dec 2026): the owner types a task on the owner page; Claude (Agent SDK, Signet tools
  only, capped at $1 and 6 minutes per ask) carries it out under the same rules.
- **Public verifier checks external agents** (9 Dec 2026): a receipt from the Ethereum-key agent passes every
  check, including that its CIS-8 binding was in place, unchanged, when the payment finalized.
- **Hosted on testnet**: FreshMart (freshmart.arnen.ai), the owner's page (owner.arnen.ai) and the merchant's
  console (merchant.arnen.ai) run on a server behind wallet sign-in, with the agent's key in ccd-signer;
  the log witness runs at witness.arnen.ai and cosigns every checkpoint.
- **Over-limit purchase approved in the owner's wallet, live** (7 Dec 2026): 22.40 EUDemo of eggs, over the 20
  per-payment limit, approved in the Browser Wallet and checked by FreshMart on chain before it took the money
  ([transaction](https://ccdexplorer.io/testnet/transaction/e4d68bb6b5be72f33da815f658dcf47160f01debb19926d0a9a4e1d8bf7b7f6d)).
- **Concordium ID App**: the app answers every proof request with an identity-based proof, which shows a
  verified person but not which account. Concordium confirmed account proofs are not planned for the app, so
  approvals stay owner-bound in the Browser Wallet. A second, person-level confirmation in the ID App for big
  purchases is built and tested offline, not yet run live.
- **Chain reads pinned to the newest block seen** (8 Dec 2026): a lagging node can no longer answer from
  the past; see "Edge cases, answered".
- **Live on testnet, in EUDemo** (an EU stablecoin with an allow list): payments inside the limits, an
  over-limit payment approved in the owner's Browser Wallet, an 18+ proof, a short delivery refunded after the
  owner approved the request, a blocked category refused, Stop and Resume signed in the wallet, a payment with
  an AP2 mandate the merchant required and a log checkpoint the agent required to be witnessed, and 11 receipts
  verified against the chain. Earlier rounds in CCD. The merchant is Arnen Technologies (verified by Global
  FinReg); it receives through its badge's allow-listed pay wallet. Transactions: `docs/production.md`.
- **Claude paying with its key in Concordium's signer** (23 Nov 2026): Claude bought sourdough and milk
  from FreshMart for 4.30 EUDemo, with the agent's key held in ccd-signer from the CCD Agent Kit, unlocked by
  a person ([transaction](https://ccdexplorer.io/testnet/transaction/1d29353d61095dea1595ae177a90ca9a2e66fa32a7269d70a03502fda8707354)).
- **External agent, live** (4 Dec 2026): an Ethereum key bound to the owner's account in CIS-8
  ([registration](https://ccdexplorer.io/testnet/transaction/406759d255d923810bd832cc4381bbc0546c296505033d8e4442a4268ad14628))
  bought bread from FreshMart for 2.50 EUDemo under its own owner-signed mandate, signing the order with its
  Ethereum key and paying from the account its binding names; FreshMart checked the binding on chain and
  sponsored the fee ([payment](https://ccdexplorer.io/testnet/transaction/a483b9200aa4307f054fb59cd7f35f46f13bc9c0d14fc89d73df139b453fe4b2)).
- **Company proof, live** (5 Dec 2026): Arnen Technologies proved its legal name and country
  (ARNEN TECHNOLOGIES LIMITED, NG) from its Global FinReg company identity, in its own Browser Wallet, with zero
  knowledge: nothing else is revealed. The request is anchored on chain
  ([transaction](https://ccdexplorer.io/testnet/transaction/c03423d979fc51907fd44aa2e27e060b17d41fe47108bd6cb312dd1d9e19d543));
  FreshMart serves the proof at `/.well-known/signet-company`, and the buyer's agent checks it against the chain
  before paying.
- **Wallet sign-in** for the owner page and merchant console: served beyond this machine only behind a
  signature from an allowed Concordium account (single-use challenge, HttpOnly session, anti-forgery token on
  every change); without it they answer on loopback only.
- **Public verifier live** at https://signet.arnen.ai (23 Nov 2026): a static site on Cloudflare, no
  server and no secrets; real testnet receipts verify in the browser and a tampered copy fails three checks.
  Deploy: `npm run web:deploy`.
- **Dry-run accepted on chain, not yet sent**: the mandate lock and a pay-on-delivery hold (devnet).
- **Offline only so far**: pay on delivery, metered sessions and refund bonds (locks reach testnet in January
  2027), company mode, delegation, negotiation, Base payments (needs Base Sepolia USDC).

## Layout

```
src/core        mandate, credential (CIS-4), spend proof, delegation, consent, proofs, clearing, holds,
                bonds, ledger, receipts, directory, RFC 9421, C2SP log + witness, AP2, CIS-8, evidence
src/buyer       SignetBuyer: check merchant + log -> mandate + credential -> approval -> prove -> sign -> pay
src/seller      merchant: quote with promise, check everything, settle, deliver, clearing, console
src/owner       owner page: allowance, approvals, tasks, orders, Stop, evidence, key directory
src/app         the app (offline or live): owner page + merchant console + tasks
src/agent       Claude agent (Agent SDK) and its toolbox (handles only)
src/mcp         MCP server (stdio or hosted HTTP)
src/witness     C2SP witness server
src/concordium  live adapters: registry, x402 rail, anchors, Verify & Access, CIS-4, CIS-8, spend reader
src/mock        offline Concordium (registry, CIS-4, CIS-8, PLT, locks, sponsored tx, nonces, RegisterData)
formal          TLA+ models of the shared budget and of holds (TLC); Tamarin model of the payment protocol
src/evm         live Base adapters (JSON-RPC, x402 facilitator); core/evm.ts holds EIP-712/EIP-3009
devnet          Protocol-Level Lock tool (alpha SDK)
scripts, demo   testnet setup and tools, offline scenarios, attack scene, end-to-end runners
docs            threat model, standards mapping (interop.md), path to production (production.md)
```
