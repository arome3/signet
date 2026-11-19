# x402 `auth-capture` on Concordium (Protocol-Level Locks)

Signet's pay on delivery is the x402 `auth-capture` scheme, escrow flow
([x402-foundation/x402, specs/schemes/auth-capture](https://github.com/x402-foundation/x402/tree/main/specs/schemes/auth-capture),
scheme v1.1), bound to Concordium's Protocol-Level Locks instead of an EVM escrow contract.
The scheme says every network binding MUST specify eight things. This file is that specification.
Code: `src/core/hold.ts` (terms, checks), `src/buyer/agent.ts` (authorize, capture), `src/seller/merchant.ts`
(settle, void, refund), `devnet/lock.ts` (live devnet transactions), `formal/SignetHold.tla` (model-checked).

Locks are on Concordium devnet (protocol 11) today and reach testnet as simple locks in January 2027.
Until then the binding runs live on devnet and offline against the mock chain; on testnet Signet uses the
`exact` scheme (the scheme's `authorization` flow equivalent: no hold, protection from the signed promise,
delivery note, complaint and refund).

## Payment requirements

```json
{
  "scheme": "auth-capture",
  "network": "ccd:<genesis hash prefix>",
  "asset": "<PLT token id>",
  "amount": "<atomic units: the order total>",
  "payTo": "<merchant's Concordium account>",
  "maxTimeoutSeconds": 120,
  "extra": {
    "paymentFlow": "escrow",
    "captureDeadline": 1800000000,
    "refundDeadline": 1800086400,
    "feePayer": "<merchant's sponsor account>",
    "memo": "signet:<orderHash>",
    "hold": { "arbiter": "<arbiter account>", "until": 1800000000000, "orderHash": "<orderHash>", "refundUntil": 1800086400000 }
  }
}
```

`captureDeadline` and `refundDeadline` are the scheme's own fields (absolute Unix seconds). `hold` carries the
binding's terms. The agent refuses requirements whose fields disagree with each other or with the
merchant-signed offer (`auth_capture_deadline_mismatch`, `auth_capture_not_escrow`,
`auth_capture_refund_deadline`, `hold_terms_not_promised`, `payment_scheme_not_promised`).

## The eight binding points

| # | The scheme asks | Concordium binding |
| --- | --- | --- |
| 1 | **Hold / settlement mechanism**: how funds are reserved, captured, voided, refunded; how deadlines are enforced | A Protocol-Level Lock on the payer's account: one recipient (the merchant), one token, amount = order total, expiry = `captureDeadline`. Capture = a lock *send* to the merchant; void = a lock *release* back to the payer; reclaim = *cancel* after expiry (the chain allows it to anyone, and funds go only to the owner). Refund = an ordinary transfer from the merchant with memo `signet-refund:<orderHash>`. The chain enforces the capture deadline (expiry). The merchant enforces `refundDeadline`: a complaint after it is refused with `refund_window_closed`. |
| 2 | **Client authorization format**; how the payment's identity derives from it | The payload is the payer's signed, unsubmitted lock-create transaction (sponsored: the merchant pays the fee). Identity = the order hash: it is in the lock's metadata (`signet.order`), in the capture memo `signet:<orderHash>`, and the transaction's account nonce makes it single-use (the spend proof requires it to be the payer's next nonce). |
| 3 | **Operator model**: who drives each operation; which the facilitator relays | Grants written into the lock at creation, checked by the merchant before it submits: payer = fund, send (capture); merchant = release (void); named arbiter = send, release (a ruling either way). The merchant can never send to itself, so capture is **initiated** by the server (its signed delivery note, or usage note for metered work) and **executed** by the payer's send grant, or by the arbiter if the payer stalls. This is a deliberate difference from the EVM binding's server-driven capture: the merchant cannot take more than the payer or the arbiter releases to it. The facilitator relays only the authorize (submitting the lock-create). Later operations go out of band, as the scheme allows. |
| 4 | **Server consent**: how relayed lifecycle operations are authenticated as the server's | Capture follows the merchant-signed delivery note (signature by its badge account, over the order hash and delivered lines). The payer captures exactly `captureAmount(total, shortfall)`. The merchant's `/orders/:id/capture` reads the lock and refuses a short capture (`capture_short`). Void is the merchant's own release transaction, signed by its account. |
| 5 | **Replay protection**: making repeatable operations single-use per consent | Each lock send/release is an account transaction with that account's next nonce (the chain never accepts a nonce twice). The lock's amount only decreases, and a capture is checked against what is left (`captured = held - remaining`). Delivery notes and rulings name the order hash, and each order is captured once (`h.captured` is final). |
| 6 | **Per-operation verification and settlement** | *Authorize*: `checkHold` (owner = payer, token, single recipient = merchant, amount = total, expiry >= deliverBy + appeal window, metadata = order hash, payer cannot release or cancel, merchant cannot send, cancel or fund, no unknown grantee) plus every Signet payment check (mandate credential, spend proof, signed request, approval, age proof). The merchant submits only then. *Capture*: the payer runs `checkHold` again on the live lock, sends, logs, then tells the merchant, which re-reads the lock. *Void*: the merchant releases exactly what remains after a full capture. *Reclaim*: anyone after expiry. *Refund*: the receipt verifier checks the refund transfer's memo. |
| 7 | **Refund funding**: who supplies refund liquidity (never the facilitator unexpectedly) | The merchant, from its own account. With a refund bond (`promise.bonded`) the merchant locks the refundable amount for the buyer right after payment, so a refund cannot fail for lack of funds. With a hold, a short delivery needs no refund at all: the payer captures less and the rest is released. |
| 8 | **Sync capture-and-void**: one settle that captures part and releases the rest | `/orders/:id/capture` does it in one request: after verifying the capture it releases the remainder at once (`releaseTx`). For metered sessions (the `upto` pattern on a lock), `/orders/:id/close` signs the usage note, the payer captures the used units, and the merchant releases the rest. |

## What is checked formally

`formal/SignetHold.tla` (TLC) models holds and metered sessions with a stalling or lying payer, a
merchant that tries to over-capture, the arbiter and expiry: no lock pays out more than it holds, the
merchant never receives more than was held, and money is conserved. A variant with the merchant given a
send grant fails as expected (`hold-FALSE.cfg`).

## Differences from the EVM binding, stated plainly

- **Capture is executed by the payer or the arbiter, not the operator.** On EVM the operator captures with
  the receiver's consent. Here the chain cannot let a merchant capture *only up to what it delivered*, so
  the payer executes the capture against the merchant's signed note. The arbiter covers a payer that does
  not capture.
- **No operator fee fields** (`feeRecipient`, `minFeeBps`, `maxFeeBps`). The merchant pays the transaction
  fees as sponsor. A clearing fee, if any, is a separate line on the merchant's invoice, not a lock field.
- **`charge` (the `authorization` flow)** is Signet's `exact` payment with an order memo.

## On EVM chains (Base, XDC): the official escrow, with Signet as the operator's rulebook

On EVM, Signet uses the scheme's EVM binding as written: the v1.1 `AuthCaptureEscrow`
(`0xf96815976523E00e65Be8f34cA5e64b4f41EB19c`), the ERC-3009 token collector, a `ReceiveWithAuthorization`
signed by the payer whose nonce is the payer-agnostic `getHash`. `src/core/escrow.ts` computes `PaymentInfo`, its
hash and the signature nonce. They match the deployed contract's own `getHash` and `PAYMENT_INFO_TYPEHASH`,
read with `eth_call` on Base Sepolia, and that vector is pinned in `test/escrow.test.ts`.

What Signet decides is **who the operator is**. The escrow lets only `PaymentInfo.operator` capture, so a
merchant-operator could take the whole hold whatever it delivered. In Signet the operator is the arbiter the
merchant's signed offer names, running `SignetEscrowOperator` (`src/evm/escrow-operator.ts`):

| Operation | Signet's rule |
| --- | --- |
| `authorize` | Only a payload that passes the scheme's verification steps 1-13, with this operator, zero fees (`minFeeBps = maxFeeBps = 0`, no fee receiver) and `salt` = the order's nonce, so the hold names the order on chain; always the full amount |
| `capture` | Only on the payer's own signed instruction (EIP-191, over the payment hash, the amount and the order), for the price of what the merchant's signed delivery note says arrived; then `void` returns the rest to the payer in the same request (the scheme's capture-and-void) |
| `refund` | Not offered by the operator: it holds no funds of its own |
| `reclaim` | The payer's own, after `captureDeadline`, as the escrow allows; the operator cannot stop it |

`extra`: `operatorType: "delegated"`, no `receiverAuthorizer`, so the facilitator relays only
`authorize`. The lifecycle runs out of band under the rules above (`captureMode: "deferred"`), as the scheme
allows for this operator type. Receipts check an EVM hold like a Concordium lock: the `PaymentAuthorized`
event names the payer, receiver, token, amount and the order's salt.

In the purchase flow, the merchant's signed offer names the operator (`promise.operator`, in the order hash),
and the agent refuses an escrow whose `captureAuthorizer` is anyone else. At delivery the agent re-derives
the payment hash from the operator's `PaymentInfo`. It checks payer, receiver, token, order salt, deadline
and the amount held, then signs the capture for the price of what arrived. The merchant reads what it was
paid from the escrow (`refundableAmount`).

Status: offline, the escrow is modelled with the contract's checks (operator-only lifecycle, expiries,
capturable and refundable amounts, single-use nonce, payer reclaim). An agent governed from Concordium
pays BaseCafe on delivery end to end (`test/escrow.test.ts`). The live adapter reads holds and escrow
state. Submitting `authorize`, `capture` and `void` from a live operator needs an EVM transaction
signer and the arbiter's funded account, so it has not run on chain.
