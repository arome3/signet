/**
 * The EIP-3009 nonce that names a Signet order on an EVM chain: keccak256("signet:<orderHash>").
 * Kept apart from core/evm.ts (which signs, and needs Node's crypto) so browsers can verify receipts.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { orderMemo } from "./memo.js";

export const evmOrderNonce = (orderHash: string): string => {
  const h = keccak_256(new TextEncoder().encode(orderMemo(orderHash)));
  return "0x" + Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
};
