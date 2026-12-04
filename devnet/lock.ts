/**
 * Signet x Protocol-Level Locks on Concordium devnet (P11), with the alpha web-sdk (13.0.0-alpha.2).
 *
 *   npx tsx lock.ts status                      balances (CCD + PLTs) and locks of owner / agent / merchant
 *   npx tsx lock.ts plan [--amount N] [--expiry ISO]
 *                                               signed mandate -> lock spec (src/core/plock.ts)
 *   npx tsx lock.ts create [--send]             owner: lockCreate + lockFund in one TokenUpdate
 *   npx tsx lock.ts send --lock ID --amount N [--to ACCOUNT] [--send]
 *                                               agent: lockSend owner's locked funds to a merchant
 *   npx tsx lock.ts release --lock ID --amount N [--send]
 *                                               owner: lockRelease funds back to the owner's free balance
 *   npx tsx lock.ts cancel --lock ID [--send]   owner: lockCancel (anyone with cancel; always works after expiry)
 *
 * Pay on delivery (src/core/hold.ts; the agent's own hold, payable only to the merchant):
 *   npx tsx lock.ts hold-create --amount N [--hours 48] [--order HASH] [--arbiter ACCOUNT] [--send]
 *                                               agent: lockCreate + lockFund (agent fund+send, merchant release,
 *                                               arbiter send+release; the devnet owner stands in as arbiter)
 *   npx tsx lock.ts hold-capture --lock ID --amount N [--send]
 *                                               agent: pay the merchant what was delivered, from the hold
 *   npx tsx lock.ts hold-release --lock ID --amount N [--send]
 *                                               merchant: hand the rest back to the agent
 *
 * Without --send nothing is signed or submitted: the tool builds the transaction, prints a summary (never key
 * material) and dry-runs it on the node (CCD for fees is minted inside the dry run only; tokens cannot be).
 * Amounts are atomic units of the token (tDKK has 2 decimals: 150 = 1.50 tDKK).
 *
 * Env: DEVNET_GRPC_HOST/PORT, DEVNET_{OWNER,AGENT,MERCHANT}_KEYS (wallet export paths, default ../keys/devnet-*.export;
 * only `.value.address` is read unless --send), SIGNET_MANDATE (default ../out/mandate.signed.json), DEVNET_TOKEN
 * (default tDKK, for the sample mandate), DEVNET_TOKENS (status list, default tDKK,IMT), SIGNET_LOCK_RECIPIENTS
 * (comma-separated merchant accounts, default the devnet merchant).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AccountAddress,
  buildAccountSigner,
  CcdAmount,
  convertEnergyToMicroCcd,
  Cbor,
  CborAccountAddress,
  CborEpoch,
  createTokenUpdatePayload,
  Energy,
  Lock,
  LockConfig,
  LockId,
  LockMetadata,
  OperationType,
  Payload,
  Token,
  TokenAmount,
  TokenId,
  Transaction,
  type AccountInfo,
  type AccountSigner,
  type ChainParameters,
  type ConcordiumGRPCClient,
  type LockInfo,
  type Operation,
  type TokenModuleAccountState,
} from "@concordium/web-sdk";
import { ConcordiumGRPCNodeClient, credentials } from "@concordium/web-sdk/nodejs";
import { compileLock, type LockSpec } from "../src/core/plock.js";
import { checkHold, holdSpec } from "../src/core/hold.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXPLORER = "https://devnet-p11-3.ccdscan.io";
const env = process.env;

// ---- args ---------------------------------------------------------------------------------------

const [, , command = "help", ...rest] = process.argv;
const flags = new Map<string, string | true>();
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (!a.startsWith("--")) continue;
  const next = rest[i + 1];
  if (next !== undefined && !next.startsWith("--")) {
    flags.set(a.slice(2), next);
    i++;
  } else flags.set(a.slice(2), true);
}
const flag = (k: string) => (typeof flags.get(k) === "string" ? (flags.get(k) as string) : undefined);
const SEND = flags.get("send") === true;

class Refusal extends Error {}
const refuse = (msg: string): never => {
  throw new Refusal(msg);
};

// ---- accounts (keys are read only for --send, and never printed) ---------------------------------

type Role = "owner" | "agent" | "merchant";

function keyPath(role: Role): string {
  const v = env[`DEVNET_${role.toUpperCase()}_KEYS`];
  return v ? resolve(v) : resolve(HERE, "..", "keys", `devnet-${role}.export`);
}

/** Reads the wallet export as JSON without ever echoing its contents (a JSON parse error can quote input). */
function readExport(role: Role): { value?: { address?: unknown; accountKeys?: unknown } } {
  const path = keyPath(role);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return refuse(`cannot read the ${role} key file at ${path} (set DEVNET_${role.toUpperCase()}_KEYS)`);
  }
  try {
    return JSON.parse(text);
  } catch {
    return refuse(`the ${role} key file at ${path} is not valid JSON`);
  }
}

function addressOf(role: Role): string {
  const address = readExport(role).value?.address;
  if (typeof address !== "string") return refuse(`the ${role} key file has no .value.address`);
  return address;
}

function signerOf(role: Role, expectedAddress: string): AccountSigner {
  const value = readExport(role).value;
  if (value?.address !== expectedAddress) return refuse(`the ${role} key file is not for ${expectedAddress}`);
  try {
    return buildAccountSigner(value as Parameters<typeof buildAccountSigner>[0]);
  } catch {
    return refuse(`cannot build a signer from the ${role} key file`);
  }
}

// ---- chain ------------------------------------------------------------------------------------------

function grpc(): ConcordiumGRPCNodeClient {
  const host = env.DEVNET_GRPC_HOST ?? "grpc.devnet-p11-3.concordium.com";
  const port = Number(env.DEVNET_GRPC_PORT ?? 20000);
  return new ConcordiumGRPCNodeClient(host, port, credentials.createSsl(), { timeout: 15000 });
}

async function accountInfo(client: ConcordiumGRPCClient, address: string): Promise<AccountInfo | undefined> {
  try {
    return await client.getAccountInfo(AccountAddress.fromBase58(address));
  } catch (e) {
    if (/not found/i.test(String((e as Error).message))) return undefined;
    throw e;
  }
}

const decimalsCache = new Map<string, number>();
async function tokenDecimals(client: ConcordiumGRPCClient, token: string): Promise<number> {
  if (!decimalsCache.has(token)) {
    const info = await client.getTokenInfo(TokenId.fromString(token)).catch(() => refuse(`token ${token} is not on this chain`));
    decimalsCache.set(token, info.state.decimals);
  }
  return decimalsCache.get(token)!;
}

function moduleState(state: { moduleState?: Cbor.Type }): TokenModuleAccountState | undefined {
  if (!state.moduleState) return undefined;
  try {
    return Cbor.decode(state.moduleState, "TokenModuleAccountState");
  } catch {
    return undefined;
  }
}

const fmtToken = (a: TokenAmount.Type) => `${TokenAmount.toDecimal(a).toFixed(a.decimals)}`;
const fmtCcd = (a: CcdAmount.Type) => `${CcdAmount.toCcd(a).toString()} CCD`;

async function maxLockDurationSeconds(client: ConcordiumGRPCClient): Promise<number | undefined> {
  const params = await client.getBlockChainParameters();
  const d = (params as { maxLockDuration?: { value: bigint } }).maxLockDuration;
  return d ? Number(d.value / 1000n) : undefined;
}

async function feeFor(client: ConcordiumGRPCClient, energy: Energy.Type): Promise<CcdAmount.Type> {
  const params: ChainParameters = await client.getBlockChainParameters();
  return convertEnergyToMicroCcd(energy, params);
}

// ---- dry run -----------------------------------------------------------------------------------------

type Json = unknown;
const replacer = (_k: string, v: unknown) => {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString("hex");
  const b = v as { type?: unknown; data?: unknown };
  if (b && b.type === "Buffer" && Array.isArray(b.data)) return Buffer.from(b.data as number[]).toString("hex");
  return v;
};

/** Human-readable reject reason; token-module details are CBOR and decoded when possible. */
function describeReject(reason: unknown): string {
  const r = (reason as { reason?: { oneofKind?: string } & Record<string, unknown> } | undefined)?.reason;
  const kind = r?.oneofKind;
  const body = kind ? (r[kind] as { type?: string; tokenId?: { value?: string }; details?: { value?: Uint8Array } }) : undefined;
  if (kind === "tokenUpdateTransactionFailed" && body) {
    let details = "";
    try {
      if (body.details?.value) details = ` ${JSON.stringify(Cbor.decode(Cbor.fromBuffer(Uint8Array.from(body.details.value).buffer)), replacer)}`;
    } catch {
      details = "";
    }
    return `${kind}: ${body.type} (token ${body.tokenId?.value ?? "?"})${details}`;
  }
  return `${kind ?? "unknown"} ${JSON.stringify(body ?? reason, replacer)}`;
}

/**
 * Dry-runs one account transaction on the node: load last-final state, mint CCD to the sender (dry run only,
 * so a 0-CCD account can still be simulated), run the transaction. The SDK's GRPC client wraps no dry run for
 * account transactions, so this uses the generated Queries client it holds (protobuf `DryRun` stream).
 */
async function dryRun(client: ConcordiumGRPCClient, sender: string, payload: Payload.Type, energy: Energy.Type): Promise<string> {
  const raw = (client as unknown as { client?: { dryRun?: (o?: object) => DryRunCall } }).client;
  if (typeof raw?.dryRun !== "function") return "dry run: not available through this SDK client";
  const call = raw.dryRun({ timeout: 30000 });
  const responses = call.responses[Symbol.asyncIterator]();
  const step = async (request: Json) => {
    await call.requests.send(request);
    const r = await responses.next();
    if (r.done) throw new Error("dry run stream closed");
    return r.value as { response: { oneofKind?: string; error?: Json; success?: { response: { oneofKind?: string; transactionExecuted?: Json } } } };
  };
  // Protobuf message shapes (the SDK does not export its toProto helpers): AccountAddress, Amount, Energy.
  const addr = { value: AccountAddress.fromBase58(sender).decodedAddress };
  try {
    const loaded = await step({ request: { oneofKind: "loadBlockState", loadBlockState: { blockHashInput: { oneofKind: "lastFinal", lastFinal: {} } } } });
    if (loaded.response.oneofKind !== "success") return `dry run: could not load state (${JSON.stringify(loaded.response, replacer)})`;
    const minted = await step({
      request: { oneofKind: "stateOperation", stateOperation: { operation: { oneofKind: "mintToAccount", mintToAccount: { account: addr, amount: { value: CcdAmount.fromCcd(100).microCcdAmount } } } } },
    });
    if (minted.response.oneofKind !== "success") return `dry run: could not mint fee CCD (${JSON.stringify(minted.response, replacer)})`;
    const ran = await step({
      request: {
        oneofKind: "stateOperation",
        stateOperation: {
          operation: {
            oneofKind: "runTransaction",
            runTransaction: { sender: addr, energyAmount: { value: energy.value }, payload: { payload: { oneofKind: "rawPayload", rawPayload: Payload.serialize(payload) } }, signatures: [] },
          },
        },
      },
    });
    if (ran.response.oneofKind !== "success") return `dry run: error ${JSON.stringify(ran.response.error, replacer)}`;
    const executed = ran.response.success?.response.transactionExecuted as
      | { energyCost?: { value: bigint }; details?: { effects?: { effect: { oneofKind?: string; none?: { rejectReason?: Json } } } } }
      | undefined;
    const effect = executed?.details?.effects?.effect;
    if (effect?.oneofKind === "none") return `dry run: REJECTED ${describeReject(effect.none?.rejectReason)}`;
    return `dry run: OK (${effect?.oneofKind ?? "unknown effect"}, energy ${executed?.energyCost?.value ?? "?"})`;
  } catch (e) {
    return `dry run: failed (${(e as Error).message})`;
  } finally {
    await call.requests.complete().catch(() => undefined);
  }
}
interface DryRunCall {
  requests: { send(m: Json): Promise<void>; complete(): Promise<void> };
  responses: AsyncIterable<unknown>;
}

// ---- mandate -> spec ---------------------------------------------------------------------------------

function loadMandate(owner: string): { source: string; mandate: unknown; signed: boolean } {
  const path = env.SIGNET_MANDATE ? resolve(env.SIGNET_MANDATE) : resolve(HERE, "..", "out", "mandate.signed.json");
  if (existsSync(path)) {
    let raw: { mandate?: unknown; ownerSignature?: unknown };
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return refuse(`${path} is not valid JSON`);
    }
    return { source: path, mandate: raw, signed: Boolean(raw?.ownerSignature) };
  }
  const now = Date.now();
  return {
    source: `sample (no file at ${path})`,
    signed: false,
    mandate: {
      version: 1,
      agent: "devnet-sample-agent-badge",
      owner,
      asset: env.DEVNET_TOKEN ?? "tDKK",
      perPaymentLimit: "2000",
      dailyLimit: "5000",
      hardLimit: "20000",
      allowedCategories: [],
      blockedCategories: [],
      consentCategories: [],
      merchantPolicy: { requireVerifiedBadge: true, requireBusinessOwner: false, allowlist: [] },
      validUntil: new Date(now + 7 * 24 * 3600 * 1000).toISOString(),
    },
  };
}

async function buildSpec(client: ConcordiumGRPCClient | undefined): Promise<{ spec?: LockSpec; issues: string[]; owner: string; agent: string; merchant: string }> {
  const owner = addressOf("owner");
  const agent = addressOf("agent");
  const merchant = addressOf("merchant");
  const { source, mandate, signed } = loadMandate(owner);
  console.log(`mandate: ${source}${signed ? " (owner-signed; signature not re-verified here)" : " (unsigned)"}`);
  const m = (mandate as { mandate?: { hardLimit?: string; dailyLimit?: string } }).mandate ?? (mandate as { hardLimit?: string; dailyLimit?: string });
  const fallback = m?.dailyLimit && m?.hardLimit ? (BigInt(m.dailyLimit) < BigInt(m.hardLimit) ? m.dailyLimit : m.hardLimit) : "0";
  let maxDurationSeconds: number | undefined;
  if (client) {
    maxDurationSeconds = await maxLockDurationSeconds(client).catch(() => undefined);
    console.log(`chain max lock duration: ${maxDurationSeconds === undefined ? "unknown (not checked)" : `${maxDurationSeconds} s (${(maxDurationSeconds / 86400).toFixed(1)} days)`}`);
  }
  const recipients = env.SIGNET_LOCK_RECIPIENTS ? env.SIGNET_LOCK_RECIPIENTS.split(",").map((s) => s.trim()).filter(Boolean) : [merchant];
  const r = compileLock({
    mandate,
    agentAccount: agent,
    merchantAccounts: recipients,
    amount: flag("amount") ?? fallback,
    expiry: flag("expiry"),
    maxDurationSeconds,
  });
  const issues = [...r.issues];
  if (r.spec && r.spec.owner !== owner) issues.push(`mandate_owner_is_not_the_devnet_owner (${r.spec.owner} vs ${owner})`);
  return { spec: issues.length ? undefined : r.spec, issues, owner, agent, merchant };
}

function lockConfigOf(spec: LockSpec): LockConfig.Type {
  return LockConfig.simpleV0(
    spec.recipients.map((a) => CborAccountAddress.fromBase58(a)),
    CborEpoch.fromEpochSeconds(BigInt(spec.expiryEpochSeconds)),
    spec.grants.map((g) => ({ account: CborAccountAddress.fromBase58(g.account), roles: g.roles.map((r) => r as LockConfig.SimpleV0Capability) })),
    [TokenId.fromString(spec.token)],
    spec.keepAlive,
    undefined,
    LockMetadata.encode(spec.metadata),
  );
}

// ---- commands ----------------------------------------------------------------------------------------

async function status() {
  const client = grpc();
  const cs = await client.getConsensusStatus();
  console.log(`node: protocol ${cs.protocolVersion}, last final block ${cs.lastFinalizedBlock.toString()}`);
  const maxDur = await maxLockDurationSeconds(client).catch(() => undefined);
  console.log(`max lock duration: ${maxDur === undefined ? "unknown" : `${maxDur} s (${(maxDur / 86400).toFixed(1)} days)`}`);
  const tokens = (env.DEVNET_TOKENS ?? "tDKK,IMT").split(",").map((s) => s.trim()).filter(Boolean);
  for (const t of tokens) {
    try {
      console.log(`token ${t}: ${await tokenDecimals(client, t)} decimals`);
    } catch (e) {
      console.log(`token ${t}: ${(e as Error).message}`);
    }
  }
  const roles: Role[] = ["owner", "agent", "merchant"];
  const ours = new Map<string, Role>();
  for (const role of roles) {
    const address = addressOf(role);
    ours.set(address, role);
    const info = await accountInfo(client, address);
    if (!info) {
      console.log(`${role.padEnd(8)} ${address}: not on chain`);
      continue;
    }
    const toks = info.accountTokens.map((t) => {
      const ms = moduleState(t.state);
      const avail = ms?.available ? `, available ${fmtToken(ms.available)}` : "";
      const locks = ms?.locks?.length ? `, locked in ${ms.locks.map((l) => `${l.lock.toString()}=${fmtToken(l.amount)}`).join(" ")}` : "";
      return `${t.id.toString()} ${fmtToken(t.state.balance)}${avail}${locks}`;
    });
    console.log(`${role.padEnd(8)} ${address} (index ${info.accountIndex}): ${fmtCcd(info.accountAmount)}; tokens: ${toks.length ? toks.join("; ") : "none"}`);
  }
  // Locks that name one of our accounts (grant, recipient or funds). Scans the chain's lock list (capped).
  const cap = Number(env.DEVNET_LOCK_SCAN ?? 2000);
  let scanned = 0;
  const found: string[] = [];
  try {
    for await (const id of client.getLockList()) {
      if (++scanned > cap) break;
      const info: LockInfo = Cbor.decode((await client.getLockInfo(id)).lockInfo, "LockInfo");
      const cfg = info.config[LockConfig.Variant.SimpleV0];
      const named = new Set<string>();
      cfg?.grants.forEach((g) => ours.has(g.account.address.address) && named.add(`${ours.get(g.account.address.address)}:${g.roles.join("+")}`));
      if (Array.isArray(cfg?.recipients)) cfg.recipients.forEach((r) => ours.has(r.address.address) && named.add(`${ours.get(r.address.address)}:recipient`));
      info.funds.forEach((f) => ours.has(f.account.address.address) && named.add(`${ours.get(f.account.address.address)}:funds`));
      if (named.size) {
        const funds = info.funds.map((f) => f.amounts.map((a) => `${a.token.toString()} ${fmtToken(a.amount)}`).join(",")).join("; ") || "empty";
        const exp = cfg ? new Date(Number(cfg.expiry.expiry.expiryEpochSeconds) * 1000).toISOString() : "?";
        found.push(`  ${id.toString()}  [${[...named].join(" ")}]  expires ${exp}  funds ${funds}`);
      }
    }
    console.log(`locks on chain scanned: ${Math.min(scanned, cap)}${scanned > cap ? ` (capped at ${cap})` : ""}; involving our accounts: ${found.length}`);
    found.forEach((l) => console.log(l));
  } catch (e) {
    console.log(`lock list: unavailable (${(e as Error).message})`);
  }
}

async function plan() {
  let client: ConcordiumGRPCClient | undefined = grpc();
  try {
    await client.getConsensusStatus();
  } catch {
    client = undefined;
    console.log("chain not reachable: max lock duration not checked");
  }
  const { spec, issues } = await buildSpec(client);
  if (!spec) {
    console.log(`REFUSED: ${issues.join(", ")}`);
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(spec, null, 2));
  if (client) {
    const d = await tokenDecimals(client, spec.token).catch(() => undefined);
    if (d !== undefined) console.log(`= ${fmtToken(TokenAmount.create(BigInt(spec.amount), d))} ${spec.token} locked until ${spec.expiry}`);
  }
}

/** Shared gate: summary, dry run, then (only with --send) balance checks and submission. */
async function finish(
  client: ConcordiumGRPCClient,
  sender: string,
  role: Role,
  label: string,
  payload: Payload.TokenUpdate,
  operations: string[],
  needs: { token?: string; amount?: TokenAmount.Type } = {},
  submit: (signer: AccountSigner) => Promise<string>,
) {
  const energy = Transaction.getEnergyCost(Transaction.tokenUpdate(payload));
  const fee = await feeFor(client, energy);
  const info = await accountInfo(client, sender);
  console.log(`\n${label}`);
  console.log(`  sender     ${role} ${sender}${info ? "" : " (NOT ON CHAIN)"}`);
  operations.forEach((o) => console.log(`  op         ${o}`));
  console.log(`  payload    TokenUpdate (unscoped), ${Payload.serialize(payload).length} bytes`);
  console.log(`  energy     ${energy.value} NRG, fee about ${fmtCcd(fee)}`);
  console.log(`  ${await dryRun(client, sender, payload, energy)}`);

  // Balance checks (fail closed).
  const problems: string[] = [];
  if (!info) problems.push(`${role} account is not on chain`);
  else {
    if (info.accountAmount.microCcdAmount === 0n) problems.push(`${role} has 0 CCD: fees cannot be paid (fund ${sender} with devnet CCD)`);
    else if (info.accountAmount.microCcdAmount < fee.microCcdAmount) problems.push(`${role} has ${fmtCcd(info.accountAmount)}, below the fee ${fmtCcd(fee)}`);
    if (needs.token && needs.amount) {
      const avail = Token.availableBalanceOf(TokenId.fromString(needs.token), info);
      if (!avail || avail.value < needs.amount.value)
        problems.push(`${role} has ${avail ? fmtToken(avail) : "no"} ${needs.token} available, needs ${fmtToken(needs.amount)}`);
    }
  }
  if (problems.length) {
    console.log(`\nSTOP: ${problems.join("; ")}`);
    if (SEND) process.exitCode = 1;
    return;
  }
  if (!SEND) {
    console.log("\nnot sent (pass --send to sign and submit)");
    return;
  }
  const hash = await submit(signerOf(role, sender));
  console.log(`submitted: ${hash}\n  ${EXPLORER}/?dcount=1&dentity=transaction&dhash=${hash}`);
}

async function create() {
  const client = grpc();
  const { spec, issues, owner } = await buildSpec(client);
  if (!spec) return refuse(`lock spec refused: ${issues.join(", ")}`);
  const decimals = await tokenDecimals(client, spec.token);
  const token = TokenId.fromString(spec.token);
  const amount = TokenAmount.create(BigInt(spec.amount), decimals);
  const ownerAddr = AccountAddress.fromBase58(owner);
  const info = await accountInfo(client, owner);
  if (!info) return refuse(`owner ${owner} is not on chain`);

  const proposal = Lock.create(client, ownerAddr, lockConfigOf(spec)).fund({ token, amount });
  const payload = await proposal.payload();
  const lockId = LockId.create(info.accountIndex, info.accountNonce.value, 0n);
  const ops = [
    `lockCreate simpleV0 token ${spec.token}, recipients ${spec.recipients.join(",")}, expiry ${spec.expiry}, keepAlive ${spec.keepAlive}`,
    ...spec.grants.map((g) => `  grant ${g.account}: ${g.roles.join(", ")}`),
    `  metadata ${JSON.stringify(spec.metadata)}`,
    `lockFund ${fmtToken(amount)} ${spec.token} from owner (predicted lock id ${lockId.toString()})`,
  ];
  // Funding cannot be simulated without tokens; also dry-run the create alone to check the config itself.
  const avail = Token.availableBalanceOf(token, info);
  if (!avail || avail.value < amount.value) {
    const createOnly = Payload.tokenUpdate(createTokenUpdatePayload({ operations: [{ [OperationType.LockCreate]: lockConfigOf(spec) } as Operation] }));
    const e = Transaction.getEnergyCost(Transaction.tokenUpdate(createOnly));
    console.log(`\n(owner holds no ${spec.token} to fund with; lockCreate alone) ${await dryRun(client, owner, createOnly, e)}`);
  }
  await finish(client, owner, "owner", "create + fund lock", payload, ops, { token: spec.token, amount }, async (signer) => {
    const tx = await proposal.submit(signer);
    console.log(`waiting for finalization of ${tx.toString()} ...`);
    const lock = await tx.waitUntilFinalized(120);
    console.log(`lock created: ${lock.info.lock.toString()}`);
    return tx.toString();
  });
}

function lockIdArg(): LockId.Type {
  const v = flag("lock") ?? env.SIGNET_LOCK_ID;
  if (!v) return refuse("pass --lock <lock id> (or SIGNET_LOCK_ID)");
  try {
    return LockId.fromString(v);
  } catch {
    return refuse(`${v} is not a lock id`);
  }
}

async function loadLock(client: ConcordiumGRPCClient): Promise<Lock.Type> {
  const id = lockIdArg();
  try {
    return await Lock.fromId(client, id);
  } catch (e) {
    return refuse(`lock ${id.toString()} not found (${(e as Error).message})`);
  }
}

function amountArg(): bigint {
  const v = flag("amount");
  if (!v || !/^\d+$/.test(v) || BigInt(v) <= 0n) return refuse("pass --amount <atomic units> (a positive integer)");
  return BigInt(v);
}

function lockToken(lock: Lock.Type): string {
  const cfg = lock.info.config[LockConfig.Variant.SimpleV0];
  if (!cfg || cfg.tokens.length !== 1) return refuse("lock is not a single-token simpleV0 lock");
  return cfg.tokens[0].toString();
}

/** Client-side capability/recipient/funds checks from the SDK; any failure is a refusal. */
async function validated(what: string, check: () => unknown | Promise<unknown>) {
  try {
    await check();
  } catch (e) {
    refuse(`${what} refused by lock rules: ${(e as Error).message}`);
  }
}

async function send() {
  const client = grpc();
  const lock = await loadLock(client);
  const agent = addressOf("agent");
  const owner = addressOf("owner");
  const to = flag("to") ?? addressOf("merchant");
  const token = lockToken(lock);
  const amount = TokenAmount.create(amountArg(), await tokenDecimals(client, token));
  const details: Lock.SendDetails = { token: TokenId.fromString(token), amount, source: AccountAddress.fromBase58(owner), recipient: AccountAddress.fromBase58(to) };
  await validated("send", () => Lock.validateSend(lock, AccountAddress.fromBase58(agent), details));
  const op = { [OperationType.LockSend]: { token: details.token, amount, lock: lock.info.lock, source: CborAccountAddress.fromBase58(owner), recipient: CborAccountAddress.fromBase58(to) } } as Operation;
  const payload = Payload.tokenUpdate(createTokenUpdatePayload({ operations: [op] }));
  await finish(client, agent, "agent", `send from lock ${lock.info.lock.toString()}`, payload, [`lockSend ${fmtToken(amount)} ${token}: owner ${owner} -> ${to}`], {}, async (signer) =>
    (await Lock.send(lock, AccountAddress.fromBase58(agent), details, signer, undefined, { validate: true })).toString(),
  );
}

async function release() {
  const client = grpc();
  const lock = await loadLock(client);
  const owner = addressOf("owner");
  const token = lockToken(lock);
  const amount = TokenAmount.create(amountArg(), await tokenDecimals(client, token));
  const details: Lock.ReleaseDetails = { token: TokenId.fromString(token), amount, source: AccountAddress.fromBase58(owner) };
  await validated("release", () => Lock.validateRelease(lock, AccountAddress.fromBase58(owner), details));
  const op = { [OperationType.LockRelease]: { token: details.token, amount, lock: lock.info.lock, source: CborAccountAddress.fromBase58(owner) } } as Operation;
  const payload = Payload.tokenUpdate(createTokenUpdatePayload({ operations: [op] }));
  await finish(client, owner, "owner", `release from lock ${lock.info.lock.toString()}`, payload, [`lockRelease ${fmtToken(amount)} ${token} back to owner ${owner}`], {}, async (signer) =>
    (await Lock.releaseFunds(lock, AccountAddress.fromBase58(owner), details, signer, undefined, { validate: true })).toString(),
  );
}

async function cancel() {
  const client = grpc();
  const lock = await loadLock(client);
  const owner = addressOf("owner");
  // After expiry the protocol lets anyone cancel any lock; this tool only cancels locks that grant our owner `cancel`.
  const cfg = lock.info.config[LockConfig.Variant.SimpleV0];
  if (!cfg?.grants.some((g) => g.account.address.address === owner && g.roles.includes(LockConfig.SimpleV0Capability.Cancel)))
    refuse(`lock ${lock.info.lock.toString()} does not grant the owner ${owner} cancel; not ours to cancel`);
  await validated("cancel", () => Lock.validateCancel(lock, AccountAddress.fromBase58(owner)));
  const op = { [OperationType.LockCancel]: { lock: lock.info.lock } } as Operation;
  const payload = Payload.tokenUpdate(createTokenUpdatePayload({ operations: [op] }));
  await finish(client, owner, "owner", `cancel lock ${lock.info.lock.toString()}`, payload, ["lockCancel (remaining funds return to their owners' free balance)"], {}, async (signer) =>
    (await Lock.cancel(lock, AccountAddress.fromBase58(owner), signer, undefined, { validate: true })).toString(),
  );
}

// ---- pay on delivery (src/core/hold.ts): the agent's hold, payable only to the merchant ----------------

/** The arbiter: --arbiter ACCOUNT, else DEVNET_ARBITER, else the devnet owner standing in (devnet has no arbiter). */
const arbiterOf = () => flag("arbiter") ?? env.DEVNET_ARBITER ?? addressOf("owner");

/**
 * Agent: lockCreate + lockFund of a hold for one order. Same spec and same checks as the offline merchant
 * (holdSpec, checkHold), so devnet and the mock cannot drift: agent {fund, send}, merchant {release},
 * arbiter {send, release}, expiry = now + --hours (default 48), metadata = the order hash (--order).
 */
async function holdCreate() {
  const client = grpc();
  const agent = addressOf("agent");
  const merchant = addressOf("merchant");
  const arbiter = arbiterOf();
  const tokenId = flag("token") ?? env.DEVNET_TOKEN ?? "tDKK";
  const amountAtomic = amountArg();
  const hours = Number(flag("hours") ?? 48);
  if (!(hours > 0 && hours <= 24 * 365)) return refuse("--hours must be between 0 and 8760");
  const order = flag("order") ?? "devnet-demo-" + Date.now().toString(36);
  const until = Math.ceil((Date.now() + hours * 3_600_000) / 1000) * 1000;
  const spec = holdSpec({ payer: agent, merchant, arbiter, token: tokenId, amount: amountAtomic, until, orderHash: order });
  const issues = checkHold({ ...spec, owner: agent }, { payer: agent, merchant, arbiter, token: tokenId, amount: amountAtomic, until, orderHash: order });
  if (issues.length) return refuse(`hold spec refused: ${issues.join(", ")}`);
  const decimals = await tokenDecimals(client, tokenId);
  const token = TokenId.fromString(tokenId);
  const amount = TokenAmount.create(amountAtomic, decimals);
  const info = await accountInfo(client, agent);
  if (!info) return refuse(`agent ${agent} is not on chain`);
  const config = LockConfig.simpleV0(
    spec.recipients.map((a) => CborAccountAddress.fromBase58(a)),
    CborEpoch.fromEpochSeconds(BigInt(spec.expiry / 1000)),
    spec.grants.map((g) => ({ account: CborAccountAddress.fromBase58(g.account), roles: g.roles.map((r) => r as LockConfig.SimpleV0Capability) })),
    [token],
    true,
    undefined,
    LockMetadata.encode(spec.metadata),
  );
  const proposal = Lock.create(client, AccountAddress.fromBase58(agent), config).fund({ token, amount });
  const payload = await proposal.payload();
  const lockId = LockId.create(info.accountIndex, info.accountNonce.value, 0n);
  const ops = [
    `lockCreate simpleV0 (hold) token ${tokenId}, recipient merchant ${merchant}, expiry ${new Date(spec.expiry).toISOString()}`,
    ...spec.grants.map((g) => `  grant ${g.account}: ${g.roles.join(", ")}`),
    `  metadata ${JSON.stringify(spec.metadata)}`,
    `lockFund ${fmtToken(amount)} ${tokenId} from agent (predicted lock id ${lockId.toString()})`,
  ];
  await finish(client, agent, "agent", "hold: create + fund (pay on delivery)", payload, ops, { token: tokenId, amount }, async (signer) => {
    const tx = await proposal.submit(signer);
    console.log(`waiting for finalization of ${tx.toString()} ...`);
    const lock = await tx.waitUntilFinalized(120);
    console.log(`hold created: ${lock.info.lock.toString()}`);
    return tx.toString();
  });
}

/** Agent: capture --amount from its hold to the merchant (the price of what was delivered). */
async function holdCapture() {
  const client = grpc();
  const lock = await loadLock(client);
  const agent = addressOf("agent");
  const merchant = addressOf("merchant");
  const token = lockToken(lock);
  const amount = TokenAmount.create(amountArg(), await tokenDecimals(client, token));
  const details: Lock.SendDetails = { token: TokenId.fromString(token), amount, source: AccountAddress.fromBase58(agent), recipient: AccountAddress.fromBase58(merchant) };
  await validated("capture", () => Lock.validateSend(lock, AccountAddress.fromBase58(agent), details));
  const op = { [OperationType.LockSend]: { token: details.token, amount, lock: lock.info.lock, source: CborAccountAddress.fromBase58(agent), recipient: CborAccountAddress.fromBase58(merchant) } } as Operation;
  const payload = Payload.tokenUpdate(createTokenUpdatePayload({ operations: [op] }));
  await finish(client, agent, "agent", `capture from hold ${lock.info.lock.toString()}`, payload, [`lockSend ${fmtToken(amount)} ${token}: agent's hold -> merchant ${merchant}`], {}, async (signer) =>
    (await Lock.send(lock, AccountAddress.fromBase58(agent), details, signer, undefined, { validate: true })).toString(),
  );
}

/** Merchant: release --amount of the agent's hold back to the agent (what it will not be paid for). */
async function holdRelease() {
  const client = grpc();
  const lock = await loadLock(client);
  const agent = addressOf("agent");
  const merchant = addressOf("merchant");
  const token = lockToken(lock);
  const amount = TokenAmount.create(amountArg(), await tokenDecimals(client, token));
  const details: Lock.ReleaseDetails = { token: TokenId.fromString(token), amount, source: AccountAddress.fromBase58(agent) };
  await validated("release", () => Lock.validateRelease(lock, AccountAddress.fromBase58(merchant), details));
  const op = { [OperationType.LockRelease]: { token: details.token, amount, lock: lock.info.lock, source: CborAccountAddress.fromBase58(agent) } } as Operation;
  const payload = Payload.tokenUpdate(createTokenUpdatePayload({ operations: [op] }));
  await finish(client, merchant, "merchant", `release from hold ${lock.info.lock.toString()}`, payload, [`lockRelease ${fmtToken(amount)} ${token} back to agent ${agent}`], {}, async (signer) =>
    (await Lock.releaseFunds(lock, AccountAddress.fromBase58(merchant), details, signer, undefined, { validate: true })).toString(),
  );
}

const commands: Record<string, () => Promise<void>> = { status, plan, create, send, release, cancel, "hold-create": holdCreate, "hold-capture": holdCapture, "hold-release": holdRelease };

async function main() {
  const run = commands[command];
  if (!run) {
    console.log("usage: npx tsx lock.ts <status|plan|create|send|release|cancel|hold-create|hold-capture|hold-release> [--lock ID] [--amount N] [--to ACCOUNT] [--expiry ISO] [--hours H] [--order HASH] [--send]");
    process.exitCode = command === "help" ? 0 : 1;
    return;
  }
  await run();
}

main()
  .catch((e) => {
    console.error(e instanceof Refusal ? `REFUSED: ${e.message}` : `error: ${(e as Error).message}`);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(), 50));
