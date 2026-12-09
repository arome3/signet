import { AccountAddress, DataBlob, TransactionExpiry, TransactionHash, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import type { AnchorReceipt, AnchorSink } from "../core/anchor.js";
import { reviewed } from "./reviewed-signer.js";
import { explorerTx, type LiveConfig, type LoadedAccount } from "./config.js";

const ab = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

/**
 * Sends one `RegisterData` from `sender` (not waiting for finality). A key in ccd-signer is shown the
 * transaction itself first, as for every transaction Signet signs; any other signer signs it directly.
 */
export async function sendRegisterData(grpc: ConcordiumGRPCClient, sender: LoadedAccount, data: Uint8Array, expiryMinutes = 5): Promise<TransactionHash.Type> {
  const { nonce } = await grpc.getNextAccountNonce(sender.accountAddress);
  const built = Transaction.registerData({ data: new DataBlob(ab(data)) })
    .addMetadata({ sender: sender.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(expiryMinutes) })
    .build();
  reviewed(sender.signer)?.reviewTransaction(built);
  return grpc.sendTransaction(Transaction.finalize(await Transaction.sign(built, sender.signer)));
}

/**
 * Registers Signet anchors with a `RegisterData` transaction. If a sponsor account is given,
 * the transaction is built as a V1 sponsored transaction (sender signs, sponsor co-signs and pays),
 * so an agent account can anchor its log without holding CCD.
 */
export class ConcordiumAnchorSink implements AnchorSink {
  readonly network: string;
  constructor(
    private readonly cfg: LiveConfig,
    private readonly grpc: ConcordiumGRPCClient,
    private readonly sender: LoadedAccount,
    private readonly sponsor?: LoadedAccount,
  ) {
    this.network = cfg.caip2;
  }

  async register(data: Uint8Array): Promise<AnchorReceipt> {
    let hash: TransactionHash.Type;
    if (this.sponsor && reviewed(this.sponsor.signer)) throw new Error("a sponsor key in ccd-signer is not supported yet; give the sponsor as a key file");
    if (this.sponsor) {
      const { nonce } = await this.grpc.getNextAccountNonce(this.sender.accountAddress);
      const metadata = { sender: this.sender.accountAddress, nonce, expiry: TransactionExpiry.futureMinutes(5) };
      let signable;
      signable = Transaction.registerData({ data: new DataBlob(ab(data)) }).addMetadata(metadata).addSponsor(AccountAddress.fromBase58(this.sponsor.address)).build();
      reviewed(this.sender.signer)?.reviewTransaction(signable); // a key in ccd-signer sees the transaction itself
      signable = await Transaction.sign(signable, this.sender.signer);
      signable = await Transaction.sponsor(signable as never, this.sponsor.signer);
      hash = await this.grpc.sendTransaction(Transaction.finalize(signable));
    } else {
      hash = await sendRegisterData(this.grpc, this.sender, data);
    }
    await this.grpc.waitForTransactionFinalization(hash, 60_000);
    const hex = TransactionHash.toHexString(hash);
    return { txHash: hex, network: this.network, explorerUrl: explorerTx(this.cfg, hex) };
  }
}
