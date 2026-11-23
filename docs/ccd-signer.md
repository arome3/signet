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

## Setup

`ccd-signer` runs as its own process on its own Node.js: 22.23.4 or later (Signet itself still runs on Node 20
or later). A second Node from a version manager is fine; Signet starts the signer on the Node next to its bin.

1. Install the kit's config manager and signer under that Node (from npm, or from the
   [release assets](https://github.com/Concordium/ccd-agent-kit/releases) after checking the `.sha256`):

   ```sh
   nvm install 24 && nvm exec 24 npm install --global @ccd-agent-kit/ccd-config-manager @ccd-agent-kit/ccd-signer
   ```

   The native `pcsclite` module is only needed for a YubiKey; software keys work without it. If its build fails
   on macOS with `'memory' file not found`, rerun the install with `SDKROOT="$(xcrun --show-sdk-path)"`.

2. Put the agent's key into encrypted storage. You choose the password at a hidden prompt; it never appears
   in a command, a file, or Signet:

   ```sh
   ccd-config-manager storage init --storage encrypted-file
   ccd-config-manager signing-key import --backend software --file keys/agent.export --label signet-agent
   ccd-config-manager account credentials refresh --address <AGENT_ACCOUNT> --network testnet
   ```

   Once the import is checked (below), the plaintext export can leave the machine.
   A YubiKey 5 (firmware 5.7.4 or later, Ed25519 in PIV) works too. A new key on the device has no authority
   over the existing account until an on-chain credential update adds it, so importing is the simplest route
   for an account that already exists.

3. In `.env`:

   ```sh
   AGENT_SIGNER=ccd-signer
   AGENT_ACCOUNT=<the agent's account address>
   CCD_SIGNER_MCP_BIN=<absolute path, e.g. ~/.nvm/versions/node/v24.x/bin/ccd-signer-mcp>
   # CCD_SIGNER_TRANSPORT=mcp   (default) or cli
   # CCD_SIGNER_KEY=0:0         credential:key, when the account has more than one
   ```

4. Check it without sending anything: `npm run ccd-signer:check` signs one badge-proof message and one
   payment (never submitted) through `ccd-signer` and checks both against the account's keys on chain.

5. Start Signet as usual (`npm run agent:live`, `npm run app`, `npm run mcp` with `SIGNET_MODE=live`). It starts
   `ccd-signer-mcp` and prints the signer's instance status. Encrypted keys are locked per signer process, so
   unlock that running instance once, from another terminal:

   ```sh
   ccd-config-manager service signer instances
   ccd-config-manager service signer unlock --instance <id>
   ```

   Until it is unlocked the agent signs nothing: a run prints the unlock command and waits
   (`CCD_SIGNER_UNLOCK_WAIT_SECONDS`, default 300), then refuses to pay (fail closed).

`CCD_SIGNER_TRANSPORT=cli` runs `ccd-signer` once per signature instead. That suits a YubiKey unlocked once
with `ccd-config-manager device unlock`. With software keys the MCP transport is the one to use.

## Limits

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
  `ccd-signer`: tx 1d29353d61095dea1595ae177a90ca9a2e66fa32a7269d70a03502fda8707354 (finalized).
