import { Buffer } from "buffer";
import {
  AccountAddress,
  AccountTransactionV0,
  AccountTransactionV1,
  BlockItemKind,
  Payload,
  verifyAccountSignature,
  type AccountInfo,
  type AccountSigner,
  type AccountTransactionSignature,
} from "@concordium/web-sdk";
import { Transaction } from "@concordium/web-sdk/transactions";
import { sha256 } from "@concordium/web-sdk";

/**
 * The agent's key kept out of Signet, in Concordium's own agent signer (`ccd-signer`, from the CCD Agent Kit,
 * Workshop 6): the only process that holds account keys, unlocked by a person (encrypted storage or a YubiKey),
 * and one that decodes every transaction before signing it. Signet hands it the whole unsigned transaction or
 * message, never just a digest, so what the signer reviews is what gets signed, and then checks:
 *   - the transaction the signer was given is the one whose digest the SDK asked to sign (nothing swapped);
 *   - the signatures that come back verify against the account's keys on chain (fail closed otherwise).
 * Signet never sees the private key; `privateKeyHex` on such an account is empty, and only the merchant's
 * facilitator (which is not this account) ever needs one.
 */
export interface ReviewingSigner {
  /** Sender signatures for a canonical unsigned account block item (hex). */
  signTransaction(unsignedHex: string): Promise<AccountTransactionSignature>;
  /** A Concordium account-message signature over these exact bytes (hex). */
  signMessage(account: string, messageHex: string): Promise<AccountTransactionSignature>;
  /** Whether a person has unlocked the key (for the owner page and start-up). */
  status?(): Promise<SignerState>;
  /**
   * Before a run: make sure a person has unlocked the key. At a terminal the signer's own unlock prompt is shown
   * there (the password goes to the signer, never to Signet); otherwise the unlock command is reported and the
   * run waits up to `waitMs`. Returns the state at the end; callers refuse to run while it is still locked.
   */
  prepare?(o: { interactive: boolean; waitMs: number; onWaiting?: (unlockCommand: string) => void; onStillLocked?: () => void }): Promise<SignerState>;
}

/** Where the agent's key is and whether it can sign now. */
export interface SignerState {
  holder: "ccd-signer";
  state: "locked" | "unlocked" | "unknown";
  instance?: string;
  unlockCommand?: string;
}

/** The serialized unsigned block item ccd-signer parses: kind, empty signature map(s), header, payload. */
export function unsignedTransactionHex(signable: Parameters<typeof Transaction.preFinalized>[0]): string {
  const t = Transaction.preFinalized(signable) as AccountTransactionV0.Unsigned | AccountTransactionV1.Unsigned;
  const [prefix, header] =
    t.version === 0
      ? [[BlockItemKind.AccountTransactionKind, 0], AccountTransactionV0.serializeHeader(t.header)]
      : [[BlockItemKind.AccountTransactionV1Kind, 0, 0], AccountTransactionV1.serializeHeader((t as AccountTransactionV1.Unsigned).header)];
  return Buffer.concat([Buffer.from(prefix), Buffer.from(header), Buffer.from(Payload.serialize(t.payload))]).toString("hex");
}

/** The digest the SDK signs for this transaction (Transaction.sign computes the same). */
export function transactionDigest(signable: Parameters<typeof Transaction.preFinalized>[0]): Uint8Array {
  const t = Transaction.preFinalized(signable) as AccountTransactionV0.Unsigned | AccountTransactionV1.Unsigned;
  return Uint8Array.from(t.version === 0 ? AccountTransactionV0.signDigest(t) : AccountTransactionV1.signDigest(t as AccountTransactionV1.Unsigned));
}

/** The digest signMessage signs: account (32 bytes), 8 zero bytes, message. */
export function messageDigest(account: string, message: string | Uint8Array): Uint8Array {
  const raw = typeof message === "string" ? Buffer.from(message, "utf8") : Buffer.from(message);
  return Uint8Array.from(sha256([AccountAddress.toBuffer(AccountAddress.fromBase58(account)), Buffer.alloc(8, 0), raw]));
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * An AccountSigner that signs only what it was shown. Callers say what is about to be signed
 * (`reviewTransaction`, `reviewMessage`); `sign(digest)` then refuses any digest but that one, asks the
 * reviewing signer, and verifies the answer against the account's on-chain keys.
 */
export class ReviewedAccountSigner implements AccountSigner {
  private next?: { digest: Uint8Array; request: () => Promise<AccountTransactionSignature> };

  constructor(
    readonly address: string,
    readonly signer: ReviewingSigner,
    private readonly accountInfo: () => Promise<AccountInfo>,
    private readonly threshold = 1,
  ) {}

  reviewTransaction(signable: Parameters<typeof Transaction.preFinalized>[0]) {
    const hex = unsignedTransactionHex(signable);
    this.next = { digest: transactionDigest(signable), request: () => this.signer.signTransaction(hex) };
  }

  reviewMessage(message: string | Uint8Array) {
    const hex = Buffer.from(typeof message === "string" ? Buffer.from(message, "utf8") : message).toString("hex");
    this.next = { digest: messageDigest(this.address, message), request: () => this.signer.signMessage(this.address, hex) };
  }

  getSignatureCount() {
    return BigInt(this.threshold);
  }

  async sign(digest: ArrayBuffer | Uint8Array): Promise<AccountTransactionSignature> {
    const n = this.next;
    this.next = undefined;
    if (!n) throw new Error("ccd_signer_nothing_under_review");
    const d = new Uint8Array(digest instanceof Uint8Array ? digest : new Uint8Array(digest));
    if (!same(n.digest, d)) throw new Error("ccd_signer_digest_not_reviewed");
    const sig = await n.request();
    const ok = await verifyAccountSignature(d, sig, await this.accountInfo()).catch(() => false);
    if (!ok) throw new Error("ccd_signer_signature_invalid");
    return sig;
  }
}

export const reviewed = (s: AccountSigner): ReviewedAccountSigner | undefined => (s instanceof ReviewedAccountSigner ? s : undefined);

/**
 * Wrap a transaction builder factory so each built transaction is shown to the reviewed signer before the
 * caller signs it (used on @x402/concordium's client, whose builders Signet already replaces for memos).
 */
export function reviewBuilds(target: Record<string, unknown>, methods: string[], signer: ReviewedAccountSigner) {
  for (const m of methods) {
    const orig = target[m];
    if (typeof orig !== "function") throw new Error(`cannot review ${m}: not a function`);
    target[m] = (...args: unknown[]) => {
      const b = (orig as (...a: unknown[]) => { build: () => unknown }).apply(target, args);
      const build = b.build.bind(b);
      b.build = () => {
        const s = build();
        signer.reviewTransaction(s as never);
        return s;
      };
      return b;
    };
  }
}
