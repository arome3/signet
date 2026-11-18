/**
 * Paying on an EVM chain (Base) for an external agent whose identity, mandate and Stop live on Concordium.
 *
 * x402 `exact` on EVM: the agent signs an EIP-3009 transferWithAuthorization for USDC (EIP-712 typed data)
 * and the merchant (or its facilitator) submits it. No new dependency: Keccak-256 and recoverable secp256k1
 * signatures are the ones core/secp256k1.ts already uses for CIS-8.
 *
 * Signet's bindings on top:
 *   - the authorization's `from` is the agent's own EVM key (the key the owner bound in CIS-8), so the
 *     payer is the authority that signed the order;
 *   - its 32-byte `nonce` is keccak256("signet:<orderHash>"): the payment names its order on chain, and the
 *     token contract itself refuses a second payment for the same order (EIP-3009 nonces are single-use);
 *   - spending on Base is read from the chain's Transfer logs for that address, which no one can hide, so a
 *     merchant counts the agent's Base spending alone (and adds its Concordium spending, one budget).
 */
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { ethAddress, keccak256, parseSignature65, recoverPublicKey, signDigest } from "./secp256k1.js";
import { evmOrderNonce } from "./evm-order.js";

export const BASE_SEPOLIA = "eip155:84532";
/** USDC on Base Sepolia (Circle), and its EIP-712 domain name/version. */
export const USDC_BASE_SEPOLIA = { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", name: "USDC", version: "2", decimals: 6 } as const;

export const XDC_MAINNET = "eip155:50";
export const XDC_APOTHEM = "eip155:51";

/**
 * EVM networks Signet's external agents can pay on (x402 exact, USDC by EIP-3009). Token domain
 * name/version listed here are what the network's docs publish; live code re-reads name() and version()
 * from the token contract before the first payment and refuses on any difference (src/evm/live.ts).
 * XDC: the network XDC AI (x402 agent-payments marketplace, Concordium-verified agents) settles on; USDC
 * address and the EIP-712 name "USDC" from XDC AI's published constants. Apothem has no published USDC:
 * set EVM_USDC to a test token there.
 */
export interface EvmNetwork {
  caip2: string;
  name: string;
  chainId: bigint;
  rpc: string;
  explorerTx: (h: string) => string;
  usdc?: { address: string; name: string; version?: string; decimals: number };
  /** A public x402 facilitator for this network, if one is published. */
  facilitator?: string;
}
export const EVM_NETWORKS: Record<string, EvmNetwork> = {
  [BASE_SEPOLIA]: { caip2: BASE_SEPOLIA, name: "Base Sepolia", chainId: 84532n, rpc: "https://sepolia.base.org", explorerTx: (h) => `https://sepolia.basescan.org/tx/${h}`, usdc: USDC_BASE_SEPOLIA, facilitator: "https://x402.org/facilitator" },
  [XDC_MAINNET]: { caip2: XDC_MAINNET, name: "XDC Network", chainId: 50n, rpc: "https://erpc.xinfin.network", explorerTx: (h) => `https://xdcscan.io/tx/${h}`, usdc: { address: "0xfA2958CB79b0491CC627c1557F441eF849Ca8eb1", name: "USDC", decimals: 6 }, facilitator: "https://public-facilitator.xdcai.tech" },
  [XDC_APOTHEM]: { caip2: XDC_APOTHEM, name: "XDC Apothem", chainId: 51n, rpc: "https://rpc.apothem.network", explorerTx: (h) => `https://apothem.xdcscan.io/tx/${h}` },
};

export function evmNetwork(caip2: string): EvmNetwork {
  const n = EVM_NETWORKS[caip2];
  if (!n) throw new Error(`unknown EVM network ${caip2}`);
  return n;
}

export interface Eip712Domain {
  name: string;
  version: string;
  chainId: bigint;
  verifyingContract: string;
}

export interface TransferAuthorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  /** 0x-prefixed 32 bytes. */
  nonce: string;
}

const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const k = (s: string) => keccak256(Buffer.from(s, "utf8"));
const word = (n: bigint) => {
  if (n < 0n || n >= 1n << 256n) throw new Error("uint256 out of range");
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
};
const addressWord = (a: string) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`not an address: ${a}`);
  return Buffer.concat([Buffer.alloc(12), Buffer.from(a.slice(2), "hex")]);
};
const bytes32 = (h: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error("not bytes32");
  return Buffer.from(h.slice(2), "hex");
};

export const EIP712_DOMAIN_TYPEHASH = hex(k("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));
export const TRANSFER_WITH_AUTHORIZATION_TYPEHASH = hex(k("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"));

export function domainSeparator(d: Eip712Domain): Uint8Array {
  return keccak256(Buffer.concat([bytes32(EIP712_DOMAIN_TYPEHASH), keccak256(Buffer.from(d.name, "utf8")), keccak256(Buffer.from(d.version, "utf8")), word(d.chainId), addressWord(d.verifyingContract)]));
}

export function authorizationDigest(a: TransferAuthorization, d: Eip712Domain): Uint8Array {
  const struct = keccak256(
    Buffer.concat([bytes32(TRANSFER_WITH_AUTHORIZATION_TYPEHASH), addressWord(a.from), addressWord(a.to), word(BigInt(a.value)), word(BigInt(a.validAfter)), word(BigInt(a.validBefore)), bytes32(a.nonce)]),
  );
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSeparator(d), struct]));
}

/** 65-byte r || s || v (v = 27 + recovery id), 0x-prefixed, as EIP-3009 contracts take it. */
export function signAuthorization(a: TransferAuthorization, d: Eip712Domain, privateKeyHex: string): string {
  const sig = signDigest(authorizationDigest(a, d), Buffer.from(privateKeyHex, "hex"));
  return hex(Buffer.concat([word(sig.r), word(sig.s), Buffer.from([27 + sig.recovery])]));
}

/** The address that signed the authorization, or undefined (malformed or unrecoverable). */
export function authorizationSigner(a: TransferAuthorization, d: Eip712Domain, signature: string): string | undefined {
  try {
    const sig = parseSignature65(Buffer.from(signature.replace(/^0x/, ""), "hex"));
    if (!sig) return undefined;
    const pub = recoverPublicKey(sig, authorizationDigest(a, d), false);
    return pub ? ethAddress(pub) : undefined;
  } catch {
    return undefined;
  }
}

/** The EIP-3009 nonce that names a Signet order on chain (browser-safe module, re-exported here). */
export { evmOrderNonce } from "./evm-order.js";

export const sameAddress = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Base spending of an address from the chain's Transfer logs (complete by construction: logs are public). */
export interface EvmSpendReader {
  /** Outgoing transfers of `token` from `address` since `sinceMs`, or undefined when the chain cannot be read. */
  transfersFrom(address: string, token: string, sinceMs: number): Promise<{ amount: bigint; time: number }[] | undefined>;
}

/** Smart wallets (Safe): the wallet's owners, read from chain; undefined when the chain cannot be read. */
export interface EvmWalletReader {
  owners(wallet: string): Promise<string[] | undefined>;
}

export async function evmSpend(reader: EvmSpendReader, address: string, token: string, now = new Date()): Promise<{ spentToday: bigint; paymentsLastHour: number; recent: { amount: bigint; time: number }[] } | undefined> {
  const dayStart = Date.parse(now.toISOString().slice(0, 10) + "T00:00:00Z");
  const since = Math.min(dayStart, now.getTime() - 86_400_000);
  const t = await reader.transfersFrom(address, token, since).catch(() => undefined);
  if (!t) return undefined;
  return {
    spentToday: t.filter((x) => x.time >= dayStart).reduce((s, x) => s + x.amount, 0n),
    paymentsLastHour: t.filter((x) => x.time > now.getTime() - 3_600_000).length,
    recent: t.filter((x) => x.time > now.getTime() - 86_400_000),
  };
}

// ---- x402 exact on EVM: shared by the mock chain and the live adapter ----------------------------------


export function evmRequirements(d: Eip712Domain, network: string, i: { payTo: string; asset: string; amount: bigint; memo?: string; maxTimeoutSeconds?: number }): PaymentRequirements {
  if (!sameAddress(i.asset, d.verifyingContract)) throw new Error(`asset ${i.asset} is not ${d.name} on ${network}`);
  return {
    scheme: "exact",
    network,
    asset: d.verifyingContract,
    amount: i.amount.toString(),
    payTo: i.payTo,
    maxTimeoutSeconds: i.maxTimeoutSeconds ?? 120,
    extra: { name: d.name, version: d.version, ...(i.memo ? { memo: i.memo } : {}) },
  } as PaymentRequirements;
}

/** Signs the EIP-3009 authorization for these requirements; the nonce names the order when a memo is asked. */
export function createEvmPayment(d: Eip712Domain, req: PaymentRequirements, signer: { privateKeyHex: string; address: string }, random32: () => string): PaymentPayload {
  const memo = typeof req.extra?.memo === "string" ? req.extra.memo : undefined;
  const now = Math.floor(Date.now() / 1000);
  const authorization: TransferAuthorization = {
    from: signer.address,
    to: req.payTo,
    value: req.amount,
    validAfter: String(now - 60),
    validBefore: String(now + (req.maxTimeoutSeconds ?? 120)),
    nonce: memo?.startsWith("signet:") ? evmOrderNonce(memo.slice("signet:".length)) : "0x" + random32(),
  };
  return { x402Version: 2, accepted: req, payload: { authorization, signature: signAuthorization(authorization, d, signer.privateKeyHex) } } as PaymentPayload;
}

/** Signet's own checks on an EVM payment before any facilitator sees it (signer, payee, amount, order, window). */
export function checkEvmPayment(
  d: Eip712Domain,
  p: PaymentPayload,
  req: PaymentRequirements,
  /** Set only after the payer contract itself accepted the signature (ERC-1271, src/evm/live.ts). */
  o: { contractSignatureVerified?: boolean } = {},
): { ok: true; payer: string } | { ok: false; reason: string; payer?: string } {
  const a = p.payload?.authorization as TransferAuthorization | undefined;
  const sig = p.payload?.signature as string | undefined;
  if (!a || !sig) return { ok: false, reason: "malformed_payload" };
  if (!o.contractSignatureVerified) {
    let signer: string | undefined;
    try {
      signer = authorizationSigner(a, d, sig);
    } catch {
      signer = undefined;
    }
    if (!signer || !sameAddress(signer, a.from)) return { ok: false, reason: "bad_authorization_signature", payer: a.from };
  }
  if (!sameAddress(a.to, req.payTo)) return { ok: false, reason: "wrong_recipient", payer: a.from };
  if (a.value !== req.amount) return { ok: false, reason: "wrong_amount", payer: a.from };
  if (typeof req.extra?.memo === "string" && req.extra.memo.startsWith("signet:") && a.nonce.toLowerCase() !== evmOrderNonce(req.extra.memo.slice(7)).toLowerCase())
    return { ok: false, reason: "memo_mismatch", payer: a.from };
  const now = Math.floor(Date.now() / 1000);
  if (now >= Number(a.validBefore) || now <= Number(a.validAfter)) return { ok: false, reason: "outside_validity_window", payer: a.from };
  return { ok: true, payer: a.from };
}

/** keccak256("Transfer(address,address,uint256)") and USDC's AuthorizationUsed(address,bytes32). */
export const TRANSFER_TOPIC = hex(k("Transfer(address,address,uint256)"));
export const AUTHORIZATION_USED_TOPIC = hex(k("AuthorizationUsed(address,bytes32)"));
export const addressTopic = (a: string) => "0x" + "0".repeat(24) + a.toLowerCase().replace(/^0x/, "");
