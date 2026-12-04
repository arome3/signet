# The agent's key in Concordium's ccd-signer

By default the live agent signs with a wallet export on disk (`AGENT_WALLET_FILE`). With
`AGENT_SIGNER=ccd-signer` the key moves into `ccd-signer` from Concordium's
[CCD Agent Kit](https://github.com/Concordium/ccd-agent-kit). That signer is the only process that holds the
key, a person unlocks it, and it decodes every transaction before signing it. Signet then keeps only the
agent's address.

## What Signet does with it

The agent signs three kinds of thing: payments (x402 transfers), badge proofs (account messages), and anchors
(RegisterData). For each one Signet:

1. gives `ccd-signer` the whole unsigned transaction (canonical block-item hex) or the exact message bytes,
   never a bare digest, so the signer sees what it signs;
2. refuses to sign any digest other than the one for what it showed (`ccd_signer_digest_not_reviewed`), and
   uses each review once;
3. checks the returned signature against the account's keys on chain (`ccd_signer_signature_invalid`).

The code is in `src/concordium/reviewed-signer.ts` (the checks, browser-safe) and
`src/concordium/ccd-signer.ts` (the MCP and CLI transports). The x402 client and the payment flow are unchanged.

## Who does this

Only whoever runs the agent process, once. The owner never handles the agent's key: they sign the mandate and
approve in their own wallet. A company hosting agents for many owners would hold keys the same way (or in a
wallet-as-a-service such as DFNS, through the same `ReviewingSigner` interface) and unlock once per server start.

## Setup

`ccd-signer` runs on its own Node.js, 22.23.4 or later (Signet itself runs on Node 20 or later). A second Node
from a version manager is fine; Signet starts the signer on the Node next to it.

1. Install the kit once (from npm, or from the
   [release assets](https://github.com/Concordium/ccd-agent-kit/releases) after checking the `.sha256`):

   ```sh
   nvm install 24 && nvm exec 24 npm install --global @ccd-agent-kit/ccd-config-manager @ccd-agent-kit/ccd-signer
   ```

   The native `pcsclite` module is only needed for a YubiKey; software keys work without it. If its build fails
   on macOS with `'memory' file not found`, put `SDKROOT="$(xcrun --show-sdk-path)"` in front of the install.

2. In a terminal: `npm run signer:setup`. It finds the kit, sets up the encrypted key storage (you choose its
   password at the kit's own prompt), imports the agent's key from `AGENT_WALLET_FILE`, checks it is one of the
   account's keys on chain, reads the account's keys for the signer, and sets `.env` (`AGENT_SIGNER`,
   `AGENT_ACCOUNT`, `CCD_SIGNER_MCP_BIN`; the old `.env` is backed up in `out/`). Steps already done are skipped.
   Passwords go to the kit, never to Signet, and nothing is sent on chain.

3. `npm run ccd-signer:check` asks for the storage password to unlock, then signs one badge-proof message and one
   payment (never submitted) in `ccd-signer` and checks both against the account's keys on chain. Once it passes,
   Signet no longer needs the wallet export; keep it offline as the backup.

## Each run

Encrypted keys are locked per signer process, so each run (`npm run agent:live`, `npm run app -- --live`) starts
by unlocking: at a terminal, the kit's own password prompt appears right there. Without a terminal, the run
prints the unlock command for another terminal and waits (`CCD_SIGNER_UNLOCK_WAIT_SECONDS`, default 300):

```sh
ccd-config-manager service signer unlock --instance <id>
```

If it stays locked the run refuses to start; nothing is signed (fail closed). `npm run app` stays up, so its key
is unlocked once per session, and the owner page shows the agent key's state next to Stop: key file, unlocked, or
locked with the command to unlock it. `npm run mcp` (stdio) does not prompt; its first signature waits for the
unlock instead.

Manual equivalent of `signer:setup`: `ccd-config-manager storage init --storage encrypted-file`, then
`signing-key import --backend software --file keys/agent.export --label signet-agent`, then
`account credentials refresh --address <AGENT_ACCOUNT> --network testnet`, then the three `.env` lines
(`# CCD_SIGNER_TRANSPORT=mcp` or `cli`, `# CCD_SIGNER_KEY=0:0` when the account has more than one key).

`CCD_SIGNER_TRANSPORT=cli` runs `ccd-signer` once per signature instead. That suits a YubiKey unlocked once
with `ccd-config-manager device unlock`. With software keys the MCP transport is the one to use.

## Limits

- The key is imported from a wallet export, so a plaintext copy existed once. The stronger route is a key made
  inside the signer (`ccd-config-manager signing-key generate`, or on a YubiKey where unlocking is a touch) and
  added to the agent's account by an on-chain credential update. Not built yet: it changes the account's keys.

- Approval-request anchors (`OWNER_APPROVAL=wallet`) are sent by the sponsor or owner key when one is
  configured. If the agent's account is the only one, those anchors go through the Concordium SDK's own
  signing path, which this adapter does not see, so they are refused rather than signed blind.
- A sponsor key held in `ccd-signer` is not supported yet; give the sponsor as a key file.
- Checked so far (23 Nov 2026, `ccd-signer` 0.0.1 on Node 24.19): the real signer's `describe` decodes the hex
  Signet sends for an EUDemo payment, a CCD payment and an anchor to the exact token, amount, recipient, memo,
  sponsor and nonce; `ccd-signer-mcp` starts from Signet, accepts its `sign_transaction` and `sign_message` calls,
  and refuses them until the agent's key is imported and the instance unlocked. With the testnet agent's key imported
  and unlocked, `npm run ccd-signer:check` passed: a badge-proof message and a sponsored EUDemo payment were signed
  in `ccd-signer` and verified against the account's on-chain key (nothing was sent). Then a live purchase
  (`npm run agent:live`, Claude, FreshMart) waited for the unlock, and paid 4.3 EUDemo with the order memo, signed in
  `ccd-signer`: tx 1d29353d61095dea1595ae177a90ca9a2e66fa32a7269d70a03502fda8707354 (finalized). The inline unlock
  (the kit's password prompt inside `npm run ccd-signer:check`, no second terminal) was then tried in a real terminal
  and passed.
