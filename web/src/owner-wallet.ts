/**
 * The owner page's wallet helper. The page's server plans and dry-runs Stop or Resume; this builds the
 * typed contract update the Concordium wallet expects and asks the owner's wallet to sign and send it.
 * The schema goes with it, so the wallet shows the parameter it is signing. Holds no keys.
 */
import { AccountTransactionType, CcdAmount, ContractAddress, Energy, ReceiveName } from "@concordium/web-sdk";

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

(window as unknown as { signetWallet: unknown }).signetWallet = { sendPlanned };
