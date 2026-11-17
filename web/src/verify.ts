import { ConcordiumGRPCWebClient } from "@concordium/web-sdk";
import { ConcordiumAccountVerifier } from "../../src/concordium/account.js";
import { ConcordiumChainReader } from "../../src/concordium/chain.js";
import type { LiveConfig } from "../../src/concordium/config.js";
import { GrpcAgentRegistry } from "../../src/concordium/registry-grpc.js";
import { verifyDisputeFile, type DisputeFile, type DisputeVerification } from "../../src/core/dispute.js";
import type { ReceiptProof } from "../../src/core/protocol.js";
import { verifyReceipt, type ReceiptVerification } from "../../src/core/receipt.js";
import type { BadgeVerdict } from "../../src/core/types.js";

/** Testnet, read through a public node's gRPC-web endpoint: the browser talks to the chain directly. */
export const NETWORK = {
  name: "testnet" as const,
  caip2: "ccd:4221332d34e1694168c2a0c0b3fd0f27",
  grpcHost: "https://grpc.testnet.concordium.com",
  grpcPort: 20000,
  registry: { index: 12802n, subindex: 0n },
  explorer: (tx: string) => `https://ccdexplorer.io/testnet/transaction/${tx}`,
};

export interface VerifyResult {
  verification: ReceiptVerification;
  merchant?: BadgeVerdict;
  buyer?: BadgeVerdict;
}

export async function verifyInBrowser(proof: ReceiptProof): Promise<VerifyResult> {
  const grpc = new ConcordiumGRPCWebClient(NETWORK.grpcHost, NETWORK.grpcPort, { timeout: 15000 });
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
  const grpc = new ConcordiumGRPCWebClient(NETWORK.grpcHost, NETWORK.grpcPort, { timeout: 15000 });
  const registry = new GrpcAgentRegistry(grpc, NETWORK.registry, NETWORK.caip2);
  const chain = new ConcordiumChainReader({ caip2: NETWORK.caip2, network: NETWORK.name } as LiveConfig, grpc);
  return verifyDisputeFile(file, { registry, verifier: new ConcordiumAccountVerifier(grpc), chain });
}
