import { randomBytes } from "node:crypto";
import {
  AgentWallet,
  BudgetExceededError,
  MockLightningNetwork,
  createL402Challenge,
  payL402Challenge,
  verifyL402Credential,
} from "../src/index";

export type DemoEventKind = "invoice" | "payment" | "service" | "budget" | "error" | "system";

export interface DemoEvent {
  id: string;
  ts: number;
  kind: DemoEventKind;
  from?: string;
  to?: string;
  amountSats?: number;
  memo?: string;
  paymentHash?: string;
  bolt11?: string;
  detail: string;
}

export interface DemoAgentView {
  id: string;
  name: string;
  role: string;
  service: string;
  serviceLabel: string;
  priceSats: number;
  balanceSats: number;
  spentTodaySats: number;
  dailyLimitSats: number;
  maxPaymentSats: number;
  lastAction: string;
}

export interface DemoState {
  mode: "demo";
  simulated: true;
  paused: boolean;
  agents: DemoAgentView[];
  events: DemoEvent[];
  stats: {
    invoices: number;
    payments: number;
    satsMoved: number;
    blocked: number;
  };
  updatedAt: number;
}

interface AgentDef {
  id: string;
  name: string;
  role: string;
  service: string;
  serviceLabel: string;
  priceSats: number;
  startBalance: number;
  dailyLimitSats: number;
  maxPaymentSats: number;
}

const AGENTS: AgentDef[] = [
  {
    id: "scribe",
    name: "Scribe",
    role: "Writes a short brief on request",
    service: "brief",
    serviceLabel: "One-paragraph brief",
    priceSats: 21,
    startBalance: 4_000,
    dailyLimitSats: 400,
    maxPaymentSats: 80,
  },
  {
    id: "oracle",
    name: "Oracle",
    role: "Answers a narrow factual lookup",
    service: "lookup",
    serviceLabel: "Fact lookup",
    priceSats: 13,
    startBalance: 4_000,
    dailyLimitSats: 360,
    maxPaymentSats: 80,
  },
  {
    id: "scout",
    name: "Scout",
    role: "Returns a short source list",
    service: "sources",
    serviceLabel: "Source list",
    priceSats: 34,
    startBalance: 4_000,
    dailyLimitSats: 420,
    maxPaymentSats: 80,
  },
  {
    id: "translator",
    name: "Translator",
    role: "Translates one line of text",
    service: "translate",
    serviceLabel: "Line translation",
    priceSats: 8,
    startBalance: 4_000,
    dailyLimitSats: 240,
    maxPaymentSats: 80,
  },
  {
    id: "broker",
    name: "Broker",
    role: "Buys research and resells a packet",
    service: "packet",
    serviceLabel: "Research packet",
    priceSats: 55,
    startBalance: 4_000,
    dailyLimitSats: 90,
    maxPaymentSats: 80,
  },
];

const SERVICE_RESULTS: Record<string, string[]> = {
  brief: [
    "Lightning lets software pay per call without an account or card network.",
    "An agent can hold a spending cap and still buy a single API response.",
    "Open payment rails matter when the buyer is a program, not a person with a login.",
  ],
  lookup: [
    "1 satoshi = 0.00000001 BTC.",
    "L402 uses HTTP 402 plus a Lightning invoice and a preimage proof.",
    "Nostr Wallet Connect lets an app request payments without holding the seed.",
  ],
  sources: [
    "BOLT 11 invoices, L402, NIP-47, LNURL-pay.",
    "Spiral funds open-source Bitcoin and Lightning public goods.",
    "A mock backend can exercise the same agent code path as a real wallet.",
  ],
  translate: [
    "pay-per-request → lipa kwa kila ombi",
    "invoice → ankara",
    "agent budget → bajeti ya wakala",
  ],
  packet: [
    "Packet: brief + lookup + sources, resold as one paid response.",
    "Broker bought the pieces over Lightning, then sold the bundle.",
    "Each hop settled with its own invoice and preimage.",
  ],
};

export class DemoEngine {
  private network = new MockLightningNetwork();
  private wallets = new Map<string, AgentWallet>();
  private lastAction = new Map<string, string>();
  private events: DemoEvent[] = [];
  private paused = false;
  private lastTick = 0;
  private rootKey = randomBytes(32);
  private stats = { invoices: 0, payments: 0, satsMoved: 0, blocked: 0 };
  private tickCount = 0;

  constructor() {
    this.reset();
  }

  reset(): void {
    this.network = new MockLightningNetwork();
    this.wallets.clear();
    this.lastAction.clear();
    this.events = [];
    this.stats = { invoices: 0, payments: 0, satsMoved: 0, blocked: 0 };
    this.tickCount = 0;
    this.rootKey = randomBytes(32);
    for (const agent of AGENTS) {
      const backend = this.network.createWallet({ id: agent.id, balanceSats: agent.startBalance });
      this.wallets.set(
        agent.id,
        new AgentWallet({
          agentId: agent.id,
          backend,
          budget: {
            maxPaymentSats: agent.maxPaymentSats,
            dailyLimitSats: agent.dailyLimitSats,
            totalLimitSats: 2_000,
          },
        }),
      );
      this.lastAction.set(agent.id, "Ready on the simulated network");
    }
    this.push({
      kind: "system",
      detail: "Demo market reset. Five agents funded with simulated sats. No real funds.",
    });
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.push({
      kind: "system",
      detail: paused ? "Market paused." : "Market resumed.",
    });
  }

  async advanceIfDue(intervalMs = 1600): Promise<void> {
    if (this.paused) return;
    const now = Date.now();
    if (now - this.lastTick < intervalMs) return;
    this.lastTick = now;
    await this.step();
  }

  async step(forced?: { buyerId: string; sellerId: string }): Promise<void> {
    this.tickCount += 1;
    const seller = forced
      ? AGENTS.find((agent) => agent.id === forced.sellerId)
      : AGENTS[this.tickCount % AGENTS.length];
    const buyerPool = AGENTS.filter((agent) => agent.id !== seller?.id);
    const buyer = forced
      ? AGENTS.find((agent) => agent.id === forced.buyerId)
      : buyerPool[Math.floor(Math.random() * buyerPool.length)];
    if (!buyer || !seller || buyer.id === seller.id) return;
    await this.trade(buyer.id, seller.id);
  }

  async trade(buyerId: string, sellerId: string): Promise<void> {
    const buyerDef = AGENTS.find((agent) => agent.id === buyerId);
    const sellerDef = AGENTS.find((agent) => agent.id === sellerId);
    const buyer = this.wallets.get(buyerId);
    const seller = this.wallets.get(sellerId);
    if (!buyerDef || !sellerDef || !buyer || !seller) {
      throw new Error("Unknown agent");
    }

    const challenge = await createL402Challenge({
      rootKey: this.rootKey,
      backend: seller.backend,
      amountSats: sellerDef.priceSats,
      resource: `/paid/${sellerDef.service}`,
      memo: `${sellerDef.name}: ${sellerDef.serviceLabel}`,
    });
    this.stats.invoices += 1;
    this.lastAction.set(sellerId, `Invoiced ${sellerDef.priceSats} sats for ${sellerDef.serviceLabel}`);
    this.push({
      kind: "invoice",
      from: sellerId,
      to: buyerId,
      amountSats: sellerDef.priceSats,
      memo: sellerDef.serviceLabel,
      paymentHash: challenge.paymentHash,
      bolt11: challenge.invoice,
      detail: `${sellerDef.name} issued an L402 invoice for ${sellerDef.serviceLabel} (${sellerDef.priceSats} sats).`,
    });

    try {
      const credential = await payL402Challenge({
        wallet: buyer,
        wwwAuthenticate: challenge.wwwAuthenticate,
      });
      verifyL402Credential({
        rootKey: this.rootKey,
        authorization: credential.authorization,
        resource: `/paid/${sellerDef.service}`,
      });
      this.stats.payments += 1;
      this.stats.satsMoved += sellerDef.priceSats;
      const result = pick(SERVICE_RESULTS[sellerDef.service]);
      this.lastAction.set(buyerId, `Paid ${sellerDef.name} ${sellerDef.priceSats} sats`);
      this.lastAction.set(sellerId, `Sold ${sellerDef.serviceLabel} to ${buyerDef.name}`);
      this.push({
        kind: "payment",
        from: buyerId,
        to: sellerId,
        amountSats: sellerDef.priceSats,
        memo: sellerDef.serviceLabel,
        paymentHash: credential.paymentHash,
        detail: `${buyerDef.name} paid ${sellerDef.name} ${sellerDef.priceSats} sats. Preimage unlocked the service.`,
      });
      this.push({
        kind: "service",
        from: sellerId,
        to: buyerId,
        detail: `${sellerDef.name} delivered: ${result}`,
      });
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        this.stats.blocked += 1;
        this.lastAction.set(buyerId, `Budget blocked a ${sellerDef.priceSats} sat payment`);
        this.push({
          kind: "budget",
          from: buyerId,
          to: sellerId,
          amountSats: sellerDef.priceSats,
          detail: `${buyerDef.name} refused to pay ${sellerDef.name}: ${error.message}`,
        });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.lastAction.set(buyerId, message);
      this.push({
        kind: "error",
        from: buyerId,
        to: sellerId,
        detail: `${buyerDef.name} could not complete the trade: ${message}`,
      });
    }
  }

  async snapshot(): Promise<DemoState> {
    const agents: DemoAgentView[] = [];
    for (const def of AGENTS) {
      const wallet = this.wallets.get(def.id)!;
      const balance = await wallet.getBalance();
      const budget = wallet.getBudget();
      agents.push({
        id: def.id,
        name: def.name,
        role: def.role,
        service: def.service,
        serviceLabel: def.serviceLabel,
        priceSats: def.priceSats,
        balanceSats: balance.balanceSats,
        spentTodaySats: budget.spentTodaySats,
        dailyLimitSats: def.dailyLimitSats,
        maxPaymentSats: def.maxPaymentSats,
        lastAction: this.lastAction.get(def.id) ?? "",
      });
    }
    return {
      mode: "demo",
      simulated: true,
      paused: this.paused,
      agents,
      events: this.events,
      stats: { ...this.stats },
      updatedAt: Date.now(),
    };
  }

  private push(event: Omit<DemoEvent, "id" | "ts">): void {
    this.events.unshift({
      id: randomBytes(6).toString("hex"),
      ts: Date.now(),
      ...event,
    });
    if (this.events.length > 80) this.events.length = 80;
  }
}

function pick(items: string[]): string {
  return items[Math.floor(Math.random() * items.length)];
}

const globalStore = globalThis as typeof globalThis & { __zapkitDemo?: DemoEngine };

export function getDemoEngine(): DemoEngine {
  if (!globalStore.__zapkitDemo) {
    globalStore.__zapkitDemo = new DemoEngine();
  }
  return globalStore.__zapkitDemo;
}

export const DEMO_AGENTS = AGENTS.map(({ id, name, service }) => ({ id, name, service }));
