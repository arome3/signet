import type { AccountSignature } from "./signing.js";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";

export type OwnerKind = "human" | "business" | "agent" | "unknown";

/** Result of resolving a Verified-by-Concordium badge against the CIS-8004 Agent Registry. */
export interface BadgeVerdict {
  badge: string;
  network: string;
  found: boolean;
  active: boolean;
  /** Agent Card at agent_uri hashes to the on-chain metadata_hash. */
  cardHashMatches: boolean;
  /** found && active && cardHashMatches */
  verified: boolean;
  owner?: string;
  agentWallet?: string;
  agentUri?: string;
  /** Derived from the identity provider that issued the owner account's credential. */
  ownerKind: OwnerKind;
  /** Identity provider index of the owner account's first credential, when known. */
  identityProvider?: number;
  /** Value of the `signet.mandate` metadata key, if the agent publishes one. */
  mandateHash?: string;
  issues: string[];
}

export interface AgentRegistry {
  check(badge: string): Promise<BadgeVerdict>;
}

/** Proves control of a Concordium account (the agent's own account or its owner's). */
export interface AccountProver {
  readonly account: string;
  sign(message: string): Promise<unknown>;
}

export interface AccountVerifier {
  verify(account: string, message: string, signature: unknown): Promise<boolean>;
}

export interface ConsentRequest {
  orderId: string;
  /** Hash of the merchant's order; the owner's approval is bound to it. */
  orderHash: string;
  agent: string;
  owner: string;
  merchantBadge: string;
  merchantName?: string;
  amount: bigint;
  asset: string;
  summary: string;
  reasons: string[];
}

export interface ConsentResult {
  approved: boolean;
  method: "concordium-wallet" | "terminal" | "auto";
  /** RegisterData tx of the CCDVRA consent request anchor, when done on-chain. */
  requestAnchorTx?: string;
  /** RegisterData tx of the CCDVAA audit anchor of the owner's response. */
  auditAnchorTx?: string;
  /** Hash of the consent text the owner saw. */
  textHash: string;
  /**
   * Owner's signature over the approval (see approvalPayload): lets a merchant verify the approval
   * independently. Used by the terminal and simulated owners, who hold the owner's key.
   */
  ownerSignature?: AccountSignature;
  /**
   * Approval given in the owner's Concordium wallet (Browser Wallet or ID App): the anchored request
   * whose context string is the hash of exactly this approval, and the wallet's verifiable presentation
   * from an account credential. A merchant checks it against the chain and the mandate owner.
   */
  wallet?: { request: unknown; presentation: unknown };
  /**
   * Strong approvals: a verified person also confirmed exactly this approval in the Concordium ID app
   * (identity credential, names no account). Added to the owner's approval, never instead of it.
   */
  person?: { request: unknown; presentation: unknown };
  /** RegisterData tx of the verified person's request anchor (kept even when that step failed: it was sent). */
  personRequestAnchorTx?: string;
  /** Company mode: the account that gave this approval (a director), when it is not the mandate owner. */
  approver?: string;
  /** Company mode: further approvals from other directors for the same payment (a quorum). */
  quorum?: ConsentResult[];
}

export interface ConsentProvider {
  request(req: ConsentRequest): Promise<ConsentResult>;
}

/** Attribute proofs about the agent's accountable owner (e.g. over 18), without revealing data. */
export interface AttributeProof {
  kind: "age_over";
  threshold: number;
  /** Account the proof is about (the mandate owner, or the agent's own Agent IDP account). */
  subject?: string;
  /** Opaque proof (a Concordium verifiable presentation in live mode). */
  proof: unknown;
}

/**
 * `request` is the seller's anchored Concordium VerificationRequestV1 (JSON) in live mode;
 * the mock ignores it and binds the proof to `challenge` instead.
 */
export interface AttributeProver {
  prove(kind: "age_over", threshold: number, challenge: string, request?: unknown): Promise<AttributeProof>;
}

export interface AttributeVerifier {
  verify(account: string, p: AttributeProof, challenge: string, request?: unknown): Promise<boolean>;
}

/** The money rail. Live = x402 exact scheme on Concordium (PLT + sponsored tx). */
export interface PaymentRail {
  readonly network: string;
  /**
   * Seller side: requirements for a price, with the facilitator as fee payer. `memo` (see core/memo.ts)
   * goes in `extra.memo`; the payment must then carry exactly that memo or `verify` refuses it.
   */
  requirements(input: { payTo: string; asset: string; amount: bigint; memo?: string; maxTimeoutSeconds?: number; /** Pay on delivery: ask for a lock (x402 auth-capture, escrow flow) instead of a transfer. */ hold?: { arbiter: string; until: number; orderHash: string; refundUntil?: number } }): Promise<PaymentRequirements>;
  /** Buyer side: build and sender-sign the payment, with `extra.memo` on the transfer when present. */
  createPayment(req: PaymentRequirements): Promise<PaymentPayload>;
  /** Buyer side, optional: why the payer could not make this payment now (balance, allow list, pause), if anything. */
  fundsIssue?(req: PaymentRequirements): Promise<string | undefined>;
  /** Seller/facilitator side. */
  verify(p: PaymentPayload, req: PaymentRequirements): Promise<VerifyResponse>;
  settle(p: PaymentPayload, req: PaymentRequirements): Promise<SettleResponse>;
  /**
   * The payer's account nonce the signed payment uses: it can only finalize as that account's transaction
   * with exactly this sequence number. Merchants bind it to the spend proof (the next nonce after every
   * transaction the proof counts), so two payments cannot both pass the same budget check.
   */
  payerNonce?(p: PaymentPayload): bigint | undefined;
  explorerTx?(txHash: string): string | undefined;
}

/**
 * Read-only view of finalized chain data, used to verify receipts independently of either party.
 * Returns undefined when the transaction is unknown or not finalized.
 */
export interface ChainReader {
  readonly network: string;
  registeredData(txHash: string): Promise<{ sender: string; data: Uint8Array } | undefined>;
  /** Token transfers in a transaction; amounts in atomic units; `memo` is the decoded memo text, if any. */
  transfers(txHash: string): Promise<{ from: string; to: string; asset: string; amount: string; memo?: string; viaLock?: string; /** EVM: the EIP-3009 nonce, which names the order (core/evm.ts). */ authNonce?: string }[] | undefined>;
  /** The lock a transaction created and funded (pay on delivery), as created. Optional: readers without it cannot verify holds. */
  lockFunding?(txHash: string): Promise<{ lockId: string; owner: string; token: string; recipients: string[]; amount: string; order?: string; /** EVM escrow: PaymentInfo.operator. */ operator?: string } | undefined>;
  /** The finalized block a transaction is in (trust card: the mandate credential's status at that block). */
  txBlock?(txHash: string): Promise<{ hash: string; height: bigint; time: number } | undefined>;
}

/**
 * Proves a domain belongs to an account: the domain publishes a DNS TXT record at `_signet.<domain>`
 * with the value `signet-account=<account>`. The merchant's signed listing proves the other direction.
 */
export interface DomainVerifier {
  verify(domain: string, account: string): Promise<boolean>;
  /** TXT records at `_controllers.<domain>` (x402 offer-and-receipt signer authorization). */
  controllers?(domain: string): Promise<string[]>;
}

// ---- Concordium verifiable presentations (Verify & Access V1), mock or live ------------------------

/** One statement the person proves from their identity, without revealing anything else. */
export type ProofStatement =
  | { type: "age_over"; years: number }
  /** The identity document has not expired: proves a live identity, reveals nothing. */
  | { type: "valid_id" }
  /** Reveals one attribute (e.g. a company's legalName). Never asked of a buyer's owner by Signet. */
  | { type: "reveal"; attribute: string };

/** What a proof request asks and what it is bound to. */
export interface ProofSpec {
  /** Binds the proof to one resource, e.g. signet:order:<orderHash>. */
  resourceId: string;
  /** Binds the proof to one exact statement of intent, e.g. signet-approve:v1:<approvalHash>. */
  contextString: string;
  /** Identity provider indices whose credentials are accepted. */
  issuers: number[];
  statements: ProofStatement[];
  /** Public info stored in the request anchor (no personal data). */
  info?: Record<string, unknown>;
  /** Which credential answers: an account credential (default; names the account) or an identity credential (ID app; names no one). */
  source?: "account" | "identity";
}

/** Creates a request and anchors it on chain (CCDVRA). Returns the request JSON (VerificationRequestV1.JSON). */
export interface ProofRequester {
  create(spec: ProofSpec): Promise<unknown>;
}

/** A wallet (Browser Wallet, ID App) behind some transport. Undefined = the person declined. */
/** What the owner is asked, in plain words, beside the exact text the proof is bound to. */
export interface ApprovalCard {
  /** person: the second step of a strong approval, confirmed in the Concordium ID app. */
  kind: "payment" | "refund" | "age" | "person";
  merchant?: string;
  /** Atomic amount and asset (payments and refunds). */
  amount?: string;
  asset?: string;
  summary: string;
  reasons: string[];
  /** A strong approval has two steps (owner's wallet, then the ID app): which one this is. */
  step?: { n: number; of: number };
}

export interface PresentationWallet {
  present(request: unknown, display: { title: string; text: string; card?: ApprovalCard }): Promise<unknown | undefined>;
}

export interface ProvenSubject {
  /** Account whose credential made the proof (account credentials only; identity credentials are anonymous). */
  account?: string;
  /** Identity provider index of that credential. */
  issuer: number;
  /** Statements as proven (reveal requests come back as AttributeValue with the value). */
  statements: AtomicStatement[];
}

/** Concordium AtomicStatementV1 JSON, as requested or proven. */
export type AtomicStatement =
  | { type: "AttributeInRange"; attributeTag: string; lower: string; upper: string }
  | { type: "AttributeInSet" | "AttributeNotInSet"; attributeTag: string; set: string[] }
  | { type: "AttributeValue"; attributeTag: string; attributeValue: string }
  | { type: "RevealAttribute"; attributeTag: string };

export interface CheckedPresentation {
  ok: boolean;
  error?: string;
  subjects: ProvenSubject[];
  /** CCDVAA audit anchor of the check, when the checker anchors. */
  auditAnchorTx?: string;
}

/**
 * Checks a presentation against its request on chain: context identical, ZK proofs valid, credentials
 * active, request anchor registered, proven claims match the requested ones.
 */
export interface PresentationChecker {
  check(request: unknown, presentation: unknown, info?: Record<string, unknown>): Promise<CheckedPresentation>;
}
