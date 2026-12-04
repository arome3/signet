import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { domainSeparator, sameAddress, type Eip712Domain } from "./evm.js";
import { evmOrderNonce } from "./evm-order.js";
import { HOLD_SCHEME, type HoldTerms } from "./hold.js";
import { ethAddress, keccak256, parseSignature65, personalDigest, recoverPublicKey, signDigest } from "./secp256k1.js";

/**
 * Pay on delivery on EVM chains through the official x402 `auth-capture` escrow (scheme v1.1, EVM binding:
 * x402-foundation/x402 specs/schemes/auth-capture/scheme_auth_capture_evm.md), on base/commerce-payments'
 * AuthCaptureEscrow. Signet uses the scheme as written; what it decides is who the operator is.
 *
 * The escrow lets only `PaymentInfo.operator` authorize, capture, void and refund, and only the payer
 * reclaim (after the capture deadline). If the merchant were the operator it could capture the whole hold
 * whatever it delivered. So in Signet the operator is the arbiter the merchant's signed offer names (in
 * the order hash), running Signet's operator rules (SignetEscrowOperator below):
 *   - authorize: only a payload that passes the scheme's checks and names this order (salt = the order's
 *     nonce) and this operator; the full amount, as the scheme requires;
 *   - capture: only on the payer's own signed instruction, for the amount it names (the price of what the
 *     merchant's signed delivery note says arrived), then void the rest back to the payer at once
 *     (the scheme's capture-and-void);
 *   - nobody can capture after the capture deadline; the payer then reclaims the hold on its own.
 * Fees are zero (minFeeBps = maxFeeBps = 0, no fee receiver): Signet takes nothing from the escrow.
 * operatorType is "delegated" with no receiver authorizer: the operator relays authorize itself, and the
 * lifecycle runs out of band under these rules (captureMode "deferred"), as the scheme allows.
 */

/** The v1.1 commerce-payments deployment (same CREATE2 addresses on every supported chain). */
export const AUTH_CAPTURE_ESCROW = "0xf96815976523E00e65Be8f34cA5e64b4f41EB19c";
export const EIP3009_TOKEN_COLLECTOR = "0x8612dfdc421f80336cd14E8EF9cb1E765dB5ab88";
export const OPERATOR_REFUND_COLLECTOR = "0x7a03443724d14798c4AB4622F1DAAcA761Fea486";
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const k = (s: string) => keccak256(Buffer.from(s, "utf8"));
const word = (n: bigint) => {
  if (n < 0n || n >= 1n << 256n) throw new Error("uint256 out of range");
  return Buffer.from(n.toString(16).padStart(64, "0"), "hex");
};
const uint = (n: bigint | number | string, bits: number) => {
  const v = BigInt(n);
  if (v < 0n || v >= 1n << BigInt(bits)) throw new Error(`uint${bits} out of range`);
  return word(v);
};
const addressWord = (a: string) => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error(`not an address: ${a}`);
  return Buffer.concat([Buffer.alloc(12), Buffer.from(a.slice(2), "hex")]);
};
const bytes32 = (h: string) => {
  if (!/^0x[0-9a-fA-F]{64}$/.test(h)) throw new Error("not bytes32");
  return Buffer.from(h.slice(2), "hex");
};

const PAYMENT_INFO_TUPLE = "(address,address,address,address,uint120,uint48,uint48,uint48,uint16,uint16,address,uint256)";
export const PAYMENT_INFO_TYPEHASH = hex(
  k("PaymentInfo(address operator,address payer,address receiver,address token,uint120 maxAmount,uint48 preApprovalExpiry,uint48 authorizationExpiry,uint48 refundExpiry,uint16 minFeeBps,uint16 maxFeeBps,address feeReceiver,uint256 salt)"),
);
export const RECEIVE_WITH_AUTHORIZATION_TYPEHASH = hex(k("ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"));
const selector = (sig: string) => hex(k(sig).subarray(0, 4));
export const SELECTORS = {
  authorize: selector(`authorize(${PAYMENT_INFO_TUPLE},uint256,address,bytes)`),
  capture: selector(`capture(${PAYMENT_INFO_TUPLE},uint256,uint256,address)`),
  void: selector(`void(${PAYMENT_INFO_TUPLE})`),
  reclaim: selector(`reclaim(${PAYMENT_INFO_TUPLE})`),
  getHash: selector(`getHash(${PAYMENT_INFO_TUPLE})`),
  paymentState: selector("paymentState(bytes32)"),
  PAYMENT_INFO_TYPEHASH: selector("PAYMENT_INFO_TYPEHASH()"),
};
/** Event topics, for reading holds from logs. */
export const ESCROW_TOPICS = {
  PaymentAuthorized: hex(k(`PaymentAuthorized(bytes32,${PAYMENT_INFO_TUPLE},uint256,address)`)),
  PaymentCaptured: hex(k("PaymentCaptured(bytes32,uint256,uint256,address)")),
  PaymentVoided: hex(k("PaymentVoided(bytes32,uint256)")),
  PaymentReclaimed: hex(k("PaymentReclaimed(bytes32,uint256)")),
};

/** AuthCaptureEscrow.PaymentInfo, field for field (amounts and times as decimal strings on the wire). */
export interface PaymentInfo {
  operator: string;
  payer: string;
  receiver: string;
  token: string;
  maxAmount: string;
  preApprovalExpiry: number;
  authorizationExpiry: number;
  refundExpiry: number;
  minFeeBps: number;
  maxFeeBps: number;
  feeReceiver: string;
  /** 0x-prefixed 32 bytes. */
  salt: string;
}

/** abi.encode(paymentInfo): twelve static words. */
export function encodePaymentInfo(p: PaymentInfo): Buffer {
  return Buffer.concat([
    addressWord(p.operator),
    addressWord(p.payer),
    addressWord(p.receiver),
    addressWord(p.token),
    uint(p.maxAmount, 120),
    uint(p.preApprovalExpiry, 48),
    uint(p.authorizationExpiry, 48),
    uint(p.refundExpiry, 48),
    uint(p.minFeeBps, 16),
    uint(p.maxFeeBps, 16),
    addressWord(p.feeReceiver),
    bytes32(p.salt),
  ]);
}

/** AuthCaptureEscrow.getHash: keccak256(abi.encode(chainId, escrow, keccak256(abi.encode(TYPEHASH, paymentInfo)))). */
export function paymentInfoHash(p: PaymentInfo, chainId: bigint, escrow = AUTH_CAPTURE_ESCROW): string {
  const inner = keccak256(Buffer.concat([bytes32(PAYMENT_INFO_TYPEHASH), encodePaymentInfo(p)]));
  return hex(keccak256(Buffer.concat([word(chainId), addressWord(escrow), inner])));
}

/** The nonce inside the payer's ERC-3009 authorization: the same hash with payer zeroed. */
export function signatureNonce(p: PaymentInfo, chainId: bigint, escrow = AUTH_CAPTURE_ESCROW): string {
  return paymentInfoHash({ ...p, payer: ZERO_ADDRESS }, chainId, escrow);
}

export interface ReceiveAuthorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

export function receiveAuthorizationDigest(a: ReceiveAuthorization, d: Eip712Domain): Uint8Array {
  const struct = keccak256(
    Buffer.concat([bytes32(RECEIVE_WITH_AUTHORIZATION_TYPEHASH), addressWord(a.from), addressWord(a.to), word(BigInt(a.value)), word(BigInt(a.validAfter)), word(BigInt(a.validBefore)), bytes32(a.nonce)]),
  );
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSeparator(d), struct]));
}

const sig65 = (digest: Uint8Array, privateKeyHex: string) => {
  const s = signDigest(digest, Buffer.from(privateKeyHex, "hex"));
  return hex(Buffer.concat([word(s.r), word(s.s), Buffer.from([27 + s.recovery])]));
};
const recover = (digest: Uint8Array, signature: string): string | undefined => {
  try {
    const s = parseSignature65(Buffer.from(signature.replace(/^0x/, ""), "hex"));
    const pub = s && recoverPublicKey(s, digest, false);
    return pub ? ethAddress(pub) : undefined;
  } catch {
    return undefined;
  }
};
export const receiveAuthorizationSigner = (a: ReceiveAuthorization, d: Eip712Domain, signature: string) => recover(receiveAuthorizationDigest(a, d), signature);

// ---- requirements and payload (scheme_auth_capture_evm.md) ---------------------------------------------

export interface EscrowTerms extends HoldTerms {
  /** The arbiter's EVM address: PaymentInfo.operator (extra.captureAuthorizer). */
  operator: string;
}

/** x402 `auth-capture` requirements on EVM, escrow flow, Signet's operator, zero fees, plus Signet's hold terms. */
export function escrowRequirements(d: Eip712Domain, network: string, i: { payTo: string; amount: bigint; maxTimeoutSeconds?: number; memo?: string; terms: EscrowTerms }): PaymentRequirements {
  const captureDeadline = Math.floor(i.terms.until / 1000);
  return {
    scheme: HOLD_SCHEME,
    network,
    asset: d.verifyingContract,
    amount: i.amount.toString(),
    payTo: i.payTo,
    maxTimeoutSeconds: i.maxTimeoutSeconds ?? 120,
    extra: {
      name: d.name,
      version: d.version,
      authCaptureEscrow: AUTH_CAPTURE_ESCROW,
      captureAuthorizer: i.terms.operator,
      operatorType: "delegated",
      paymentFlow: "escrow",
      captureMode: "deferred",
      captureDeadline,
      refundDeadline: Math.max(captureDeadline, Math.floor((i.terms.refundUntil ?? i.terms.until) / 1000)),
      minFeeBps: 0,
      maxFeeBps: 0,
      feeRecipient: ZERO_ADDRESS,
      assetTransferMethod: "eip3009",
      hold: i.terms,
      // Signet's order memo, as on every payment; on chain the salt names the order (orderSalt).
      ...(i.memo ? { memo: i.memo } : {}),
    },
  } as PaymentRequirements;
}

/** The PaymentInfo the requirements and a payer's payload commit to (spec appendix, field by field). */
export function paymentInfoFor(req: PaymentRequirements, payer: string, salt: string, preApprovalExpiry: number): PaymentInfo {
  const x = req.extra as Record<string, unknown>;
  return {
    operator: String(x.captureAuthorizer),
    payer,
    receiver: req.payTo,
    token: req.asset,
    maxAmount: req.amount,
    preApprovalExpiry,
    authorizationExpiry: Number(x.captureDeadline),
    refundExpiry: Number(x.refundDeadline),
    minFeeBps: Number(x.minFeeBps),
    maxFeeBps: Number(x.maxFeeBps),
    feeReceiver: String(x.feeRecipient ?? ZERO_ADDRESS),
    salt,
  };
}

/** The salt Signet uses: the order's own 32-byte nonce, so the hold names the order on chain (fresh per order). */
export const orderSalt = (orderHash: string) => evmOrderNonce(orderHash);

/** Buyer side: one ERC-3009 ReceiveWithAuthorization to the token collector, nonce = signatureNonce. */
export function createEscrowPayment(d: Eip712Domain, req: PaymentRequirements, signer: { privateKeyHex: string; address: string }, now = Math.floor(Date.now() / 1000)): PaymentPayload {
  const hold = (req.extra as { hold?: HoldTerms }).hold;
  if (!hold?.orderHash) throw new Error("auth-capture requirements without Signet hold terms");
  const salt = orderSalt(hold.orderHash);
  const validBefore = now + (req.maxTimeoutSeconds ?? 120);
  const info = paymentInfoFor(req, signer.address, salt, validBefore);
  const authorization: ReceiveAuthorization = { from: signer.address, to: EIP3009_TOKEN_COLLECTOR, value: req.amount, validAfter: "0", validBefore: String(validBefore), nonce: signatureNonce(info, d.chainId) };
  return { x402Version: 2, accepted: req, payload: { authorization, signature: sig65(receiveAuthorizationDigest(authorization, d), signer.privateKeyHex), salt } } as PaymentPayload;
}

/**
 * The scheme's verification steps 1-13 (all but simulation) plus Signet's own: the operator is the
 * arbiter named in the hold terms, fees are zero, and the salt is this order's. Returns the PaymentInfo
 * the payload commits to, or the refusal reasons. Fail closed.
 */
export function checkEscrowPayment(
  d: Eip712Domain,
  p: PaymentPayload,
  req: PaymentRequirements,
  o: { now?: number; contractSignatureVerified?: boolean; expectedOperator?: string } = {},
): { ok: true; payer: string; info: PaymentInfo; hash: string } | { ok: false; reason: string; payer?: string } {
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const a = p?.payload?.authorization as ReceiveAuthorization | undefined;
  const signature = p?.payload?.signature as string | undefined;
  const salt = p?.payload?.salt as string | undefined;
  const x = (req.extra ?? {}) as Record<string, unknown>;
  const hold = x.hold as HoldTerms | undefined;
  const bad = (reason: string) => ({ ok: false as const, reason, payer: a?.from });
  if (!a || !signature || !salt || !/^0x[0-9a-fA-F]{64}$/.test(salt) || p.payload.saltNonce !== undefined) return bad("invalid_auth_capture_evm_payload_format");
  if (req.scheme !== HOLD_SCHEME || p.accepted?.scheme !== HOLD_SCHEME) return bad("scheme_mismatch");
  if (p.accepted?.network !== req.network) return bad("network_mismatch");
  for (const f of ["captureAuthorizer", "captureDeadline", "refundDeadline", "minFeeBps", "maxFeeBps", "name", "version"]) if (x[f] === undefined) return bad("invalid_auth_capture_evm_extra");
  if (x.authCaptureEscrow !== undefined && !sameAddress(String(x.authCaptureEscrow), AUTH_CAPTURE_ESCROW)) return bad("invalid_auth_capture_evm_extra");
  if ((x.paymentFlow ?? "escrow") !== "escrow") return bad("auth_capture_not_escrow");
  if ((x.operatorType ?? "delegated") !== "delegated") return bad("invalid_auth_capture_evm_unsupported_operator_type");
  if ((x.receiverAuthorizer && !sameAddress(String(x.receiverAuthorizer), ZERO_ADDRESS)) || (x.policy && !sameAddress(String(x.policy), ZERO_ADDRESS))) return bad("signet_operator_rules_only");
  if ((x.assetTransferMethod ?? "eip3009") !== "eip3009") return bad("invalid_auth_capture_evm_payload_format");
  // Signet's terms: no fees, the arbiter as operator, this order's salt.
  if (Number(x.minFeeBps) !== 0 || Number(x.maxFeeBps) !== 0 || !sameAddress(String(x.feeRecipient ?? ZERO_ADDRESS), ZERO_ADDRESS)) return bad("escrow_fee_not_zero");
  if (!hold?.orderHash) return bad("hold_terms_missing");
  if (o.expectedOperator && !sameAddress(String(x.captureAuthorizer), o.expectedOperator)) return bad("escrow_operator_not_arbiter");
  if (salt.toLowerCase() !== orderSalt(hold.orderHash).toLowerCase()) return bad("escrow_salt_not_order");
  // Deadlines (step 7) and time window (step 8).
  const capture = Number(x.captureDeadline);
  const refund = Number(x.refundDeadline);
  const validBefore = Number(a.validBefore);
  if (!(refund >= capture) || !(now + (req.maxTimeoutSeconds ?? 0) <= capture) || !(capture > now + 6) || !(validBefore <= capture)) return bad("invalid_auth_capture_evm_deadlines");
  if (!(validBefore > now + 6) || BigInt(a.validAfter) > BigInt(now)) return bad("outside_validity_window");
  // Collector (step 9), amount (step 12).
  if (!sameAddress(a.to, EIP3009_TOKEN_COLLECTOR)) return bad("invalid_auth_capture_evm_collector");
  if (a.value !== req.amount) return bad("wrong_amount");
  // Client signature (step 11): ECDSA here; a contract wallet only after it accepted the signature itself.
  if (!o.contractSignatureVerified && !sameAddress(receiveAuthorizationSigner(a, d, signature), a.from)) return bad("bad_authorization_signature");
  // Nonce (step 13): the signature commits to every PaymentInfo field.
  const info = paymentInfoFor(req, a.from, salt, validBefore);
  if (a.nonce.toLowerCase() !== signatureNonce(info, d.chainId).toLowerCase()) return bad("invalid_auth_capture_evm_nonce_mismatch");
  return { ok: true, payer: a.from, info, hash: paymentInfoHash(info, d.chainId) };
}

// ---- calldata (for a live operator; the mock runs the same rules) --------------------------------------

export function authorizeCalldata(info: PaymentInfo, amount: bigint, collectorData: string): string {
  const data = Buffer.from(collectorData.replace(/^0x/, ""), "hex");
  const padded = Buffer.concat([data, Buffer.alloc((32 - (data.length % 32)) % 32)]);
  return SELECTORS.authorize + Buffer.concat([encodePaymentInfo(info), word(amount), addressWord(EIP3009_TOKEN_COLLECTOR), word(15n * 32n), word(BigInt(data.length)), padded]).toString("hex");
}
export const captureCalldata = (info: PaymentInfo, amount: bigint) => SELECTORS.capture + Buffer.concat([encodePaymentInfo(info), word(amount), word(0n), addressWord(ZERO_ADDRESS)]).toString("hex");
export const voidCalldata = (info: PaymentInfo) => SELECTORS.void + encodePaymentInfo(info).toString("hex");
export const reclaimCalldata = (info: PaymentInfo) => SELECTORS.reclaim + encodePaymentInfo(info).toString("hex");
export const getHashCalldata = (info: PaymentInfo) => SELECTORS.getHash + encodePaymentInfo(info).toString("hex");
export const paymentStateCalldata = (hash: string) => SELECTORS.paymentState + bytes32(hash).toString("hex");

export interface EscrowState {
  hasCollectedPayment: boolean;
  capturableAmount: bigint;
  refundableAmount: bigint;
}
export function decodePaymentState(ret: string): EscrowState {
  const b = Buffer.from(ret.replace(/^0x/, ""), "hex");
  if (b.length !== 96) throw new Error("bad paymentState return");
  return { hasCollectedPayment: BigInt("0x" + b.subarray(0, 32).toString("hex")) === 1n, capturableAmount: BigInt("0x" + b.subarray(32, 64).toString("hex")), refundableAmount: BigInt("0x" + b.subarray(64, 96).toString("hex")) };
}

// ---- the payer's capture instruction -----------------------------------------------------------------

/** What the payer signs to have the operator capture `amount` and void the rest (EIP-191 personal_sign). */
export const captureInstructionText = (hash: string, amount: bigint, orderHash: string) => `signet-capture\npayment ${hash.toLowerCase()}\namount ${amount}\norder ${orderHash}\n`;
export const signCaptureInstruction = (hash: string, amount: bigint, orderHash: string, privateKeyHex: string) => sig65(personalDigest(captureInstructionText(hash, amount, orderHash)), privateKeyHex);
export const captureInstructionSigner = (hash: string, amount: bigint, orderHash: string, signature: string) => recover(personalDigest(captureInstructionText(hash, amount, orderHash)), signature);
