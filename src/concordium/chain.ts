import { AccountAddress, BlockHash, TransactionEventTag, TransactionHash, TransactionKindString, TransactionStatusEnum, type ConcordiumGRPCClient } from "@concordium/web-sdk";
import { decodeMemo, decodeMemoBlob } from "../core/memo.js";
import type { ChainReader } from "../core/types.js";
import type { AccountTxView, SpendChainReader } from "../core/spendproof.js";
import type { LiveConfig } from "./config.js";

/**
 * Reads finalized transactions over gRPC for receipt verification: RegisterData payloads (Signet
 * anchors), and x402 payments as PLT TokenTransfer events or native CCD transfers (asset "CCD"). Anything not finalized, not of the expected
 * kind, or not understood by this SDK version reads as "not found", so receipt checks fail closed.
 *
 * Status: written against @concordium/web-sdk 12 types; not yet run against testnet.
 */
export class ConcordiumChainReader implements ChainReader {
  readonly network: string;
  constructor(cfg: LiveConfig, private readonly grpc: ConcordiumGRPCClient) {
    this.network = cfg.caip2;
  }

  private async finalizedSummary(txHash: string): Promise<Record<string, any> | undefined> {
    try {
      const st = await this.grpc.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      if (st.status !== TransactionStatusEnum.Finalized) return undefined;
      return (st.outcome?.summary ?? undefined) as Record<string, any> | undefined;
    } catch {
      return undefined;
    }
  }

  async txBlock(txHash: string) {
    try {
      const st = await this.grpc.getBlockItemStatus(TransactionHash.fromHexString(txHash));
      if (st.status !== TransactionStatusEnum.Finalized || !st.outcome) return undefined;
      const info = await this.grpc.getBlockInfo(st.outcome.blockHash);
      return { hash: BlockHash.toHexString(st.outcome.blockHash), height: BigInt(info.blockHeight), time: new Date(info.blockSlotTime).getTime() };
    } catch {
      return undefined;
    }
  }

  async registeredData(txHash: string) {
    const s = await this.finalizedSummary(txHash);
    if (s?.transactionType !== TransactionKindString.RegisterData || !s.sender || typeof s.dataRegistered?.data !== "string") return undefined;
    return { sender: AccountAddress.toBase58(s.sender), data: new Uint8Array(Buffer.from(s.dataRegistered.data, "hex")) };
  }

  async transfers(txHash: string) {
    const s = await this.finalizedSummary(txHash);
    // Native CCD (x402 asset "CCD"): a simple transfer, amount in microCCD.
    if ((s?.transactionType === TransactionKindString.Transfer || s?.transactionType === TransactionKindString.TransferWithMemo) && s.sender && s.transfer?.to) {
      if (s.transfer.tag !== TransactionEventTag.Transferred) return undefined;
      const memo = typeof s.memo?.memo === "string" ? decodeMemoBlob(Buffer.from(s.memo.memo, "hex")) : undefined;
      return [{ from: AccountAddress.toBase58(s.sender), to: AccountAddress.toBase58(s.transfer.to), asset: "CCD", amount: String(s.transfer.amount?.microCcdAmount ?? s.transfer.amount?.value ?? s.transfer.amount), memo }];
    }
    if (s?.transactionType !== TransactionKindString.TokenUpdate || !Array.isArray(s.events)) return undefined;
    const out: { from: string; to: string; asset: string; amount: string; memo?: string }[] = [];
    for (const ev of s.events) {
      if (!ev || ev.tag !== TransactionEventTag.TokenTransfer || !ev.from?.address || !ev.to?.address) continue;
      const memo = ev.memo?.content instanceof Uint8Array ? decodeMemo(ev.memo.content) : undefined;
      out.push({ from: AccountAddress.toBase58(ev.from.address), to: AccountAddress.toBase58(ev.to.address), asset: String(ev.tokenId?.value ?? ev.tokenId), amount: String(ev.amount?.value), memo });
    }
    return out;
  }
}

/**
 * Chain reads for spend proofs: the account's next nonce (only when all its transactions are final) and,
 * per transaction, its sender, block height, block time and transfers. Not yet run against testnet.
 */
export class ConcordiumSpendReader extends ConcordiumChainReader implements SpendChainReader {
  private readonly blocks = new Map<string, { height: bigint; time: number }>();
  constructor(cfg: LiveConfig, private readonly g: ConcordiumGRPCClient) {
    super(cfg, g);
  }

  async nextNonce(account: string): Promise<bigint | undefined> {
    const n = await this.g.getNextAccountNonce(AccountAddress.fromBase58(account));
    return n.allFinal ? n.nonce.value : undefined;
  }

  async accountTx(txHash: string): Promise<AccountTxView | undefined> {
    const st = await this.g.getBlockItemStatus(TransactionHash.fromHexString(txHash));
    if (st.status !== TransactionStatusEnum.Finalized || !st.outcome) return undefined;
    const s = st.outcome.summary as Record<string, any>;
    if (!s?.sender) return undefined;
    const key = BlockHash.toHexString(st.outcome.blockHash);
    let b = this.blocks.get(key);
    if (!b) {
      const info = await this.g.getBlockInfo(st.outcome.blockHash);
      b = { height: BigInt(info.blockHeight), time: new Date(info.blockSlotTime).getTime() };
      this.blocks.set(key, b);
    }
    const transfers = (await this.transfers(txHash)) ?? [];
    // RegisterData (delegation anchors): the registered bytes, as hex.
    const reg = s.transactionType === TransactionKindString.RegisterData ? await this.registeredData(txHash).catch(() => undefined) : undefined;
    return {
      sender: AccountAddress.toBase58(s.sender),
      blockHeight: b.height,
      blockTime: b.time,
      transfers: transfers.map(({ from, to, asset, amount }) => ({ from, to, asset, amount })),
      ...(reg ? { registered: Buffer.from(reg.data).toString("hex") } : {}),
    };
  }
}
