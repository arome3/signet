# Signet and the agent-payment standards

How each piece of Signet maps onto the standards around it, and what Signet adds.

| Standard | What Signet implements | Where |
|---|---|---|
| **x402 v2** (`exact` on Concordium) | Payments through `@x402/concordium`, sponsored by the merchant, with a `signet:<orderHash>` memo | `src/concordium/rail.ts` |
| x402 `offer-receipt` extension | Signed offers in the 402 and signed receipts on settlement (JWS, EdDSA); signer authorised by DNS `_controllers.<domain>` | `src/core/offerreceipt.ts` |
| x402 `http-message-signatures` extension | Advertised in the 402; agents sign `/pay` with RFC 9421 | `src/seller/merchant.ts` |
| x402 `auth-capture` | Clearing uses its vocabulary (authorize, capture, void, refund, reclaim). Testnet: capture then refund or ruling. A held authorization needs a protocol-level lock (devnet) | `src/core/clearing.ts` |
| **AP2 v0.2** | Open payment and checkout mandates (SD-JWT) exported from the signed mandate; closed payment mandate (KB-SD-JWT) and AP2's verifier rules; the budget total comes from Signet's spend proof | `src/core/ap2.ts`, `src/core/sdjwt.ts` |
| **A2A** Agent Card extensions | `signet-mandate/v1` beside Concordium's badge extension, with `verify` steps and `trustNotes` | `src/core/a2a.ts` |
| **RFC 9421 / Web Bot Auth** | `sig1` in the Web Bot Auth profile (tag `web-bot-auth`, JWK-thumbprint `keyid`, Signature-Agent dictionary); key resolved from the chain credential. The Signature-Agent URL serves the key directory (JWKS, `application/http-message-signatures-directory+json`, signed `("@authority";req "content-digest")` with tag `http-message-signatures-directory`), so verifiers outside Signet (a CDN in front of a shop) verify the agent per draft-ietf-webbotauth-httpsig-protocol-01 | `src/core/httpsig.ts`, `/agents/:badge` on the owner page |
| **Visa TAP** | `sig2` tagged `agent-payer-auth` on payment requests, same key, 8-minute window | `src/buyer/agent.ts` |
| **C2SP** signed-note, tlog-checkpoint, tlog-cosignature, tlog-witness | Checkpoints of both ledgers, a witness that cosigns only consistent trees, buyers that refuse split views | `src/core/tlog.ts`, `src/core/witness.ts` |
| **RFC 9162** | Merkle tree hash, inclusion and consistency proofs | `src/core/tlog.ts` |
| **Concordium CIS-8004** | Badges for agent and merchant; owner owns the agent's badge; `agentWallet`; `revoke` as the permanent Stop | `src/concordium/registry*.ts`, `scripts/testnet.ts` |
| **Concordium CIS-8** (External Key Registry) and **ERC-8004** | External (EVM) agents: the owner binds the agent's secp256k1 key to their account; the mandate names the key; merchants read the binding from chain and require the key's personal_sign on every order | `src/core/external-agent.ts`, `src/concordium/cis8.ts`, `scripts/external-agent.ts` |
| **Concordium CIS-4** (Web3 ID) | The mandate as a revocable credential in the owner's registry (template module); status read before every settlement | `src/core/credential.ts`, `scripts/credential.ts` |
| **Concordium Verify & Access** | Owner approvals and order-bound age proofs from the Browser Wallet; company proof (Global FinReg) | `src/core/proofs.ts`, `src/concordium/proofs.ts` |
| **EU AI Act** Art. 12, 14, 26 | Evidence pack per order (voluntary) | `src/core/evidence.ts` |
| x402 `auth-capture` (escrow), Concordium Protocol-Level Locks | Refund bond per order: merchant funds, arbiter sends to the buyer or releases, expiry = end of appeals; the promise naming the arbiter and the bond is in the order hash. Devnet only (locks reach testnet in January 2027); modelled offline with the same grant rules | `src/core/bond.ts` |
| x402 `auth-capture` (escrow flow; `upto` for metered), Concordium Protocol-Level Locks | Pay on delivery: payment scheme `auth-capture` with `paymentFlow: "escrow"`, `captureDeadline` and `refundDeadline` (binding: `docs/x402-auth-capture-concordium.md`), whose payload is a signed, unsubmitted lock-create (agent funds and sends, merchant releases, arbiter sends and releases, expiry = delivery deadline + appeals, order hash in metadata). The merchant checks it like any payment and submits it; the agent captures what was delivered. Spend proofs count lock funding and skip transfers out of locks. Receipts verify against the lock's funding transaction. Devnet only live; modelled offline | `src/core/hold.ts` |
| x402 `upto` (metered), MPP sessions | Metered items: the agent holds the cap in a lock, uses units in a session (each call's content signed for that call, the session secret given only to the payer), the merchant signs the usage at close, and the agent captures only what was used; the rest is released at once | `src/seller/merchant.ts` (/use, /close), `test/metered.test.ts` |
| x402 `exact` on EVM (EIP-3009, EIP-712), Base, ERC-8004-style external identity | An external agent (an EVM key bound to the owner in CIS-8) pays a Concordium-verified merchant in USDC on Base from that same key; the authorization's nonce is keccak256("signet:<orderHash>") (the order named on chain, single-use by the token contract); the merchant's Base address is in its signed directory listing; spending is read from Base's public Transfer logs; mandate and Stop stay on Concordium. Keccak/EIP-712/secp256k1 in-repo, no new dependency; type hashes match USDC FiatTokenV2 | `src/core/evm.ts`, `src/mock/base.ts`, `test/base-agent.test.ts` |
| **IETF WIMSE agent delegation chain** (draft-asor-wimse-agent-delegation-chain) and **attenuating agent tokens** (draft-niyikiza-oauth-attenuating-agent-tokens) | Delegation to sub-agents: each link a subset of its parent (monotonic limits, expiry and depth), signed by the delegator, verified offline link by link. Signet adds what the drafts leave out: budgets, one counter across the chain, and a Stop that cascades | `src/core/delegation.ts` |
| x402 agent-to-agent payments for data and APIs | A data agent (PriceCheck) paid per call over x402 under the owner's mandate; the data is delivered signed with the payment (X-SIGNET-CONTENT) and its hash logged on both sides; per-call micro-payments meet the velocity and split limits | `src/seller/merchant.ts` (digital), `test/agent-commerce.test.ts` |
| ERC-8004 reputation registry (the idea) | Merchant track record from evidence, not reviews: orders, complaints, own refunds, disputes and arbiter rulings counted from the merchant's ledger, signed, and pinned to its witnessed C2SP checkpoint so it cannot be rewritten later; agents check it against the log they saw | `src/core/trackrecord.ts` |
| Procurement approval matrices (delegated approval authority) | Company mode: tiers by amount, k of n directors from their own accounts, split-purchase detection across suppliers | `src/core/consent.ts` (QuorumConsent, checkApprovals), `src/core/mandate.ts` |
| **Know Your Agent (KYA)** spending controls | Per-payment, daily and hard limits, merchant allow-list, and the velocity limit (payments per hour) | `src/core/mandate.ts` |

## Verifiable Intent (Mastercard and Google) layers in Signet

Verifiable Intent chains three credentials: L1 from an issuer to the user, L2 from the user to the agent
(a mandate with constraints, bound to the agent's key), and L3 from the agent per transaction. Signet has
the same chain, rooted in Concordium identity instead of a card issuer:

| Layer | Verifiable Intent | Signet | Checked by |
|---|---|---|---|
| L1 | Issuer credential binding the user's key | The owner's Concordium account, whose credential was issued by an identity provider (Concordium ID); revealed only under court order | Merchants read the account and its identity provider from chain; approvals are ZK proofs from that account credential |
| L2 | User-signed mandate with constraints and the agent's `cnf` key | The owner-signed mandate, registered as a CIS-4 credential whose holder key is the agent's key; exported as an AP2 open mandate (`cnf` = holder key) | Mandate signature by the badge owner, credential status, metadata hash binding |
| L3 | Agent-signed checkout and payment | Per order: holder-key signature, RFC 9421 request signature, AP2 closed payment mandate | Merchants, before settling |

**Native VI tokens** (`src/core/vi.ts`, `npm run vi -- keys | export | verify`): the mandate is also exported in VI's own
format (draft v0.1, autonomous mode, ES256): an L1 (Signet profile `https://signet.arnen.ai/vct/concordium-account.1`:
the owner's account, issuer = the CIS-4 registry, carrying the mandate hash), an L2 with `mandate.checkout.open.1` and
`mandate.payment.open.1` (`amount_range` = per-payment limit, `budget` = daily limit on a 24-hour L2, `agent_recurrence`
ON_DEMAND, `allowed_payees` / `allowed_merchants` = the signed directory, `reference` binding the pair), and per payment an
L3a (closed `mandate.payment.1`, audience = the payment network) and L3b (closed `mandate.checkout.1`, audience = the
merchant; `checkout_jwt` = the merchant-signed offer). `verifyVi` applies the VI verifier rules and reports every
violation; unknown constraint types are refused, so Signet exports only registered types and keeps its other rules
(categories, velocity, split purchases, approvals) in the signed mandate whose hash the L1 carries. On a card rail the
bank's L1 replaces Signet's and the L2/L3 attach unchanged, because the owner's VI key is what the L1 certifies.

Status (18 Nov 2026): every payment within the limits can carry an AP2 closed payment mandate (SIGNET_AP2=1):
the agent closes the owner's daily open mandate with its holder key for this payee, amount and order, and
the merchant checks it by AP2's rules against the registry's issuer key read from chain, with the budget
from Signet's spend count. Payments over the limits carry the owner's wallet approval instead (AP2's
human-present case). The other L3 signatures are sent and checked on every payment.

## Agent identity and authorization frameworks

NIST's AI Agent Standards Initiative (CAISI, February 2026) names three areas: agent security, agent
identity and authorization, and reliable agent-to-system interaction; its NCCoE concept paper asks how
agents are identified and what strong authentication of an agent is. The FIDO Alliance is developing
trusted-agent standards from Google's AP2 and Mastercard's Verifiable Intent. "Know your agent" (KYA) is
the industry's term for the same questions at payment time. How Signet answers each:

| Question | Signet's answer | Checked by |
|---|---|---|
| Who is this agent? | A CIS-8004 badge on Concordium's Agent Registry, its Agent Card hash on chain; external agents through CIS-8 key binding | Merchants, from chain, per session and order |
| Who is accountable for it? | The badge owner: a Concordium account whose identity was verified by an identity provider (a person, or a company through Global FinReg); revealed only through Concordium's identity-disclosure process | Merchants (owner kind, company proof); courts (disclosure) |
| How does it authenticate? | Ed25519 holder key named in the owner's credential; every order and request signed (holder proof, RFC 9421 / Web Bot Auth, Visa TAP tag) | Merchants, on every payment |
| What may it do? | The owner-signed mandate: limits, categories, merchants, hourly count, split window, approval matrix; sub-agents get strictly narrower delegations | The agent, the merchant and the chain, independently |
| Can authority be withdrawn? | One revocation of the CIS-4 credential (Stop), effective at every merchant from the next block, for the agent and every sub-agent below it | Merchants, on every payment |
| What did it do, and can that be proven later? | Hash-chained ledgers on both sides, witnessed C2SP checkpoints anchored on chain, signed receipts with inclusion proofs, evidence packs and dispute files | Anyone: the public verifier |
| Did a human decide? | Approvals outside the mandate are zero-knowledge proofs from the owner's (or directors') own wallet, bound to the exact text and order | Merchants, against the chain |

## Dispute file

Card networks have no dispute rule for agent payments yet, and liability lands on the merchant, who is told
to keep evidence of the owner's delegation. Signet's dispute file (`src/core/dispute.ts`) is that evidence in
one portable JSON document per order, signed (purpose `signet-dispute`, over its canonical hash) by the badge
account of whoever exports it: the agent (owner page, "Dispute file" on each order) or the merchant.

| Question | What the file carries | How `verifyDisputeFile` checks it |
|---|---|---|
| Was it authorised? | Owner-signed mandate, delegation chain (sub-agents), owner approval (signature or wallet proof) | Mandate signed by the badge's owner and its hash = the badge's `signet.mandate`; chain links narrow only; order inside the mandate at payment time; approval bound to this order hash, merchant and amount |
| What was promised? | The order (its hash commits to the delivery promise) and the merchant's signature over that hash, plus the x402 signed offer when there is one | Order hashes to the offered hash, total = lines; merchant badge account signed it for this agent |
| Was it paid? | Signed receipt, Merkle path, anchor tx, payment tx with memo `signet:<orderHash>` | The receipt checks (`verifyReceipt`): signature, log entry, inclusion, anchor and payment on chain, payer = agent |
| Was it delivered? | Signed delivery note; complaint with the owner's approval; refund or ruling | Note signed by the merchant for this order; complaint approval bound to the complaint hash; resolution signed by the merchant or an arbiter the reader trusts; refund on chain to the payer with memo `signet-refund:<orderHash>` |
| Is the record whole? | The exporter's ledger entries for the order (public parts), with inclusion proofs; the evidence pack | Entry hashes, the same payment/receipt/approval as the file, every entry anchored by the exporter |

The result is a checklist of `{ check, ok, detail }` plus findings (authorised, paid, delivered in full or
short, refunded). Fail closed: a check that cannot run is not ok. Every check runs in a browser over gRPC-web
(the public verifier accepts a dispute file beside a receipt) except two: an approval given in the owner's
wallet needs a presentation checker (Node), and a ruling counts only for an arbiter the reader names.

Limits: daily, velocity and split limits depend on other payments, so the file shows the decision recorded at
the time rather than recomputing it; a mandate later replaced on the badge fails the published-hash check.
The file holds no private records or nonces and no personal data; the order lines are included because they
are the terms in dispute. Age proofs are left out.

## External agents: ERC-8004, CIS-8 and Signet

Most agents in Concordium's registry are external: they run on Ethereum, Base, Solana or Fetch.ai and are
linked through **CIS-8**, the External Key Registry (testnet `<12801,0>`, mainnet `<10081,0>`; standard in
`Concordium/concordium-update-proposals`, `source/CIS/cis-8.rst`). Signet lets such an agent pay under its
owner's mandate without moving its identity to Concordium.

**What CIS-8 requires** (from the standard and the deployed module's embedded schema, read over gRPC):

- A registration binds an `ExternalKeyId` = (`namespace`, a CAIP-2 chain id such as `eip155:84532`;
  `key_type`, `secp256k1-compressed` (33 bytes) or `secp256k1-uncompressed` (65); `public_key` bytes) to the
  Concordium account that sends `registerExternalKey`. It binds a public key, not an address, so a lookup
  needs the key. Every EVM registration on testnet so far uses the compressed form.
- Proof of key possession: the external key signs the canonical message
  `"CIS-8/v1/canonical" | account (32) | contract index, subindex (u64 LE) | genesis hash (32) |
  namespace | ExternalKeyId | proof_scheme`. For EVM keys the scheme is `ethereum-personal-sign`: EIP-191
  over those bytes, 65-byte `r || s || v`, checked by key recovery. The account and genesis hash in the
  message stop the proof being replayed for another account or network; the transaction's own nonce stops
  replays on the same chain.
- `ownerOfKey(ExternalKeyId)` returns the active registration (owner, key, proof scheme, metadata, status,
  last update) or nothing. `revoke` and `updateMetadata` are for the current owner only. A new
  `registerExternalKey` by another account with a valid proof displaces the old owner (whoever holds the
  key can move it). Rejections use the standard codes (-7100 `InvalidProof` ... -7108).
- Concordium's hosted Agent Registry MCP has the same builders (`build_cis8_canonical_bytes`,
  `build_cis8_register`, `owner_of_key`); Signet's encodings are byte-identical to them (checked by
  `plan-register` and a test vector).

**ERC-8004** (Trustless Agents, draft ERC) is the Ethereum side: an ERC-721 Identity Registry whose
`agentURI` points to a registration file (`services`, `x402Support`, `registrations` with
`agentRegistry` = `eip155:<chainId>:<registry>`), an `agentWallet` set with an EIP-712 or ERC-1271
signature, and Reputation and Validation registries. CIS-8004 is its Concordium counterpart. An ERC-8004
agent keeps its identity and adds a CIS-8 binding: its key answers to a Concordium account whose holder
was identified by an identity provider.

**How Signet uses it** (`src/core/external-agent.ts`):

1. The owner runs `npm run external-agent -- plan-register`: the agent's EVM key signs CIS-8's canonical
   message for the owner's account, and the script dry-runs `registerExternalKey` as the owner and prints
   the transaction the owner signs. Metadata `signet.payer` names the Concordium account the agent pays
   from; `signet.mandate` carries the mandate hash for an agent without a badge (the owner can add it later
   with `updateMetadata`). Nothing is sent.
2. The owner's mandate names the key (`mandate.external`: CIS-8 contract, namespace, key type, public key).
   An agent without a badge uses its CAIP-10 address (`eip155:84532:0x...`) as its Signet id; an agent with
   a CIS-8004 badge keeps it and needs both proofs.
3. On every payment the merchant (`SellerConfig.external`, `SIGNET_EXTERNAL_AGENTS=1` live) reads the
   binding from chain: Active, owned by the mandate's owner, made with `ethereum-personal-sign`; and checks
   the agent's personal_sign over Signet's canonical JSON of the order (agent, merchant, session, nonce,
   order hash). Missing reader, unknown key, revoked or re-bound key, or a bad signature: refused.
   Revoking the binding is a Stop that works at every merchant at once.

Order signatures use EIP-191 rather than a raw signature on Signet's hash: it is the scheme CIS-8 uses for
the same key, every EVM wallet and agent framework exposes it, its prefix keeps it from being a valid
Ethereum transaction signature, and the signed text names the merchant and the order. Payment still moves
on Concordium (x402) from the agent's small Concordium account; the EVM key is identity and authorization.

Crypto: Node's OpenSSL cannot sign or verify Keccak digests or recover keys, and the repo has no secp256k1
library, so `src/core/secp256k1.ts` implements the curve (RFC 6979, low s, recovery) with Keccak-256 from
`@noble/hashes`; it is cross-checked against OpenSSL in the tests and accepted by the deployed CIS-8
contract in a dry-run. Signing is not constant-time: replace it with `@noble/curves` before an agent signs
where it can be timed.
