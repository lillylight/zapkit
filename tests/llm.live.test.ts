/**
 * Asks a running app to let a real language model buy a real test-network service.
 * Set ZAPKIT_URL, LIVE_NWC_BUYER, LIVE_NWC_SELLER, LIVE_LLM_KEY and LIVE_LLM_PROVIDER.
 * Refuses to run on mainnet.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { AgentRunView, PaymentView, StateView } from "../lib/types";
import { NwcBackend } from "../src/index";

const { ZAPKIT_URL, LIVE_NWC_BUYER, LIVE_NWC_SELLER, LIVE_LLM_KEY, LIVE_LLM_PROVIDER, LIVE_LLM_MODEL } = process.env;

async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${ZAPKIT_URL}/api/${path}`, {
    method,
    headers: { ...(method === "GET" ? {} : { "Content-Type": "application/json" }), ...headers },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  return { status: response.status, data: (await response.json()) as T };
}

describe.skipIf(!ZAPKIT_URL || !LIVE_NWC_BUYER || !LIVE_NWC_SELLER || !LIVE_LLM_KEY || !LIVE_LLM_PROVIDER)(
  "a language model agent",
  { timeout: 180_000 },
  () => {
    let buyer = "";
    let service = "";

    beforeAll(async () => {
      const { network } = await new NwcBackend(LIVE_NWC_BUYER!).getInfo();
      if (!network || network === "mainnet") throw new Error("Refusing to run on mainnet");
      const limits = { maxPaymentSats: 50, dailyLimitSats: 200, totalLimitSats: 200 };
      const add = async (name: string, walletConnection: string, instructions: string) => {
        const { status, data } = await call<{ id: string }>("POST", "agents", {
          name,
          walletConnection,
          instructions,
          ...limits,
        });
        expect(status, JSON.stringify(data)).toBe(200);
        return data.id;
      };
      const seller = await add("Model seller", LIVE_NWC_SELLER!, "Sell the greeting.");
      buyer = await add("Model buyer", LIVE_NWC_BUYER!, "Buy the cheapest service from another agent if it costs 10 sats or less.");
      const created = await call<{ id: string }>("POST", "services", {
        agentId: seller,
        name: "Greeting",
        kind: "content",
        content: "Muli bwanji",
        priceSats: 5,
      });
      service = created.data.id;
    }, 120_000);

    it("lets the model buy the service with a real payment", async () => {
      const run = await call<AgentRunView>(
        "POST",
        `agents/${buyer}/run`,
        {
          task: `Buy the service named Greeting if it costs 10 sats or less. The service id is ${service}.`,
          provider: LIVE_LLM_PROVIDER,
          model: LIVE_LLM_MODEL,
        },
        { "X-Zapkit-Llm-Key": LIVE_LLM_KEY! },
      );
      expect(run.status, JSON.stringify(run.data)).toBe(200);
      expect(JSON.stringify(run.data)).not.toContain(LIVE_LLM_KEY);
      const state = (await call<StateView>("GET", "state")).data;
      const paid = state.payments.find((payment) => payment.agentId === buyer && payment.direction === "out" && payment.status === "paid") as
        | PaymentView
        | undefined;
      expect(paid?.amountSats).toBe(5);
      expect(paid?.result).toContain("Muli bwanji");
    });
  },
);
