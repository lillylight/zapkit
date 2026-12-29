export type AgentView = {
  id: string;
  name: string;
  instructions: string;
  network: string;
  walletAlias: string | null;
  maxPaymentSats: number;
  dailyLimitSats: number;
  totalLimitSats: number | null;
  spentTodaySats: number;
  spentTotalSats: number;
  createdAt: number;
};

export type ServiceView = {
  id: string;
  agentId: string;
  name: string;
  description: string;
  kind: ServiceKind;
  content: string | null;
  priceSats: number;
  sales: number;
  earnedSats: number;
};

export type PaymentStatus = "open" | "pending" | "paid" | "expired" | "failed" | "unknown" | "refused";

export type PaymentView = {
  id: string;
  agentId: string;
  serviceId: string | null;
  direction: "in" | "out";
  status: PaymentStatus;
  paymentHash: string;
  bolt11: string;
  amountSats: number;
  feeSats: number;
  memo: string;
  error: string | null;
  preimage: string | null;
  createdAt: number;
  expiresAt: number;
  isPurchase: boolean;
  result: string | null;
};

export type AgentRunStep =
  | { kind: "message"; text: string }
  | { kind: "tool"; name: string; arguments: Record<string, unknown>; result: string };

export type AgentRunView = {
  id: string;
  agentId: string;
  task: string;
  status: "running" | "done" | "failed";
  provider: string;
  model: string;
  summary: string | null;
  steps: AgentRunStep[];
  error: string | null;
  createdAt: number;
};

export type StateView = {
  viewer: { name: string; canManage: boolean };
  agents: AgentView[];
  services: ServiceView[];
  payments: PaymentView[];
  runs: AgentRunView[];
};

export const SERVICE_KINDS = {
  content: { label: "Your own text", input: null, hint: "Buyers get the text you write here." },
  fees: { label: "Bitcoin fee rates", input: null, hint: "Live recommended fees from mempool.space." },
  block: { label: "Latest Bitcoin block", input: null, hint: "Live chain height and hash from mempool.space." },
  price: { label: "Bitcoin price", input: null, hint: "Live price in major currencies from mempool.space." },
  transaction: { label: "Transaction status", input: "Transaction ID", hint: "Looks up a mainnet transaction on mempool.space." },
  decode: { label: "Invoice decoder", input: "Lightning invoice", hint: "Reads the details of a Lightning invoice." },
} as const satisfies Record<string, { label: string; input: string | null; hint: string }>;

export type ServiceKind = keyof typeof SERVICE_KINDS;
