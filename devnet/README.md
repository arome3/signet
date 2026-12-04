# Signet on devnet: Protocol-Level Locks

Concordium's simple locks (devnet P11 now, testnet expected Jan 2027) hold an owner's PLT funds on the owner's
own account under rules the chain enforces. Signet compiles the owner-signed mandate into one lock
(`src/core/plock.ts`), so the spending limits stop being client-side only.

This folder is a separate package: it pins `@concordium/web-sdk@13.0.0-alpha.2` (the root project keeps the
stable SDK). Install here only: `npm install` inside `devnet/`.

## Run

From `devnet/` (uses the root project's `tsx`):

```
npx tsx lock.ts status
npx tsx lock.ts plan [--amount 5000] [--expiry 2026-12-01T00:00:00Z]
npx tsx lock.ts create [--send]
npx tsx lock.ts send --lock <id> --amount 150 [--to <merchant account>] [--send]
npx tsx lock.ts release --lock <id> --amount 150 [--send]
npx tsx lock.ts cancel --lock <id> [--send]
```

- `status`: CCD and token balances (balance, available, amounts held by locks) of the owner, agent and merchant
  accounts, the chain's maximum lock duration, and every lock on chain that names one of them.
- `plan`: reads the signed mandate (`SIGNET_MANDATE`, default `../out/mandate.signed.json`; a sample tDKK
  mandate for the devnet accounts when absent) and prints the lock spec, or the reasons it is refused.
- `create`, `send`, `release`, `cancel`: build the real TokenUpdate transaction, print a summary, and dry-run it
  on the node (fee CCD is minted inside the dry run only). Nothing is signed or sent without `--send`, and
  `--send` stops first when the sender lacks CCD for the fee or the tokens to fund.

Amounts are atomic units of the token: tDKK has 2 decimals (150 = 1.50 tDKK), IMT has 6.

Env: `DEVNET_OWNER_KEYS`, `DEVNET_AGENT_KEYS`, `DEVNET_MERCHANT_KEYS` (wallet export paths; default
`../keys/devnet-<role>.export`). Only `.value.address` is read, except that `--send` builds a signer for the
sending account. Keys are never printed. Also `DEVNET_GRPC_HOST`/`DEVNET_GRPC_PORT`, `DEVNET_TOKEN` (sample
mandate asset, default tDKK), `SIGNET_LOCK_RECIPIENTS` (comma-separated merchant accounts), `SIGNET_LOCK_ID`.

## Grants

| Grant     | Holder | Meaning |
|-----------|--------|---------|
| `fund`    | owner  | Move tokens from the owner's free balance into the lock (they stay on the owner's account, but the owner can no longer spend them). |
| `send`    | agent  | Pay locked funds to a listed recipient (a merchant account) only. The agent's only power. |
| `release` | owner  | Return locked funds to the owner's free balance. |
| `cancel`  | owner  | End the lock; all remaining funds become free again. After expiry the protocol lets anyone cancel. |

Recipients are always an explicit list (never `any`); the agent itself and the owner are refused as recipients.
The lock's metadata carries the mandate hash, binding it to the published mandate. Per-payment and daily limits,
categories and consent rules are not expressible in a simple lock; Signet still enforces those merchant-side.

## Blocked until devnet funds arrive

All three devnet accounts hold 0 CCD and no tokens. Until then:
- `status`, `plan` and every dry run work. The `lockCreate` part of `create` dry-runs OK; `create + fund`
  is rejected in the dry run with `tokenBalanceInsufficient` (the owner holds no tDKK).
- Nothing can be sent: the owner needs CCD for fees and tDKK (or IMT) to fund; the agent needs CCD to pay the
  fee for `send` (or a sponsor).
- `send`/`release` against a real Signet lock need one to exist first.
