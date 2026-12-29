/**
 * Real Lightning payments between two real wallets. Skipped unless both are set:
 *   LIVE_NWC_BUYER, LIVE_NWC_SELLER   connection strings on a test network
 * Refuses to run on mainnet.
 */
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AgentWallet,
  NwcBackend,
  createL402Challenge,
  decodeInvoice,
  formatAuthorization,
  l402Fetch,
  preimageMatches,
  readL402Challenge,
  requestLnurlInvoice,
  verifyL402Credential,
} from "../src/index";

const { LIVE_NWC_BUYER, LIVE_NWC_SELLER } = process.env;

describe.skipIf(!LIVE_NWC_BUYER || !LIVE_NWC_SELLER)("real payments", { timeout: 90_000 }, () => {
  let buyer: NwcBackend;
  let seller: NwcBackend;
  let server: Server;
  let url: string;
  const rootKey = randomBytes(32);
  const used = new Set<string>();

  beforeAll(async () => {
    buyer = new NwcBackend(LIVE_NWC_BUYER!);
    seller = new NwcBackend(LIVE_NWC_SELLER!);
    for (const wallet of [buyer, seller]) {
      const { network } = await wallet.getInfo();
      if (!network || network === "mainnet") throw new Error(`Refusing to run on ${network ?? "an unknown network"}`);
    }
    server = createServer(async (request, response) => {
      try {
        const { paymentHash } = verifyL402Credential({
          rootKey,
          authorization: request.headers.authorization ?? "",
          resource: "/answer",
        });
        if (used.has(paymentHash)) throw new Error("used");
        used.add(paymentHash);
        response.end("42");
      } catch {
        const challenge = await createL402Challenge({ rootKey, backend: seller, amountSats: 21, resource: "/answer" });
        response.writeHead(402, { "WWW-Authenticate": challenge.wwwAuthenticate }).end();
      }
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/answer`;
  }, 60_000);
  afterAll(() => server?.close());

  it("moves sats from the buyer to the seller", async () => {
    const before = await seller.getBalance();
    const invoice = await seller.createInvoice({ amountSats: 50, memo: "zapkit live test" });
    expect((await seller.lookupInvoice(invoice.paymentHash)).status).toBe("open");
    expect(decodeInvoice(invoice.bolt11).memo).toBe("zapkit live test");

    const result = await buyer.payInvoice(invoice.bolt11);
    expect(preimageMatches(result.preimage, invoice.paymentHash)).toBe(true);
    expect((await seller.lookupInvoice(invoice.paymentHash)).status).toBe("paid");
    expect(await buyer.lookupPayment(invoice.paymentHash)).toMatchObject({ state: "succeeded", preimage: result.preimage });
    expect((await seller.getBalance()).balanceSats - before.balanceSats).toBe(50);
    console.log(`paid ${result.amountSats} sats, fee ${result.feeSats}, hash ${result.paymentHash}`);
  });

  it("stops a payment over budget before it reaches the wallet", async () => {
    const wallet = new AgentWallet({ agentId: "t", backend: buyer, budget: { maxPaymentSats: 10 } });
    const invoice = await seller.createInvoice({ amountSats: 11 });
    await expect(wallet.payInvoice(invoice.bolt11)).rejects.toThrow(/limit per payment/);
    expect(await buyer.lookupPayment(invoice.paymentHash)).toEqual({ state: "not_found" });
  });

  it("pays a lightning address", async () => {
    const lnurl = createServer(async (request, response) => {
      const { pathname, searchParams } = new URL(request.url!, "https://pay.example.com");
      if (pathname === "/.well-known/lnurlp/chanda") {
        response.end(
          JSON.stringify({
            tag: "payRequest",
            callback: "https://pay.example.com/invoice",
            minSendable: 1_000,
            maxSendable: 100_000,
            metadata: JSON.stringify([["text/plain", "Pay Chanda"]]),
          }),
        );
        return;
      }
      const { bolt11 } = await seller.createInvoice({ amountSats: Number(searchParams.get("amount")) / 1000 });
      response.end(JSON.stringify({ pr: bolt11, routes: [] }));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => lnurl.once("listening", resolve));
    const local = `http://127.0.0.1:${(lnurl.address() as AddressInfo).port}`;
    const viaLocal: typeof fetch = (url, init) => fetch(String(url).replace("https://pay.example.com", local), init);
    try {
      await expect(requestLnurlInvoice("chanda@pay.example.com", 101, viaLocal)).rejects.toThrow(/between 1 and 100/);
      const { bolt11, description } = await requestLnurlInvoice("chanda@pay.example.com", 9, viaLocal);
      expect(description).toBe("Pay Chanda");
      expect((await buyer.payInvoice(bolt11)).amountSats).toBe(9);
    } finally {
      lnurl.close();
    }
  });

  it("buys from an L402 server, once per payment", async () => {
    const wallet = new AgentWallet({ agentId: "t", backend: buyer, budget: { dailyLimitSats: 100 } });
    await expect(l402Fetch({ wallet, url, maxSats: 20 })).rejects.toThrow(/asks for 21 sats/);

    const challenge = readL402Challenge(await fetch(url), 100);
    const guess = formatAuthorization(challenge.macaroon, "00".repeat(32));
    expect((await fetch(url, { headers: { Authorization: guess } })).status).toBe(402);

    const payment = await wallet.payInvoice(challenge.invoice.bolt11);
    const headers = { Authorization: formatAuthorization(challenge.macaroon, payment.preimage) };
    expect(await (await fetch(url, { headers })).text()).toBe("42");
    expect((await fetch(url, { headers })).status).toBe(402);

    const bought = await l402Fetch({ wallet, url, maxSats: 21 });
    expect(await bought.response.text()).toBe("42");
    expect(wallet.getBudget().spentTodaySats).toBeGreaterThanOrEqual(42);
  });
});
