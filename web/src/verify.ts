import { ConcordiumGRPCWebClient } from "@concordium/web-sdk";
import { ConcordiumAccountVerifier } from "../../src/concordium/account.js";
import { ConcordiumChainReader } from "../../src/concordium/chain.js";
import { CIS8_DEFAULT, GrpcExternalKeyReader } from "../../src/concordium/cis8.js";
import { withFreshReads } from "../../src/concordium/fresh.js";
import { withReadCache, withReadRetries } from "../../src/concordium/retry.js";
import type { LiveConfig } from "../../src/concordium/config.js";
import { ConcordiumCredentialReader } from "../../src/concordium/credential.js";
import { GrpcAgentRegistry } from "../../src/concordium/registry-grpc.js";
import { verifyDisputeFile, type DisputeFile, type DisputeVerification } from "../../src/core/dispute.js";
import type { ReceiptProof } from "../../src/core/protocol.js";
import { verifyReceipt, type ReceiptVerification } from "../../src/core/receipt.js";
import type { Ed25519Verify } from "../../src/core/tlog.js";
import { verifyTrustBundle, type TrustCard } from "../../src/core/trustcard.js";
import type { BadgeVerdict } from "../../src/core/types.js";

/** Testnet, read through a public node's gRPC-web endpoint: the browser talks to the chain directly. */
export const NETWORK = {
  name: "testnet" as const,
  caip2: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  grpcHost: "https://grpc.testnet.concordium.com",
  grpcPort: 20000,
  registry: { index: 12802n, subindex: 0n },
  explorer: (tx: string) => `https://ccdexplorer.io/testnet/transaction/${tx}`,
  /** Merchants whose /r/<receipt-hash> this page asks when a link names none. */
  merchants: ["https://freshmart.arnen.ai"],
  /**
   * Witness keys this page trusts (C2SP vkeys), pinned at build time: VITE_SIGNET_WITNESS_VKEYS, comma
   * separated. None pinned means no checkpoint counts as witnessed here (that check fails, never passes).
   */
  witnessVkeys: String((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_SIGNET_WITNESS_VKEYS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean),
};

/** Ed25519 through the browser's own WebCrypto (no library): a browser without it fails the log checks. */
export const webEd25519: Ed25519Verify = async (pubHex, message, signature) => {
  const raw = new Uint8Array(pubHex.match(/../g)!.map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "Ed25519" }, key, new Uint8Array(signature), new Uint8Array(message));
};

/**
 * The browser's chain client, wrapped like the server's (concordium/config.ts): transient failures and rate
 * limits (the public node answers a burst of reads with HTTP 429) are retried with backoff, finalized reads
 * are cached, and state reads are pinned to the newest finalized block seen. A read that still fails fails
 * its check: a retry can turn a flaky "failed" into "passed" only by getting a real answer from the chain.
 */
function chainClient(): ConcordiumGRPCWebClient {
  const grpc = new ConcordiumGRPCWebClient(NETWORK.grpcHost, NETWORK.grpcPort, { timeout: 15000 });
  return withFreshReads(withReadCache(withReadRetries(grpc, { tries: 5, log: (m) => console.warn(m) })));
}

export interface VerifyResult {
  verification: ReceiptVerification;
  merchant?: BadgeVerdict;
  buyer?: BadgeVerdict;
}

export async function verifyInBrowser(proof: ReceiptProof): Promise<VerifyResult> {
  const grpc = chainClient();
  const registry = new GrpcAgentRegistry(grpc, NETWORK.registry, NETWORK.caip2);
  const chain = new ConcordiumChainReader({ caip2: NETWORK.caip2, network: NETWORK.name } as LiveConfig, grpc);
  const verification = await verifyReceipt(proof, { registry, verifier: new ConcordiumAccountVerifier(grpc), chain });
  const [merchant, buyer] = await Promise.all([registry.check(proof.receipt.merchant).catch(() => undefined), registry.check(proof.receipt.buyer).catch(() => undefined)]);
  return { verification, merchant, buyer };
}

/**
 * A dispute file, checked from the browser: every signature, the mandate against the badge, the receipt,
 * its anchor and the payment, the refund, and the exporter's anchored log. Two things stay unverifiable
 * here (and so fail, never pass): an approval given in the owner's wallet needs a presentation checker,
 * which runs in Node; and a ruling counts only for an arbiter the reader names (none is trusted here).
 */
export async function verifyDisputeInBrowser(file: DisputeFile): Promise<DisputeVerification> {
  const grpc = chainClient();
  const registry = new GrpcAgentRegistry(grpc, NETWORK.registry, NETWORK.caip2);
  const chain = new ConcordiumChainReader({ caip2: NETWORK.caip2, network: NETWORK.name } as LiveConfig, grpc);
  return verifyDisputeFile(file, { registry, verifier: new ConcordiumAccountVerifier(grpc), chain });
}

/**
 * A receipt's trust card (core/trustcard.ts), from its trust bundle: receipt, witnessed log, the mandate
 * credential's status in the payment's own block, and every clearing step, all read from chain here.
 */
export async function verifyTrustInBrowser(bundle: unknown, expectHash?: string): Promise<TrustCard> {
  const grpc = chainClient();
  const registry = new GrpcAgentRegistry(grpc, NETWORK.registry, NETWORK.caip2);
  const chain = new ConcordiumChainReader({ caip2: NETWORK.caip2, network: NETWORK.name } as LiveConfig, grpc);
  return verifyTrustBundle(
    bundle,
    {
      registry,
      verifier: new ConcordiumAccountVerifier(grpc),
      chain,
      credentials: new ConcordiumCredentialReader(grpc),
      external: new GrpcExternalKeyReader(grpc, CIS8_DEFAULT.testnet, NETWORK.caip2),
      witnessVkeys: NETWORK.witnessVkeys,
      ed25519: webEd25519,
    },
    expectHash,
  );
}

/**
 * Fetches a receipt's trust bundle by its hash from the merchant the link names (an https origin), or else
 * from each merchant this page knows. The bundle is only material: the checks decide, and the receipt must
 * hash to the link.
 */
export async function fetchTrustBundle(receiptHash: string, merchant?: string): Promise<{ bundle: unknown; from: string }> {
  const origins = merchant ? [merchant] : NETWORK.merchants;
  let last = "no merchant to ask";
  for (const o of origins) {
    if (!/^https:\/\/[^/?#]+$/.test(o)) {
      last = `not an https origin: ${o}`;
      continue;
    }
    try {
      const r = await fetch(`${o}/r/${receiptHash}`, { cache: "no-store" });
      if (r.status === 202) {
        last = `${o} has not anchored this receipt yet; try again in a minute`;
        continue;
      }
      if (!r.ok) {
        last = `${o} answered HTTP ${r.status}`;
        continue;
      }
      return { bundle: await r.json(), from: o };
    } catch (e) {
      last = `${o}: ${(e as Error).message}`;
    }
  }
  throw new Error(last);
}
