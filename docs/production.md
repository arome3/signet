# Signet: path to production

What it takes to run Signet on Concordium mainnet, in front of real owners, agents and merchants.

**Status (8 Dec 2026):** live on Concordium testnet. FreshMart, the owner's page and the merchant's console
run on a hosted server behind wallet sign-in; the agent's key is in ccd-signer; a hosted witness cosigns the
merchant's log; the public verifier is at https://signet.arnen.ai. Explorer links for every live flow are in
section 7.

## Where Signet goes

**The goal: every agent payment, on any chain, carries proof of how much it may spend, checked against
Concordium.** Concordium proves who stands behind an agent. Signet proves how much it may spend, where, and
what happens when an order goes wrong. Card networks made spending limits work everywhere for people; Signet
does that for agents, with Concordium as the place every agent's authority is checked, whatever chain its
money moves on.

**Why this grows Concordium.** Every owner starts with a Concordium identity and every merchant with a
Global FinReg company identity. Every payment under Signet reads Concordium (the owner's Stop credential,
the badge, the CIS-8 binding) and writes to it (the payment or its anchors, Verify & Access requests), even
when the money itself moves in USDC on Base or XDC. That makes Concordium the verification layer for agents
on other chains.

**The next 12 months (targets, not results):**

| Months | Milestone | Done when |
|---|---|---|
| 0-3: Mainnet | Launch with a regulated stablecoin and Protocol-Level Locks from day one (January 2027). An independent security audit of the protocol and code, on top of the formal models already done (TLA+, Tamarin). Merchant middleware (`signet.paywall`, one line) and the MCP server published as packages | 3 merchants and 100 owners paying on mainnet, every receipt verifiable |
| 3-6: Every chain | Agents on Base and XDC pay in USDC under limits and a Stop that live on Concordium (built and tested offline today). Signet as an x402 facilitator plug-in, so any x402 seller enforces owners' rules without changing its code. The mandate and spend proof published as an open spec, proposed as an x402 extension and an AP2 / Verifiable Intent profile | Agents on 3 chains; the first agent marketplace that already uses Concordium badges enforcing Signet limits |
| 6-12: Clearing and companies | Daily allowances enforced by the chain itself (enhanced locks, March 2027). A clearing network: independent arbiters, refund bonds, merchant track records that agents check before paying. Company mode sold per agent: director approvals on multi-credential accounts, sub-agent budgets, the EU AI Act evidence pack. Private spend proofs ("under the limit" without showing the history) once Concordium's Agent IdP lands | 50 merchants, 5,000 owners with signed rules, 2 marketplaces |

**What funding buys:** the security audit; two engineers for a year (protocol, and chain integrations); merchant
onboarding and marketplace partnerships; and a legal review of the non-custodial model in the EU (Signet
never holds funds, by design: see section 4).

## 1. Most of mainnet is a configuration switch

Signet reads the network from configuration (`src/concordium/config.ts`). Setting `SIGNET_NETWORK=mainnet`
changes four things:
- the gRPC endpoint;
- the x402 network id;
- the trusted Agent Registry: `<10082,0>` on mainnet, `<12802,0>` on testnet. Badges from any other contract
  are refused;
- the explorer links.

Nothing in the protocol depends on testnet.

| Component | Testnet today | Mainnet |
|---|---|---|
| Badges (CIS-8004 Agent Registry) | Agent token 1060 and merchant token 1182, Agent Cards pinned | Same flow on `<10082,0>`. The owner registers and owns the agent's badge |
| Mandate as a CIS-4 credential (the Stop button) | Built on Concordium's template module, no custom contract | Same module. Each owner deploys their own registry |
| Payments (x402 `exact`, sponsored) | CCD, with an order memo | A stablecoin PLT. Allow-list and deny-list rules are checked before signing |
| Owner approval and age proofs (Verify & Access) | Browser Wallet, proofs checked and anchored on chain | Same, with mainnet identities |
| Merchant company proof | Global FinReg Testnet (identity provider 4) | Global FinReg on mainnet (identity provider 3; the default follows the network) |
| Anchors (RegisterData) | Ledger roots and log checkpoints | Same |
| Public verifier | Runs in the browser over gRPC-web | Same page, pointed at mainnet |

## 2. What has to change before real users

1. **Keys out of files.**
   - *Today:* testnet keys are wallet exports on disk.
   - *Agent's key, built:* `AGENT_SIGNER=ccd-signer` keeps it in Concordium's own agent signer (`ccd-signer`
     from the CCD Agent Kit), the only process that holds the key, unlocked by a person from encrypted storage
     or a YubiKey. Signet gives it the whole unsigned transaction or message, never a bare digest, so the signer
     decodes what it signs. Signet then refuses a signature over anything but what it showed, and checks each
     signature against the account's keys on chain. Setup: `docs/ccd-signer.md`.
   - *Agent's key, hosted:* a wallet-as-a-service provider fits the same interface (`ReviewingSigner` in
     `src/concordium/reviewed-signer.ts`: sign this transaction, sign this message). Dfns supports
     Concordium: it holds the key split across servers (MPC), and the app builds each transaction with the
     Concordium SDK, asks Dfns for the signature, and submits it. A cloud KMS or the host's secure enclave
     are alternatives.
   - *Merchant's account:* can need two of three directors to sign. Concordium supports this at protocol
     level (several credentials per account, a signing threshold), without a multisig contract. The sponsor
     and log keys become secrets of the merchant service.
   - *Owner's keys:* stay in the owner's wallet. Signet never needs them; the owner signs mandates and
     approvals there. The wallet does not have to be Concordium's own: the Bitcoin.com wallet already
     creates Concordium accounts and supports the Verify & Access flow that owner approvals use. Tether's
     open-source wallet kit (WDK) has a Concordium module in beta, with account creation planned for
     November 2026 and zero-knowledge proofs later.
   - *Rotation:* key rotation and a documented response to a leaked key are part of launch. A leaked agent
     key is contained by the existing Stop button (revoke the credential) and the agent account's small balance.

2. **A real stablecoin.**
   - Payments move from CCD to a mainnet PLT stablecoin. The token id is configuration.
   - Signet already reads the token's rules (allow list, deny list, pause) and refuses a transfer that would
     fail on chain.
   - The owner keeps most funds in their own account and tops the agent up to its daily limit
     (`npm run allowance`).

3. **Protocol-level locks replace the allowance account.**
   - *Timing:* Concordium's roadmap puts simple locks in January 2027 and locks with daily allowances in
     March 2027. Both are PLT-only.
   - *What the lock does:* the mandate's fields map one to one onto a lock: approved merchants become
     recipients, the asset becomes the token, the limit becomes the amount, and the mandate's end becomes the
     expiry. The owner creates, funds and can release the lock; the agent holds only the right to send. That
     moves the hard cap from "the agent's balance" to the protocol itself.
   - *Until then:* the cap is the agent's balance, so all three checks (agent, merchant, chain) stay in place.

4. **Hosting.**
   - *Merchant:* runs its own x402 facilitator and sponsor (Concordium also offers a hosted facilitator, by
     API key; Signet keeps its own so the merchant's checks run before settlement). The plan is a
     Cloudflare Worker with a Durable Object for the ledger and order state.
   - *Public verifier:* a static site.
   - *Agent:* runs where the owner runs it, through the MCP server (`npm run mcp`) or the Claude Agent SDK.

5. **Independent witnesses.**
   - A witness only helps if someone other than the merchant runs it. The witness server follows C2SP
     `tlog-witness`, so any operator of that protocol can cosign Signet checkpoints.
   - Launch needs at least one witness that is not the merchant, for example another merchant, an industry
     body or a public C2SP witness network.

6. **Owner and merchant consoles.**
   - *Owner:* set limits, approve, press Stop, read the evidence pack.
   - *Merchant:* see orders, deliveries, complaints and rulings.
   - Today these are command-line scripts.

7. **Operations.**
   - Monitoring for failed settlements, unwitnessed checkpoints, and credentials that change state.
   - Retries for gRPC errors; the testnet runs saw one transient connection reset.
   - Alerts when the merchant's sponsor balance runs low.

## 3. Rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| 0. Testnet (now to 9 Dec 2026) | Every check run live once: wallet approval, Stop, spend proof, witness, refund, signed offers | Each flow has an explorer link and a verified receipt |
| 1. Mainnet pilot | One merchant, a handful of owners, small daily limits, Signet team as witness *and* one outside witness | A month of payments with no unexplained refusals, every receipt verifiable |
| 2. Open merchants | Merchant module published, onboarding through a badge, DNS record and company proof. A merchant with a Legal Entity Identifier (LEI) already held at Global FinReg gets its company identity immediately. Without one, Global FinReg can issue an LEI in about an hour, move one from another issuer in 3–5 days, or check the documents by hand in about 12 hours | A second, unrelated merchant settling orders |
| 3. Locks | Simple locks compiled from the mandate (Jan 2027), daily allowances (Mar 2027) | The allowance account retired |

## 4. Accountability and regulation

- **A lawful route from an agent back to a person.**
  - Each agent badge is owned by the owner's account, and that account's identity was issued by a Concordium
    identity provider.
  - Merchants see only what the owner chose to prove (for example "over 18"). Under a court order, the
    identity provider and the anonymity revokers can reveal who the owner is, through Concordium's
    identity-disclosure process.
  - Signet adds the link from each payment back to that badge: the receipt carries the agent's badge, the
    mandate hash and the order hash, and the transfer memo carries the order hash.
- **Record keeping (EU AI Act, Articles 12, 19 and 26).**
  - Each order has an evidence pack: who authorised what, each decision with its reason, what moved, and how
    to verify it. Packs are kept for at least six months.
  - Most shopping agents are not high-risk systems under the Act, so this is voluntary today. It is ready if
    an owner's use becomes high-risk; the obligations for high-risk uses listed in Annex III apply from
    2 December 2027.
- **Personal data stays off chain.**
  - Ledgers commit to private records with a salted hash.
  - Deleting a record and its salt erases it (the GDPR right to erasure) without breaking the hash chain or
    the anchors.
  - No personal data is written on chain.
- **Signet never holds funds.**
  - Money goes from the owner's account to the agent's account, then straight to the merchant.
  - Refunds go from the merchant back to the agent.
  - Signet's code only signs, checks and records.

## 5. Costs

- **Transaction fees.** The merchant sponsors the fees for its own payments, so owners and agents hold no CCD
  for fees. The merchant also pays for its anchors and refunds. Every transaction type can be sponsored,
  including the RegisterData anchors, so the agent's own log anchors can be paid by the merchant or the
  owner too.
- **Verify & Access.** Each owner approval and age check anchors a request and a check on chain. The business
  pays for those transactions; Concordium fixes their price in EUR, so it does not move with the CCD price.
  If the paying account runs out of CCD, the checks fail, and Signet then refuses (fail closed). Monitoring
  the merchant's CCD balance is therefore part of operations.
- **Hosting.** A Worker and a Durable Object per merchant, a static verifier, and a witness.
- **Owners.** Pay for their CIS-4 registry once (deploying the template module instance) and for the
  transactions that register or revoke a mandate.

## 6. Risks and dependencies

| Risk | Mitigation |
|---|---|
| Locks arrive later than January 2027 | The balance-as-cap design already works. Locks tighten it but are not required |
| Global FinReg is the only mainnet identity provider for companies | Merchants can still prove a badge, a domain and a signed directory. The company proof is an extra check an owner's mandate can require, not one every merchant must pass |
| Owners must verify their identity themselves | That step cannot be skipped: an app may not collect passports on a user's behalf. Signet asks for it once, when the owner registers the agent's badge |
| Browser Wallet support for custom CIS-4 credentials | Signet reads credential status from chain itself and does not depend on the wallet showing it |
| A witness that is not independent | Agents can require more than one witness signature (`WITNESS_VKEYS`) |
| An LLM agent is manipulated | No defence depends on the model: the agent's tools cannot name a payee or an amount, and the merchant and the chain re-check everything (`npm run demo:attacks`) |

## 7. Explorer links (testnet)

- Accounts: [agent](https://ccdexplorer.io/testnet/account/4UYEuowPxPRBVzuHsECy4UwMxprgyTQd74B7HRuFsCYPohJEM3),
  [owner](https://ccdexplorer.io/testnet/account/4GUEJchoC3Qs8s9NC9QEkHXTq9Kjgoc4YAcWDajCtdmHuZqUUa),
  [merchant, Arnen Technologies (Global FinReg)](https://ccdexplorer.io/testnet/account/41pmE4y6CvmYcAVXDX9V46SCPGv7Qam3UEFSqwBBsjBqZD8dPg),
  [merchant pay wallet](https://ccdexplorer.io/testnet/account/48anhLDhNqJqeQS9gnf88bktx8q97sWa58Ez8TgHuMcweMrsNw).
- **Company proof (5 Dec 2026)**: Arnen Technologies proved legalName and legalCountry from its Global FinReg
  identity (identity provider 4) in the Browser Wallet; the anchored request (CCDVRA):
  https://ccdexplorer.io/testnet/transaction/c03423d979fc51907fd44aa2e27e060b17d41fe47108bd6cb312dd1d9e19d543
- **External agent through CIS-8 (4 Dec 2026)**: an Ethereum key (Base Sepolia namespace) bound to the owner's
  account, with its mandate hash and payer in the registration's metadata, then a 2.50 EUDemo payment under that
  mandate, the binding checked by FreshMart on chain, the fee sponsored by the merchant:
  - registerExternalKey: https://ccdexplorer.io/testnet/transaction/406759d255d923810bd832cc4381bbc0546c296505033d8e4442a4268ad14628
  - payment: https://ccdexplorer.io/testnet/transaction/a483b9200aa4307f054fb59cd7f35f46f13bc9c0d14fc89d73df139b453fe4b2
- **Claude, agent key in ccd-signer (23 Nov 2026)**: 4.30 EUDemo for sourdough and milk, within the limits, signed in
  Concordium's signer after a person unlocked it:
  https://ccdexplorer.io/testnet/transaction/1d29353d61095dea1595ae177a90ca9a2e66fa32a7269d70a03502fda8707354

- Live payments, each with a `signet:<orderHash>` memo:
  - https://ccdexplorer.io/testnet/transaction/55f657bf8be9993a713480532fd914340e849c4474d7334edc453d135735e539
  - https://ccdexplorer.io/testnet/transaction/11ef56646bc7f9ca0d04b52ca5a09be279a345e6ad0605b7d49812e33223b182
  - https://ccdexplorer.io/testnet/transaction/7cf74514ef4975908f71b6203dc1b436a10366d946334b8d2e3bbc11cb2d6ae1
- The ledger anchor (RegisterData) that all three receipts prove inclusion in:
  - https://ccdexplorer.io/testnet/transaction/eb4954e6d39bed886c0082f3a4dad368d0a12d39dab2f01220ffa0155e5793c9
- Agent Registry: testnet contract `<12802,0>`, agent badge token 1060, merchant badge token 1182.

**EUDemo round, 18 Nov 2026** (EU stablecoin PLT with an allow list; the owner approved in the Concordium Browser Wallet;
FreshMart receives through its badge's agentWallet, an allow-listed account, while Arnen stays the verified-business owner):
  - Merchant pay wallet set on the badge (setAgentWallet): https://ccdexplorer.io/testnet/transaction/001a60f5c68f0738c53cc3740b21c671d2b1641e3fa22f9b8297f1bbc58dc76e
  - EUDemo mandate published on the agent's badge: https://ccdexplorer.io/testnet/transaction/23fcfd115b9556c40532d1d3db64687752b7b998f69c05b56af7de183dca18da
  - Stop-switch credential pointed at the new mandate: https://ccdexplorer.io/testnet/transaction/1cd31e3cc4361096861b8b35363447f1b949658ca272aaeaa72cbd4a9b1ae093
  - 4.30 EUDemo inside the limits: https://ccdexplorer.io/testnet/transaction/56b1ab903ccf98fbc86c7560341432ed5acba45a8d79b71e926e54d6861080b4
  - 22.40 EUDemo over the per-payment limit, approved in the wallet: https://ccdexplorer.io/testnet/transaction/51d3a2c9b353beebbcaad7d6795f4dc519ac45d3adfe44d0580f2cba72dc2ee6
  - 6.40 EUDemo, delivery short: https://ccdexplorer.io/testnet/transaction/3fb4427b365a36e3a71a0c05c05b24ad70d5c2b5943f2466e0b0382f319611f9
    refund of 3.20 EUDemo after the owner approved the request: https://ccdexplorer.io/testnet/transaction/6e56ecba31a793bd1cdb467b06723889df5aa5a58922c55125e75959d9431b17
  - 12.00 EUDemo for wine after an 18+ proof: https://ccdexplorer.io/testnet/transaction/7c83df7768c9daa1b96edbde17959e0861dc44e62fed5028b975866f873b8888
  - Stop and Resume signed in the wallet; cigarettes and groceries-while-stopped refused; 11 receipts verified against the chain
  - AP2 + witnessed log, live (18 Nov): a 4.30 EUDemo payment where the merchant required a closed AP2 payment
    mandate (issued by the owner's CIS-4 registry key, verified per payment) and the agent required FreshMart's
    log checkpoint to be cosigned by a pinned C2SP witness (cosigned at size 103):
    https://ccdexplorer.io/testnet/transaction/e6f0490199272a19d1db3bd4bc4b8abba789210dcd80e630f6bc56eb69462ed1
