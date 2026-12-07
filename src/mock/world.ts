import { createHash, generateKeyPairSync, sign as edSign, verify as edVerify, KeyObject } from "node:crypto";
import { cis8CanonicalMessage, externalKeyIssues, PERSONAL_SIGN, type Cis8Registration, type ExternalKey, type ExternalKeyReader } from "../core/external-agent.js";
import { verifyPersonal } from "../core/secp256k1.js";
import type { PaymentPayload, PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { canonicalJson, hashOf, randomHex } from "../core/canonical.js";
import type { AnchorReceipt, AnchorSink } from "../core/anchor.js";
import type {
  AccountProver,
  AccountVerifier,
  AgentRegistry,
  AttributeProof,
  AttributeProver,
  AttributeVerifier,
  BadgeVerdict,
  ChainReader,
  DomainVerifier,
  AtomicStatement,
  CheckedPresentation,
  OwnerKind,
  PaymentRail,
  PresentationChecker,
  PresentationWallet,
  ProofRequester,
} from "../core/types.js";
import { atomicStatements, issuerIndex, readRequest } from "../core/proofs.js";
import type { BondSpec, LockBook, LockView } from "../core/bond.js";
import { checkHold, holdExtra, holdSpec, HOLD_SCHEME } from "../core/hold.js";
import type { SpendChainReader } from "../core/spendproof.js";
import { CIS4_TEMPLATE_MODULE, type CredentialEntryView, type CredentialRegistryReader, type CredentialState } from "../core/credential.js";

/**
 * Offline stand-in for Concordium testnet: accounts with ed25519 keys and identity-provider
 * indices, a CIS-8004-like registry, PLT balances, a sponsoring facilitator and RegisterData.
 * Used by tests and `npm run demo`. Every value it returns is marked as mock where relevant.
 */
export const MOCK_NETWORK = "ccd:mock";

/** The mock CIS-8 External Key Registry sits at the testnet address; its genesis hash is a fixed stand-in. */
export const MOCK_CIS8 = "12801,0";
const MOCK_GENESIS = createHash("sha256").update("signet-mock-genesis").digest();
const cis8Id = (k: ExternalKey) => `${k.namespace}|${k.keyType}|${k.publicKey.toLowerCase()}`;

/** Identity-provider indices used by the mock (live values come from config). */
export const MOCK_IDP = { human: 0, business: 3, agent: 7 } as const;

interface Account {
  address: string;
  pub: KeyObject;
  priv: KeyObject;
  ipIdentity: number;
  dob?: string;
  /** Identity attributes in Concordium form (dob and idDocExpiresAt as YYYYMMDD, legalName, ...). */
  attributes: Record<string, string>;
  balances: Map<string, bigint>;
}

interface AgentRecord {
  badge: string;
  owner: string;
  agentWallet?: string;
  active: boolean;
  cardHashMatches: boolean;
  metadata: Record<string, string>;
}

export class MockWorld {
  accounts = new Map<string, Account>();
  agents = new Map<string, AgentRecord>();
  dataRegistrations: { txHash: string; sender: string; data: string; ts: string }[] = [];
  /** Settled transfers by tx hash (stands in for the chain; a tx can only be included once). */
  transfers = new Map<string, { from: string; to: string; asset: string; amount: string; sponsor: string; memo?: string; viaLock?: string }>();
  facilitator: string;
  /** Mock DNS: TXT records at _signet.<domain>. */
  dnsTxt = new Map<string, string[]>();
  /** Simulated time to finality for settlements (tests use it to force overlapping requests). */
  settleLatencyMs = 0;

  constructor() {
    this.facilitator = this.createAccount("human").address;
  }

  createAccount(kind: Exclude<OwnerKind, "unknown">, opts: { dob?: string; attributes?: Record<string, string> } = {}): Account {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const address = "mock" + randomHex(20);
    const attributes: Record<string, string> = { idDocExpiresAt: "20991231", ...(opts.dob ? { dob: opts.dob.replaceAll("-", "") } : {}), ...opts.attributes };
    const acc: Account = { address, pub: publicKey, priv: privateKey, ipIdentity: MOCK_IDP[kind], dob: opts.dob, attributes, balances: new Map() };
    this.accounts.set(address, acc);
    return acc;
  }

  mint(address: string, asset: string, amount: bigint) {
    const a = this.mustAccount(address);
    a.balances.set(asset, (a.balances.get(asset) ?? 0n) + amount);
  }

  balance(address: string, asset: string): bigint {
    return this.mustAccount(address).balances.get(asset) ?? 0n;
  }

  registerAgent(owner: string, opts: { agentWallet?: string; metadata?: Record<string, string> } = {}): string {
    const badge = "Mock" + randomHex(8);
    this.agents.set(badge, { badge, owner, agentWallet: opts.agentWallet, active: true, cardHashMatches: true, metadata: opts.metadata ?? {} });
    return badge;
  }

  /**
   * Sets the badge's `signet.mandate` metadata. Like CIS-8004 `setMetadata`, only the token's current
   * owner may do this; the agentWallet cannot.
   */
  publishMandate(badge: string, hash: string, sender: string) {
    const r = this.agents.get(badge);
    if (!r) throw new Error(`unknown mock badge ${badge}`);
    if (sender !== r.owner) throw new Error("Unauthorized: only the badge owner can set metadata");
    r.metadata["signet.mandate"] = hash;
  }

  /** Block height of the last mock block; every transaction gets its own block. */
  height = 100n;
  /** Next nonce per account, and sender/block of every account transaction (for spend proofs). */
  nonces = new Map<string, bigint>();
  txIndex = new Map<string, { sender: string; blockHeight: bigint; blockTime: number }>();
  blockTimes = new Map<bigint, number>();
  /** A block of its own for a transaction that does not use an account nonce here (e.g. the owner's Stop). */
  private nextBlock(): bigint {
    this.height += 1n;
    this.blockTimes.set(this.height, Date.now());
    return this.height;
  }

  /** An account transaction lands in a new block and uses the sender's next nonce. */
  recordTx(txHash: string, sender: string) {
    this.height += 1n;
    this.blockTimes.set(this.height, Date.now());
    this.nonces.set(sender, this.nextNonce(sender) + 1n);
    this.txIndex.set(txHash, { sender, blockHeight: this.height, blockTime: Date.now() });
  }

  /** A plain transfer with memo signed by `from` (refunds, top-ups); refused if the balance is short. */
  transfer(from: string, to: string, asset: string, amount: bigint, memo?: string): string {
    if (this.balance(from, asset) < amount) throw new Error("insufficient_funds");
    const txHash = randomHex(32);
    this.mustAccount(from).balances.set(asset, this.balance(from, asset) - amount);
    this.mint(to, asset, amount);
    this.transfers.set(txHash, { from, to, asset, amount: amount.toString(), sponsor: from, ...(memo ? { memo } : {}) });
    this.recordTx(txHash, from);
    return txHash;
  }

  // ---- Protocol-Level Locks (devnet semantics, modelled offline) -----------------------------------
  /** Locked funds stay the owner's but cannot be spent by it; here they sit in the lock until moved. */
  locks = new Map<string, { view: LockView }>();
  /** Lock-create transactions: which lock each one funded, as created (for spend proofs and receipts). */
  lockFundings = new Map<string, { lockId: string; owner: string; token: string; recipients: string[]; amount: string; order?: string }>();
  private nextLock = 1;

  /** Creates and funds a lock from `owner`'s balance in one owner-sent transaction. */
  createLock(owner: string, spec: BondSpec, txHash = randomHex(32)): { lockId: string; tx: string } {
    if (this.balance(owner, spec.token) < spec.amount) throw new Error("insufficient_funds");
    this.mustAccount(owner).balances.set(spec.token, this.balance(owner, spec.token) - spec.amount);
    const id = `${this.nextLock++},0,0`;
    this.locks.set(id, { view: { id, owner, token: spec.token, recipients: [...spec.recipients], amount: spec.amount, expiry: spec.expiry, grants: spec.grants.map((g) => ({ ...g, roles: [...g.roles] })), metadata: spec.metadata } });
    this.lockFundings.set(txHash, { lockId: id, owner, token: spec.token, recipients: [...spec.recipients], amount: spec.amount.toString(), order: spec.metadata.signet.order });
    this.recordTx(txHash, owner);
    return { lockId: id, tx: txHash };
  }

  lockBook(): LockBook {
    const world = this;
    const roles = (l: LockView, a: string) => new Set(l.grants.filter((g) => g.account === a).flatMap((g) => g.roles));
    const must = (id: string) => {
      const l = world.locks.get(id);
      if (!l) throw new Error("unknown_lock");
      return l.view;
    };
    return {
      async create(owner, spec) {
        return world.createLock(owner, spec);
      },
      async send(id, sender, to, amount, memo) {
        const l = must(id);
        if (Date.now() > l.expiry) throw new Error("lock_expired");
        if (!roles(l, sender).has("send")) throw new Error("not_granted:send");
        if (!l.recipients.includes(to)) throw new Error("not_a_recipient");
        if (amount > l.amount) throw new Error("insufficient_locked");
        l.amount -= amount;
        world.mint(to, l.token, amount);
        const tx = randomHex(32);
        world.transfers.set(tx, { from: l.owner, to, asset: l.token, amount: amount.toString(), sponsor: sender, viaLock: id, ...(memo ? { memo } : {}) });
        world.recordTx(tx, sender);
        return tx;
      },
      async release(id, sender, amount) {
        const l = must(id);
        if (!roles(l, sender).has("release")) throw new Error("not_granted:release");
        if (amount > l.amount) throw new Error("insufficient_locked");
        l.amount -= amount;
        world.mint(l.owner, l.token, amount);
        const tx = randomHex(32);
        world.recordTx(tx, sender);
        return tx;
      },
      async cancel(id, sender) {
        const l = must(id);
        if (Date.now() <= l.expiry && !roles(l, sender).has("cancel")) throw new Error("not_granted:cancel");
        world.mint(l.owner, l.token, l.amount);
        l.amount = 0n;
        const tx = randomHex(32);
        world.recordTx(tx, sender);
        return tx;
      },
      async info(id) {
        const l = world.locks.get(id)?.view;
        return l ? { ...l, recipients: [...l.recipients], grants: l.grants.map((g) => ({ ...g, roles: [...g.roles] })) } : undefined;
      },
    };
  }

  nextNonce(account: string): bigint {
    return this.nonces.get(account) ?? 1n;
  }

  spendReader(): SpendChainReader {
    return {
      nextNonce: async (account) => this.nextNonce(account),
      accountTx: async (txHash) => {
        const i = this.txIndex.get(txHash);
        if (!i) return undefined;
        const t = this.transfers.get(txHash);
        const f = this.lockFundings.get(txHash);
        return {
          ...i,
          transfers: t ? [{ from: t.from, to: t.to, asset: t.asset, amount: t.amount, ...(t.viaLock ? { viaLock: t.viaLock } : {}) }] : [],
          ...(f && f.owner === i.sender ? { lockFunded: [{ asset: f.token, amount: f.amount }] } : {}),
          ...((r) => (r ? { registered: r.data } : {}))(this.dataRegistrations.find((d) => d.txHash === txHash && d.sender === i.sender)),
        };
      },
    };
  }

  /** CIS-4 credential registries (Web3 ID), keyed by contract address "index,subindex". */
  credentialRegistries = new Map<string, { owner: string; module: string; issuerKey?: string; entries: Map<string, { info: CredentialEntryView; revoked: boolean; since: bigint; changes: { height: bigint; revoked: boolean }[] }> }>();
  private nextContract = 9000;

  /** Like init_credential_registry: the sender becomes the registry's owner and issuer. */
  initCredentialRegistry(owner: string, module = CIS4_TEMPLATE_MODULE, issuerKey?: string): string {
    const address = `${this.nextContract++},0`;
    this.credentialRegistries.set(address, { owner, module, issuerKey, entries: new Map() });
    return address;
  }

  private issuerRegistry(sender: string, registry: string) {
    const r = this.credentialRegistries.get(registry);
    if (!r) throw new Error(`no credential registry ${registry}`);
    if (r.owner !== sender) throw new Error("Unauthorized: only the registry's issuer");
    return r;
  }

  registerCredential(sender: string, registry: string, info: CredentialEntryView) {
    const r = this.issuerRegistry(sender, registry);
    if (r.entries.has(info.holderKey)) throw new Error("CredentialAlreadyExists");
    r.entries.set(info.holderKey, { info, revoked: false, since: this.nextBlock(), changes: [] });
  }

  /** revokeCredentialIssuer (the owner's Stop). */
  revokeCredential(sender: string, registry: string, holderKey: string) {
    const e = this.issuerRegistry(sender, registry).entries.get(holderKey);
    if (!e) throw new Error("CredentialNotFound");
    e.revoked = true;
    e.changes.push({ height: this.nextBlock(), revoked: true });
  }

  /** The template's restoreCredential (issuer only). */
  restoreCredential(sender: string, registry: string, holderKey: string) {
    const e = this.issuerRegistry(sender, registry).entries.get(holderKey);
    if (!e) throw new Error("CredentialNotFound");
    e.revoked = false;
    e.changes.push({ height: this.nextBlock(), revoked: false });
  }

  credentialReader(): CredentialRegistryReader {
    const world = this;
    return {
      registry: async (address) => {
        const r = world.credentialRegistries.get(address);
        return r ? { owner: r.owner, module: r.module } : undefined;
      },
      issuerKey: async (address) => world.credentialRegistries.get(address)?.issuerKey,
      status: async (address, holderKey): Promise<CredentialState | undefined> => {
        const e = world.credentialRegistries.get(address)?.entries.get(holderKey);
        if (!e) return undefined;
        const now = Date.now();
        if (e.revoked) return "revoked";
        if (now < e.info.validFrom) return "not_activated";
        if (e.info.validUntil !== undefined && now > e.info.validUntil) return "expired";
        return "active";
      },
      entry: async (address, holderKey) => world.credentialRegistries.get(address)?.entries.get(holderKey)?.info,
      statusAt: async (address, holderKey, blockHash): Promise<CredentialState | undefined> => {
        const m = /^mock-block-(\d+)$/.exec(blockHash);
        const e = world.credentialRegistries.get(address)?.entries.get(holderKey);
        if (!m || !e) return undefined;
        const h = BigInt(m[1]);
        if (h < e.since) return undefined;
        const t = world.blockTimes.get(h) ?? Date.now();
        if ([...e.changes].reverse().find((c) => c.height <= h)?.revoked) return "revoked";
        if (t < e.info.validFrom) return "not_activated";
        if (e.info.validUntil !== undefined && t > e.info.validUntil) return "expired";
        return "active";
      },
    };
  }

  // ---- CIS-8 External Key Registry (one instance, at the testnet address) --------------------------

  /** Active and revoked registrations, keyed by namespace|keyType|publicKey. */
  cis8 = new Map<string, Cis8Registration>();

  /** What the external key must sign for `sender` (mock accounts are not Base58, so their 32 bytes are a hash). */
  cis8Message(sender: string, key: ExternalKey): Buffer {
    return cis8CanonicalMessage({ account: createHash("sha256").update(sender).digest(), contract: { index: 12801n, subindex: 0n }, genesisHash: MOCK_GENESIS, key });
  }

  /**
   * Like CIS-8 `registerExternalKey`: the proof must be the key's personal_sign over the canonical message
   * for `sender`; an active binding to another account is displaced (that is how a key changes hands).
   */
  registerExternalKey(sender: string, key: ExternalKey, signature: Uint8Array, metadata: Record<string, string> = {}) {
    this.mustAccount(sender);
    if (externalKeyIssues(key).length) throw new Error("MalformedExternalKey");
    if (!verifyPersonal(this.cis8Message(sender, key), signature, Buffer.from(key.publicKey, "hex"))) throw new Error("InvalidProof");
    const id = cis8Id(key);
    const cur = this.cis8.get(id);
    if (cur?.status === "Active" && cur.owner === sender) throw new Error("AlreadyRegistered");
    this.cis8.set(id, { owner: sender, key: { ...key }, proofScheme: PERSONAL_SIGN, metadata: { ...metadata }, status: "Active", lastUpdated: Date.now() });
  }

  /** CIS-8 `updateMetadata` (owner only). */
  updateExternalKeyMetadata(sender: string, key: ExternalKey, metadata: Record<string, string>) {
    const r = this.cis8.get(cis8Id(key));
    if (!r || r.status !== "Active") throw new Error("NotRegistered");
    if (r.owner !== sender) throw new Error("Unauthorized");
    r.metadata = { ...metadata };
  }

  /** CIS-8 `revoke` (owner only): the entry stays for audit but ownerOfKey no longer returns it. */
  revokeExternalKey(sender: string, key: ExternalKey) {
    const r = this.cis8.get(cis8Id(key));
    if (!r || r.status !== "Active") throw new Error("NotRegistered");
    if (r.owner !== sender) throw new Error("Unauthorized");
    r.status = "Revoked";
    r.lastUpdated = Date.now();
  }

  externalKeyReader(): ExternalKeyReader {
    const world = this;
    return {
      registry: MOCK_CIS8,
      network: MOCK_NETWORK,
      ownerOfKey: async (key) => {
        const r = world.cis8.get(cis8Id(key));
        return r && r.status === "Active" ? { ...r, metadata: { ...r.metadata } } : undefined;
      },
    };
  }

  revoke(badge: string) {
    const r = this.agents.get(badge);
    if (r) r.active = false;
  }

  tamperCard(badge: string) {
    const r = this.agents.get(badge);
    if (r) r.cardHashMatches = false;
  }

  mustAccount(address: string): Account {
    const a = this.accounts.get(address);
    if (!a) throw new Error(`unknown mock account ${address}`);
    return a;
  }

  kindOf(ip: number): OwnerKind {
    return ip === MOCK_IDP.agent ? "agent" : ip === MOCK_IDP.business ? "business" : ip === MOCK_IDP.human ? "human" : "unknown";
  }

  // ---- adapters --------------------------------------------------------------------------

  registry(): AgentRegistry {
    return {
      check: async (badge: string): Promise<BadgeVerdict> => {
        const r = this.agents.get(badge);
        if (!r) return { badge, network: MOCK_NETWORK, found: false, active: false, cardHashMatches: false, verified: false, ownerKind: "unknown", issues: ["not_registered"] };
        const owner = this.accounts.get(r.owner);
        const issues: string[] = [];
        if (!r.active) issues.push("revoked");
        if (!r.cardHashMatches) issues.push("card_hash_mismatch");
        return {
          badge,
          network: MOCK_NETWORK,
          found: true,
          active: r.active,
          cardHashMatches: r.cardHashMatches,
          verified: r.active && r.cardHashMatches,
          owner: r.owner,
          agentWallet: r.agentWallet,
          agentUri: `https://cards.mock/${badge}.json`,
          ownerKind: owner ? this.kindOf(owner.ipIdentity) : "unknown",
          identityProvider: owner?.ipIdentity,
          mandateHash: r.metadata["signet.mandate"],
          issues,
        };
      },
    };
  }

  prover(address: string): AccountProver {
    const a = this.mustAccount(address);
    return {
      account: address,
      sign: async (message: string) => edSign(null, Buffer.from(message), a.priv).toString("hex"),
    };
  }

  verifier(): AccountVerifier {
    return {
      verify: async (account, message, signature) => {
        const a = this.accounts.get(account);
        if (!a || typeof signature !== "string") return false;
        return edVerify(null, Buffer.from(message), a.pub, Buffer.from(signature, "hex"));
      },
    };
  }

  /** Simulates a zero-knowledge "age over N" proof from the account's identity attributes. */
  attributeProver(address: string): AttributeProver {
    const a = this.mustAccount(address);
    return {
      prove: async (kind, threshold, challenge): Promise<AttributeProof> => {
        const ok = !!a.dob && ageOn(a.dob, new Date()) >= threshold;
        const statement = canonicalJson({ kind, threshold, challenge, holds: ok });
        return { kind, threshold, proof: { mock: true, account: address, holds: ok, sig: edSign(null, Buffer.from(statement), a.priv).toString("hex") } };
      },
    };
  }

  attributeVerifier(): AttributeVerifier {
    return {
      verify: async (account, p, challenge) => {
        const proof = p.proof as { account: string; holds: boolean; sig: string };
        const a = this.accounts.get(account);
        if (!a || proof.account !== account || !proof.holds) return false;
        const statement = canonicalJson({ kind: p.kind, threshold: p.threshold, challenge, holds: true });
        return edVerify(null, Buffer.from(statement), a.pub, Buffer.from(proof.sig, "hex"));
      },
    };
  }

  // ---- verifiable presentations (stand-in for Verify & Access V1) ---------------------------------

  /** Anchors a request (CCDVRA stand-in) and returns it in VerificationRequestV1.JSON shape. */
  proofRequester(sender: string): ProofRequester {
    return {
      create: async (spec) => {
        const body = {
          type: "ConcordiumVerificationRequestV1",
          context: {
            type: "ConcordiumContextInformationV1",
            given: [
              { label: "Nonce", context: randomHex(32) },
              { label: "ConnectionID", context: randomHex(8) },
              { label: "ResourceID", context: spec.resourceId },
              { label: "ContextString", context: spec.contextString },
            ],
            requested: [{ label: "BlockHash" }],
          },
          subjectClaims: [{ type: "identity", source: [spec.source === "identity" ? "identityCredential" : "accountCredential"], statements: atomicStatements(spec.statements), issuers: spec.issuers.map((i) => `did:ccd:mock:idp:${i}`) }],
        };
        const txHash = randomHex(32);
        this.dataRegistrations.push({ txHash, sender, data: Buffer.from(canonicalJson({ type: "CCDVRA", hash: hashOf(body), public: spec.info ?? {} })).toString("hex"), ts: new Date().toISOString() });
        return { ...body, transactionRef: txHash };
      },
    };
  }

  /** What a wallet can prove from this account's identity, or undefined if a statement does not hold. */
  private proveStatements(a: Account, stmts: AtomicStatement[]): AtomicStatement[] | undefined {
    const out: AtomicStatement[] = [];
    for (const st of stmts) {
      const v = a.attributes[st.attributeTag];
      if (v === undefined) return undefined;
      if (st.type === "RevealAttribute") out.push({ type: "AttributeValue", attributeTag: st.attributeTag, attributeValue: v });
      else if (st.type === "AttributeInRange") {
        if (!(v >= st.lower && v < st.upper)) return undefined;
        out.push(st);
      } else if (st.type === "AttributeInSet" || st.type === "AttributeNotInSet") {
        if (st.set.includes(v) !== (st.type === "AttributeInSet")) return undefined;
        out.push(st);
      } else if (st.type === "AttributeValue") {
        if (v !== st.attributeValue) return undefined;
        out.push(st);
      } else return undefined;
    }
    return out;
  }

  /**
   * The person's wallet holding `address`. `answer` decides per request (true = approve); a request it
   * cannot prove (wrong issuer, attribute missing or out of range) is declined like a real wallet would.
   */
  wallet(address: string, answer: boolean | ((request: unknown, display: { title: string; text: string }) => boolean) = true): PresentationWallet & { shown: { title: string; text: string }[] } {
    const a = this.mustAccount(address);
    const shown: { title: string; text: string }[] = [];
    return {
      shown,
      present: async (request, display) => {
        shown.push(display);
        if (!(typeof answer === "function" ? answer(request, display) : answer)) return undefined;
        const v = readRequest(request);
        if (!v) return undefined;
        const credentials = [];
        for (const c of v.claims) {
          if (!c.issuers.map(issuerIndex).includes(a.ipIdentity)) return undefined;
          const statements = this.proveStatements(a, c.statements);
          if (!statements) return undefined;
          credentials.push({ account: address, issuer: a.ipIdentity, statements });
        }
        const { transactionRef: _t, ...body } = request as Record<string, unknown>;
        const signed = { requestHash: hashOf(body), credentials };
        return { type: "MockPresentationV1", ...signed, sig: edSign(null, Buffer.from(canonicalJson(signed)), a.priv).toString("hex") };
      },
    };
  }

  /**
   * Checks like VerificationAuditRecordV1.createChecked: request anchored, presentation for this exact
   * request, signed by each credential's account, statements as requested and true for that identity
   * (the ZK soundness stand-in). With `auditSender`, anchors a CCDVAA stand-in.
   */
  presentationChecker(auditSender?: string): PresentationChecker {
    return {
      check: async (request, presentation, info): Promise<CheckedPresentation> => {
        const fail = (error: string): CheckedPresentation => ({ ok: false, error, subjects: [] });
        const v = readRequest(request);
        if (!v || !v.anchorTx) return fail("bad request");
        const { transactionRef: _t, ...body } = request as Record<string, unknown>;
        const anchor = this.dataRegistrations.find((d) => d.txHash === v.anchorTx);
        if (!anchor || JSON.parse(Buffer.from(anchor.data, "hex").toString("utf8")).hash !== hashOf(body)) return fail("request anchor not found");
        const p = presentation as { type?: string; requestHash?: string; credentials?: { account: string; issuer: number; statements: AtomicStatement[] }[]; sig?: string };
        if (p?.type !== "MockPresentationV1" || p.requestHash !== hashOf(body) || !Array.isArray(p.credentials) || p.credentials.length !== v.claims.length) return fail("presentation does not match request");
        for (let i = 0; i < v.claims.length; i++) {
          const c = p.credentials[i];
          const acc = this.accounts.get(c?.account);
          if (!acc || acc.ipIdentity !== c.issuer || !v.claims[i].issuers.map(issuerIndex).includes(c.issuer)) return fail("credential issuer not accepted");
          const truth = this.proveStatements(acc, v.claims[i].statements);
          if (!truth || canonicalJson(truth) !== canonicalJson(c.statements)) return fail("statements not proven");
        }
        const signed = { requestHash: p.requestHash, credentials: p.credentials };
        const signers = new Set(p.credentials.map((c) => c.account));
        for (const s of signers) if (!edVerify(null, Buffer.from(canonicalJson(signed)), this.mustAccount(s).pub, Buffer.from(String(p.sig), "hex"))) return fail("bad signature");
        let auditAnchorTx: string | undefined;
        if (auditSender) {
          auditAnchorTx = randomHex(32);
          this.dataRegistrations.push({ txHash: auditAnchorTx, sender: auditSender, data: Buffer.from(canonicalJson({ type: "CCDVAA", hash: hashOf({ request, presentation }), public: info ?? {} })).toString("hex"), ts: new Date().toISOString() });
        }
        // An identity credential names no account (like the ID app's answers), only its issuer.
        return { ok: true, subjects: p.credentials.map((c, i) => ({ ...(v.claims[i].source.includes("accountCredential") ? { account: c.account } : {}), issuer: c.issuer, statements: c.statements })), auditAnchorTx };
      },
    };
  }

  anchorSink(sender: string): AnchorSink {
    return {
      network: MOCK_NETWORK,
      register: async (data: Uint8Array): Promise<AnchorReceipt> => {
        const txHash = randomHex(32);
        this.dataRegistrations.push({ txHash, sender, data: Buffer.from(data).toString("hex"), ts: new Date().toISOString() });
        this.recordTx(txHash, sender);
        return { txHash, network: MOCK_NETWORK, explorerUrl: `mock://tx/${txHash}` };
      },
    };
  }

  /** Publishes `_signet.<domain> TXT "signet-account=<account>"` in the mock DNS. */
  proveDomain(domain: string, account: string) {
    this.dnsTxt.set(`_signet.${domain.toLowerCase()}`, [`signet-account=${account}`]);
  }

  domainVerifier(): DomainVerifier {
    return {
      verify: async (domain, account) => (this.dnsTxt.get(`_signet.${domain.toLowerCase()}`) ?? []).includes(`signet-account=${account}`),
      controllers: async (domain) => this.dnsTxt.get(`_controllers.${domain.toLowerCase()}`) ?? [],
    };
  }

  /** Finalized-chain view for receipt verification. */
  chainReader(): ChainReader {
    return {
      network: MOCK_NETWORK,
      registeredData: async (txHash) => {
        const r = this.dataRegistrations.find((d) => d.txHash === txHash);
        return r ? { sender: r.sender, data: new Uint8Array(Buffer.from(r.data, "hex")) } : undefined;
      },
      transfers: async (txHash) => {
        const t = this.transfers.get(txHash);
        return t ? [{ from: t.from, to: t.to, asset: t.asset, amount: t.amount, memo: t.memo, ...(t.viaLock ? { viaLock: t.viaLock } : {}) }] : undefined;
      },
      lockFunding: async (txHash) => {
        const f = this.lockFundings.get(txHash);
        return f && { ...f, recipients: [...f.recipients] };
      },
      txBlock: async (txHash) => {
        const t = this.txIndex.get(txHash);
        return t && { hash: `mock-block-${t.blockHeight}`, height: t.blockHeight, time: t.blockTime };
      },
    };
  }

  /** Payer-side rail bound to one sender account. Seller side ignores `sender`. */
  rail(sender?: string): PaymentRail {
    const world = this;
    return {
      network: MOCK_NETWORK,
      async requirements({ payTo, asset, amount, memo, maxTimeoutSeconds = 120, hold }) {
        const extra = { feePayer: world.facilitator, ...(memo === undefined ? {} : { memo }), ...(hold ? holdExtra(hold) : {}) };
        return { scheme: hold ? HOLD_SCHEME : "exact", network: MOCK_NETWORK, asset, amount: amount.toString(), payTo, maxTimeoutSeconds, extra } as PaymentRequirements;
      },
      async createPayment(req) {
        if (!sender) throw new Error("rail has no sender");
        if (req.scheme === HOLD_SCHEME) {
          // Pay on delivery: a signed lock-create for the merchant to submit (core/hold.ts).
          const h = req.extra.hold as { arbiter: string; until: number; orderHash: string };
          const spec = holdSpec({ payer: sender, merchant: req.payTo, arbiter: h.arbiter, token: req.asset, amount: BigInt(req.amount), until: h.until, orderHash: h.orderHash });
          const tx = { version: 1, kind: "lock_create", sender, sponsor: String(req.extra.feePayer), spec: { ...spec, amount: spec.amount.toString() }, accountNonce: world.nextNonce(sender).toString(), nonce: randomHex(8), expiry: Math.floor(Date.now() / 1000) + 300 };
          const sig = edSign(null, Buffer.from(canonicalJson(tx)), world.mustAccount(sender).priv).toString("hex");
          return { x402Version: 2, accepted: req, payload: { signedTransaction: tx, signature: sig } } as PaymentPayload;
        }
        const memo = req.extra?.memo === undefined ? {} : { memo: String(req.extra.memo) };
        // Like a real account transaction: signed for the sender's next sequence number at signing time.
        const tx = { version: 1, sender, sponsor: String(req.extra.feePayer), to: req.payTo, asset: req.asset, amount: req.amount, ...memo, accountNonce: world.nextNonce(sender).toString(), nonce: randomHex(8), expiry: Math.floor(Date.now() / 1000) + 300 };
        const sig = edSign(null, Buffer.from(canonicalJson(tx)), world.mustAccount(sender).priv).toString("hex");
        return { x402Version: 2, accepted: req, payload: { signedTransaction: tx, signature: sig } } as PaymentPayload;
      },
      async verify(p, req): Promise<VerifyResponse> {
        const tx = p.payload.signedTransaction as Record<string, any>;
        const sig = p.payload.signature as string;
        const a = world.accounts.get(tx?.sender);
        if (!a) return { isValid: false, invalidReason: "unknown_sender" };
        if (!edVerify(null, Buffer.from(canonicalJson(tx)), a.pub, Buffer.from(sig, "hex"))) return { isValid: false, invalidReason: "bad_sender_signature", payer: tx.sender };
        if ((req.scheme === HOLD_SCHEME) !== (tx.kind === "lock_create")) return { isValid: false, invalidReason: "wrong_scheme", payer: tx.sender };
        if (tx.kind === "lock_create") {
          const h = req.extra?.hold as { arbiter: string; until: number; orderHash: string } | undefined;
          if (!h) return { isValid: false, invalidReason: "hold_terms_missing", payer: tx.sender };
          const spec = tx.spec ?? {};
          const issues = checkHold({ ...spec, owner: tx.sender, amount: /^\d+$/.test(String(spec.amount)) ? BigInt(spec.amount) : -1n, recipients: spec.recipients ?? [], grants: spec.grants ?? [] }, { payer: tx.sender, merchant: req.payTo, arbiter: h.arbiter, token: req.asset, amount: BigInt(req.amount), until: h.until, orderHash: h.orderHash });
          if (issues.length) return { isValid: false, invalidReason: issues.join(","), payer: tx.sender };
          if (tx.sponsor !== world.facilitator) return { isValid: false, invalidReason: "wrong_sponsor", payer: tx.sender };
          if (tx.expiry < Date.now() / 1000) return { isValid: false, invalidReason: "expired", payer: tx.sender };
          if (world.balance(tx.sender, req.asset) < BigInt(req.amount)) return { isValid: false, invalidReason: "insufficient_funds", payer: tx.sender };
          return { isValid: true, payer: tx.sender };
        }
        if (tx.to !== req.payTo) return { isValid: false, invalidReason: "wrong_recipient", payer: tx.sender };
        if (tx.amount !== req.amount) return { isValid: false, invalidReason: "wrong_amount", payer: tx.sender };
        if (tx.asset !== req.asset) return { isValid: false, invalidReason: "wrong_asset", payer: tx.sender };
        if (tx.sponsor !== world.facilitator) return { isValid: false, invalidReason: "wrong_sponsor", payer: tx.sender };
        if (req.extra?.memo !== undefined && tx.memo !== req.extra.memo) return { isValid: false, invalidReason: "memo_mismatch", payer: tx.sender };
        if (tx.expiry < Date.now() / 1000) return { isValid: false, invalidReason: "expired", payer: tx.sender };
        if (world.balance(tx.sender, tx.asset) < BigInt(tx.amount)) return { isValid: false, invalidReason: "insufficient_funds", payer: tx.sender };
        return { isValid: true, payer: tx.sender };
      },
      async settle(p, req): Promise<SettleResponse> {
        if (world.settleLatencyMs) await new Promise((r) => setTimeout(r, world.settleLatencyMs));
        const v = await this.verify(p, req);
        const tx = p.payload.signedTransaction as Record<string, any>;
        if (!v.isValid) return { success: false, errorReason: v.invalidReason, transaction: "", network: MOCK_NETWORK, payer: v.payer };
        const txHash = hashOf({ tx, sig: p.payload.signature });
        // A transaction seen before is a duplicate; otherwise the chain only finalizes it at the sender's next nonce.
        if (world.transfers.has(txHash) || world.lockFundings.has(txHash)) return { success: false, errorReason: "duplicate_transaction", transaction: "", network: MOCK_NETWORK, payer: v.payer };
        if (tx.accountNonce !== undefined && String(tx.accountNonce) !== world.nextNonce(tx.sender).toString())
          return { success: false, errorReason: "nonce_not_next", transaction: "", network: MOCK_NETWORK, payer: v.payer };
        if (tx.kind === "lock_create") {
          if (world.lockFundings.has(txHash)) return { success: false, errorReason: "duplicate_transaction", transaction: "", network: MOCK_NETWORK, payer: v.payer };
          const { lockId } = world.createLock(tx.sender, { ...tx.spec, amount: BigInt(tx.spec.amount) }, txHash);
          return { success: true, transaction: txHash, network: MOCK_NETWORK, payer: tx.sender, amount: tx.spec.amount, extensions: { [HOLD_SCHEME]: { lockId } } } as SettleResponse;
        }
        if (world.transfers.has(txHash)) return { success: false, errorReason: "duplicate_transaction", transaction: "", network: MOCK_NETWORK, payer: v.payer };
        world.transfers.set(txHash, { from: tx.sender, to: tx.to, asset: tx.asset, amount: tx.amount, sponsor: tx.sponsor, memo: tx.memo });
        world.recordTx(txHash, tx.sender);
        world.mustAccount(tx.sender).balances.set(tx.asset, world.balance(tx.sender, tx.asset) - BigInt(tx.amount));
        world.mint(tx.to, tx.asset, BigInt(tx.amount));
        return { success: true, transaction: txHash, network: MOCK_NETWORK, payer: tx.sender, amount: tx.amount };
      },
      explorerTx: (h) => `mock://tx/${h}`,
      payerNonce(p) {
        const n = (p.payload?.signedTransaction as Record<string, unknown> | undefined)?.accountNonce;
        return typeof n === "string" && /^\d+$/.test(n) ? BigInt(n) : undefined;
      },
    };
  }
}

export function ageOn(dob: string, now: Date): number {
  const d = new Date(dob);
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age--;
  return age;
}
