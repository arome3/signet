/**
 * The owner page's wallet helper. The page's server plans and dry-runs Stop or Resume; this builds the
 * typed contract update the Concordium wallet expects and asks the owner's wallet to sign and send it.
 * The schema goes with it, so the wallet shows the parameter it is signing. Holds no keys.
 */
import { AccountTransactionType, CcdAmount, ContractAddress, Energy, ReceiveName } from "@concordium/web-sdk";
import { SignClient } from "@walletconnect/sign-client";
import QRCode from "qrcode";
import { IDENTITY_ONLY, namesAnAccount, presentationFrom } from "./id-app.js";

interface WalletTxPlan {
  kind: "stop" | "resume";
  sender: string;
  contract: { index: string; subindex: string };
  receiveName: string;
  parameters: unknown;
  schema: string;
  energy: string;
}

type Provider = {
  requestAccounts(): Promise<string[]>;
  sendTransaction(sender: string, type: AccountTransactionType, payload: unknown, parameters?: unknown, schema?: string): Promise<string>;
};

function provider(timeout = 4000): Promise<Provider> {
  const w = window as unknown as { concordium?: Provider };
  return new Promise((resolve, reject) => {
    if (w.concordium) return resolve(w.concordium);
    const t = setTimeout(() => (w.concordium ? resolve(w.concordium) : reject(new Error("Concordium wallet not found in this browser"))), timeout);
    window.addEventListener("concordium#initialized", () => (clearTimeout(t), resolve(w.concordium!)), { once: true });
  });
}

export async function sendPlanned(plan: WalletTxPlan): Promise<string> {
  const w = await provider();
  const accounts = await w.requestAccounts();
  if (!accounts.includes(plan.sender)) throw new Error(`Select the owner account ${plan.sender.slice(0, 6)}…${plan.sender.slice(-4)} in your wallet and connect it to this page`);
  const payload = {
    amount: CcdAmount.zero(),
    address: ContractAddress.create(BigInt(plan.contract.index), BigInt(plan.contract.subindex)),
    receiveName: ReceiveName.fromString(plan.receiveName),
    maxContractExecutionEnergy: Energy.create(BigInt(plan.energy)),
  };
  return w.sendTransaction(plan.sender, AccountTransactionType.Update, payload, plan.parameters, plan.schema);
}

/**
 * ID App approvals over WalletConnect (the protocol Concordium's own verification SDK uses): a fresh
 * session per approval, namespace "ccd", method request_verifiable_presentation_v1, and the same anchored
 * request the Browser Wallet gets. The QR / link is concordiumidapp://wc?uri=<WalletConnect URI>. The
 * presentation goes back to the server, which checks it against the chain and the mandate owner exactly
 * as it checks a Browser Wallet proof. The project id is public (pinned at build time).
 */
const WC_PROJECT_ID = String((import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_WALLETCONNECT_PROJECT_ID ?? "");
const CHAINS: Record<string, string> = { testnet: "ccd:4221332d34e1694168c2a0c0b3fd0f27", mainnet: "ccd:9dd9ca4d19e9393877d2c44b70f89acb" };
const VP_V1 = "request_verifiable_presentation_v1";

let wcClient: Promise<InstanceType<typeof SignClient>> | undefined;
function walletConnect() {
  if (!WC_PROJECT_ID) throw new Error("ID App approvals are not set up on this page (no WalletConnect project id)");
  wcClient ??= SignClient.init({
    projectId: WC_PROJECT_ID,
    metadata: { name: "Signet", description: "Approve what your agent wants to pay", url: location.origin, icons: [] },
  }).catch((e) => {
    wcClient = undefined;
    throw e;
  });
  return wcClient;
}


export async function presentWithIdApp(
  request: unknown,
  opts: {
    network: string;
    title: string;
    show: (link: string, qrDataUrl: string) => void;
    connected?: () => void;
    /** The verified-person step of a strong approval: an identity credential is exactly what is asked. */
    identity?: boolean;
  },
): Promise<unknown> {
  const chain = CHAINS[opts.network];
  if (!chain) throw new Error(`The ID App is not available on network ${opts.network}`);
  const client = await walletConnect();
  const { uri, approval } = await client.connect({ requiredNamespaces: { ccd: { methods: [VP_V1], chains: [chain], events: [] } } });
  if (!uri) throw new Error("Could not start a WalletConnect session");
  const link = `concordiumidapp://wc?uri=${encodeURIComponent(uri)}`;
  opts.show(link, await QRCode.toDataURL(link, { margin: 1, width: 232, errorCorrectionLevel: "M" }));
  const session = await approval();
  opts.connected?.();
  try {
    const params = {
      ...((typeof request === "string" ? JSON.parse(request) : request) as Record<string, unknown>),
      metadata: { appName: "Signet", description: opts.title, url: location.origin, icons: [] },
    };
    const vp = presentationFrom(await client.request({ topic: session.topic, chainId: chain, request: { method: VP_V1, params } }));
    // The ID app answers with an identity-based credential, which names no account. Approvals must come from
    // the mandate owner's account, so stop here (the card stays open for the Browser Wallet) rather than
    // telling the owner "approved" and the merchant refusing afterwards.
    if (!opts.identity && !namesAnAccount(vp)) throw new Error(IDENTITY_ONLY);
    return vp;
  } finally {
    client.disconnect({ topic: session.topic, reason: { code: 6000, message: "Approval answered" } }).catch(() => undefined);
  }
}

(window as unknown as { signetWallet: unknown }).signetWallet = { sendPlanned, presentWithIdApp, idApp: Boolean(WC_PROJECT_ID) };
