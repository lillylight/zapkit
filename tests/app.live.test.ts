/**
 * Drives a running ZapKit app over HTTP with two real test wallets. Set
 * ZAPKIT_URL, LIVE_NWC_BUYER and LIVE_NWC_SELLER. Refuses to run on mainnet.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentView, PaymentView, ServiceView, StateView } from "../lib/types";
import { NwcBackend, readL402Challenge, formatAuthorization } from "../src/index";
import { encodeInvoice } from "./support/invoice";

const { ZAPKIT_URL, LIVE_NWC_BUYER, LIVE_NWC_SELLER } = process.env;

async function call<T = { error: string }>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${ZAPKIT_URL}/api/${path}`, {
    method,
    headers: { ...(method === "GET" ? {} : { "Content-Type": "application/json" }), ...headers },
    body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  return { status: response.status, data: (await response.json()) as T };
}

describe.skipIf(!ZAPKIT_URL || !LIVE_NWC_BUYER || !LIVE_NWC_SELLER)("the app", { timeout: 120_000 }, () => {
  let buyer: string;
  let seller: string;
  let service: string;
  const state = async () => (await call<StateView>("GET", "state")).data;
  const agent = async (id: string) => (await state()).agents.find((a) => a.id === id) as AgentView;
  const limits = (max: number, daily: number, total: number | null = null) => ({
    maxPaymentSats: max,
    dailyLimitSats: daily,
    totalLimitSats: total,
  });

  beforeAll(async () => {
    const { network } = await new NwcBackend(LIVE_NWC_BUYER!).getInfo();
    if (!network || network === "mainnet") throw new Error("Refusing to run on mainnet");
    const add = async (name: string, walletConnection: string) => {
      const { status, data } = await call<{ id: string }>("POST", "agents", { name, walletConnection, ...limits(50, 200) });
      expect(status, JSON.stringify(data)).toBe(200);
      return data.id;
    };
    [buyer, seller] = await Promise.all([add("Test buyer", LIVE_NWC_BUYER!), add("Test seller", LIVE_NWC_SELLER!)]);
    const created = await call<{ id: string }>("POST", "services", {
      agentId: seller,
      name: "Greeting",
      kind: "content",
      content: "Muli bwanji",
      priceSats: 5,
    });
    service = created.data.id;
  }, 120_000);

  it("never returns a wallet connection", async () => {
    const body = JSON.stringify(await state());
    expect(body).not.toMatch(/walletconnect|wallet_connection|walletConnection|secret/i);
  });

  it("buys a service and delivers it", async () => {
    const { status, data } = await call<PaymentView>("POST", `agents/${buyer}/purchases`, { serviceId: service, maxSats: 5 });
    expect(status, JSON.stringify(data)).toBe(200);
    expect(data).toMatchObject({ status: "paid", amountSats: 5, result: JSON.stringify({ content: "Muli bwanji" }) });
    const { services, payments } = await state();
    expect(services.find((s) => s.id === service) as ServiceView).toMatchObject({ sales: 1, earnedSats: 5 });
    expect(payments.filter((p) => p.paymentHash === data.paymentHash).map((p) => p.direction).sort()).toEqual(["in", "out"]);
    expect((await agent(buyer)).spentTodaySats).toBe(5 + data.feeSats);
  });

  it("sells to any L402 client, once per payment", async () => {
    const url = `${ZAPKIT_URL}/api/l402/${service}`;
    const { macaroon, invoice } = readL402Challenge(await fetch(url), 5);
    const payment = await new NwcBackend(LIVE_NWC_BUYER!).payInvoice(invoice.bolt11);
    const headers = { Authorization: formatAuthorization(macaroon, payment.preimage) };
    const answers = await Promise.all([1, 2, 3].map(() => fetch(url, { headers })));
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 401, 401]);
  });

  it("settles paid invoices in the background and leaves unpaid quotes out", async () => {
    const invoice = await call<PaymentView>("POST", `agents/${seller}/invoices`, { amountSats: 3 });
    const paid = await call<PaymentView>("POST", `agents/${buyer}/payments`, { destination: invoice.data.bolt11 });
    expect(paid.data.status, JSON.stringify(paid.data)).toBe("paid");
    expect((await fetch(`${ZAPKIT_URL}/api/l402/${service}`)).status).toBe(402);
    await vi.waitFor(
      async () => {
        await call("POST", "payments/refresh");
        const { payments } = await state();
        expect(payments.find(({ id }) => id === invoice.data.id)?.status).toBe("paid");
        expect(payments.filter(({ serviceId, status }) => serviceId === service && status === "open")).toEqual([]);
      },
      { timeout: 30_000, interval: 1_000 },
    );
  });

  it("holds the daily limit when payments arrive together", async () => {
    const { spentTodaySats } = await agent(buyer);
    await call("PATCH", `agents/${buyer}`, limits(20, spentTodaySats + 45));
    const invoices = await Promise.all(
      [1, 2, 3, 4].map(() => call<PaymentView>("POST", `agents/${seller}/invoices`, { amountSats: 20 })),
    );
    const results = await Promise.all(
      invoices.map(({ data }) => call<PaymentView>("POST", `agents/${buyer}/payments`, { destination: data.bolt11 })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 403, 403]);
    const after = await agent(buyer);
    const fees = results.reduce((sum, r) => sum + (r.data.feeSats ?? 0), 0);
    expect(after.spentTodaySats).toBe(spentTodaySats + 40 + fees);
  });

  it("pays one invoice only once", async () => {
    await call("PATCH", `agents/${buyer}`, limits(20, 1_000));
    const { data } = await call<PaymentView>("POST", `agents/${seller}/invoices`, { amountSats: 7 });
    const twice = await Promise.all(
      [1, 2].map(() => call<PaymentView>("POST", `agents/${buyer}/payments`, { destination: data.bolt11 })),
    );
    expect(twice.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await call<PaymentView>("POST", `payments/${data.id}/refresh`)).data.status).toBe("paid");
  });

  it("gives the budget back when a payment fails", async () => {
    const before = await agent(buyer);
    await call("PATCH", `agents/${buyer}`, limits(500_000, 900_000));
    // An invoice no wallet issued, so the payment fails even when the buyer is well funded.
    const invoice = encodeInvoice({ hrp: "lnbcrt990u", paymentHash: "11".repeat(32), fresh: true });
    const failed = await call("POST", `agents/${buyer}/payments`, { destination: invoice });
    expect(failed.status, JSON.stringify(failed.data)).toBe(402);
    expect((await agent(buyer)).spentTodaySats).toBe(before.spentTodaySats);
  });

  it("refuses bad requests", async () => {
    const attempts: Array<[number, Promise<{ status: number }>]> = [
      [400, call("POST", `agents/${buyer}/payments`, { destination: "lnbc1notaninvoice" })],
      [400, call("POST", `agents/${buyer}/purchases`, { url: "https://127.0.0.1/", maxSats: 5 })],
      [400, call("POST", `agents/${buyer}/purchases`, { url: "http://example.com/", maxSats: 5 })],
      [400, call("POST", "agents", { name: "x", walletConnection: "hello", ...limits(1, 1) })],
      [403, call("POST", `agents/${buyer}/payments`, { destination: "x" }, { "Sec-Fetch-Site": "cross-site" })],
      [404, call("GET", "agents/nope/balance")],
    ];
    for (const [expected, attempt] of attempts) expect((await attempt).status).toBe(expected);
    const key = "ab".repeat(32);
    const local = `nostr+walletconnect://${key}?relay=ws://127.0.0.1:5432&secret=${key}`;
    expect((await call("POST", "agents", { name: "x", walletConnection: local, ...limits(1, 1) })).status).toBe(502);
  });

  it("removes agents and stops their services", async () => {
    for (const id of [buyer, seller]) expect((await call("DELETE", `agents/${id}`)).status).toBe(200);
    expect((await fetch(`${ZAPKIT_URL}/api/l402/${service}`)).status).toBe(404);
  });
});
