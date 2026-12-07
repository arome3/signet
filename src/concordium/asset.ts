import { AccountAddress, CborAccountAddress, Token, TokenAmount, TokenId, type ConcordiumGRPCClient } from "@concordium/web-sdk";

/**
 * The payment asset as the chain describes it. Decimals and list rules are read from the token itself
 * at start-up, never hard-coded, so a mandate of "20000000" means 20.00 of a 6-decimal stablecoin and
 * never 20 CCD.
 */
export type AssetInfo =
  | { kind: "ccd"; symbol: "CCD"; decimals: 6 }
  | { kind: "plt"; symbol: string; decimals: number; allowList: boolean; denyList: boolean; paused: boolean };

export async function loadAsset(grpc: ConcordiumGRPCClient, symbol: string): Promise<AssetInfo> {
  if (symbol.toUpperCase() === "CCD") return { kind: "ccd", symbol: "CCD", decimals: 6 };
  const token = await Token.fromId(grpc, TokenId.fromString(symbol));
  const s = token.moduleState as { allowList?: boolean; denyList?: boolean; paused?: boolean };
  return { kind: "plt", symbol, decimals: token.info.state.decimals, allowList: !!s.allowList, denyList: !!s.denyList, paused: !!s.paused };
}

/**
 * Why a transfer of `amount` (atomic units) from `from` to `to` would be refused by the token's own
 * rules (allow list, deny list, pause, balance), or undefined if the chain would accept it. Unknown
 * failures are reported too: if the rule cannot be checked, the payment does not go ahead.
 */
export async function transferIssue(grpc: ConcordiumGRPCClient, symbol: string, from: string, to: string, amount: bigint): Promise<string | undefined> {
  if (symbol.toUpperCase() === "CCD") return undefined;
  try {
    const token = await Token.fromId(grpc, TokenId.fromString(symbol));
    await Token.validateTransfer(token, AccountAddress.fromBase58(from), {
      amount: TokenAmount.create(amount, token.info.state.decimals),
      recipient: CborAccountAddress.fromAccountAddress(AccountAddress.fromBase58(to)),
    });
    return undefined;
  } catch (e) {
    return assetIssueOf(e);
  }
}

/** Maps the SDK's token errors to Signet refusal reasons. */
export function assetIssueOf(e: unknown): string {
  const code = (e as { code?: string })?.code;
  switch (code) {
    case "NOT_ALLOWED":
      return "asset_not_allowed"; // allow list missing the account, or deny list containing it
    case "PAUSED":
      return "asset_paused";
    case "INSUFFICIENT_FUNDS":
      return "asset_insufficient_funds";
    case "INVALID_TOKEN_AMOUNT":
      return "asset_invalid_amount";
    default:
      return "asset_unverifiable";
  }
}

/** Human form of an atomic amount, e.g. 4300000 with 6 decimals -> "4.30". */
export function formatAmount(atomic: bigint, decimals: number, symbol: string): string {
  const neg = atomic < 0n;
  const a = neg ? -atomic : atomic;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = (a % base).toString().padStart(decimals, "0").replace(/0+$/, "").padEnd(2, "0");
  return `${neg ? "-" : ""}${whole}${decimals ? "." + frac : ""} ${symbol}`;
}

/** An account's balance of the payment asset, in atomic units (0 if it holds none). Throws if unreadable. */
export async function accountBalance(grpc: ConcordiumGRPCClient, address: string, symbol: string): Promise<bigint> {
  const info = await grpc.getAccountInfo(AccountAddress.fromBase58(address));
  if (symbol.toUpperCase() === "CCD") return info.accountAmount.microCcdAmount;
  const t = (info.accountTokens ?? []).find((x) => x.id.toString() === symbol);
  return t ? BigInt(t.state.balance.value) : 0n;
}
