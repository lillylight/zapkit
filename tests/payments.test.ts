import { describe, expect, it } from "vitest";
import {
  AgentWallet,
  BudgetExceededError,
  MockLightningNetwork,
  amountSatsFromBolt11,
  createL402Challenge,
  decodeLnurl,
  encodeLnurl,
  parseNwcUrl,
  payL402Challenge,
  sha256Hex,
  verifyL402Credential,
} from "../src/index";
import { randomBytes } from "node:crypto";

function pair(balances = { alice: 5_000, bob: 5_000 }) {
  const network = new MockLightningNetwork();
  const aliceBackend = network.createWallet({ id: "alice", balanceSats: balances.alice });
  const bobBackend = network.createWallet({ id: "bob", balanceSats: balances.bob });
  const alice = new AgentWallet({ agentId: "alice", backend: aliceBackend });
  const bob = new AgentWallet({
    agentId: "bob",
    backend: bobBackend,
    budget: { maxPaymentSats: 100, dailyLimitSats: 150, totalLimitSats: 200 },
  });
  return { network, alice, bob, aliceBackend, bobBackend };
}

describe("mock lightning network", () => {
  it("creates an invoice, pays it, and reports settlement", async () => {
    const { alice, bob } = pair();
    const invoice = await alice.createInvoice({ amountSats: 21, memo: "brief" });
    expect(invoice.bolt11.startsWith("lnzksim21s1p")).toBe(true);
    expect(invoice.status).toBe("open");

    const paid = await bob.payInvoice(invoice.bolt11);
    expect(paid.status).toBe("succeeded");
    expect(paid.preimage).toHaveLength(64);
    expect(sha256Hex(Buffer.from(paid.preimage, "hex"))).toBe(invoice.paymentHash);

    const settled = await alice.lookupInvoice(invoice.paymentHash);
    expect(settled.status).toBe("paid");
    expect((await alice.getBalance()).balanceSats).toBe(5_021);
    expect((await bob.getBalance()).balanceSats).toBe(4_979);
  });

  it("rejects a second payment of the same invoice", async () => {
    const { alice, bob } = pair();
    const invoice = await alice.createInvoice({ amountSats: 10 });
    await bob.payInvoice(invoice.bolt11);
    await expect(bob.payInvoice(invoice.bolt11)).rejects.toThrow(/already paid/);
  });

  it("rejects payment when the payer cannot cover the invoice", async () => {
    const { alice, bob } = pair({ alice: 100, bob: 5 });
    const invoice = await alice.createInvoice({ amountSats: 10 });
    await expect(bob.payInvoice(invoice.bolt11)).rejects.toThrow(/Insufficient/);
  });

  it("expires unpaid invoices", async () => {
    const { alice, bob } = pair();
    const invoice = await alice.createInvoice({ amountSats: 10, expirySeconds: -1 });
    await expect(bob.payInvoice(invoice.bolt11)).rejects.toThrow(/expired/);
    const looked = await alice.lookupInvoice(invoice.paymentHash);
    expect(looked.status).toBe("expired");
  });
});

describe("agent budgets", () => {
  it("blocks a payment above the per-payment cap", async () => {
    const { alice, bob } = pair();
    const invoice = await alice.createInvoice({ amountSats: 101 });
    await expect(bob.payInvoice(invoice.bolt11)).rejects.toBeInstanceOf(BudgetExceededError);
    expect((await bob.getBalance()).balanceSats).toBe(5_000);
  });

  it("blocks a payment that would exceed the daily limit", async () => {
    const { alice, bob } = pair();
    const first = await alice.createInvoice({ amountSats: 80 });
    await bob.payInvoice(first.bolt11);
    const second = await alice.createInvoice({ amountSats: 80 });
    await expect(bob.payInvoice(second.bolt11)).rejects.toThrow(/daily limit/);
    expect(bob.getBudget().spentTodaySats).toBe(80);
  });

  it("lets the operator raise a budget and then pay", async () => {
    const { alice, bob } = pair();
    bob.setBudget({ maxPaymentSats: 200, dailyLimitSats: 500, totalLimitSats: 500 });
    const invoice = await alice.createInvoice({ amountSats: 120 });
    const paid = await bob.payInvoice(invoice.bolt11);
    expect(paid.amountSats).toBe(120);
  });
});

describe("L402 pay-per-request", () => {
  it("issues a challenge, accepts a paid credential, and rejects a bad preimage", async () => {
    const { alice, bob, aliceBackend } = pair();
    const rootKey = randomBytes(32);
    const challenge = await createL402Challenge({
      rootKey,
      backend: aliceBackend,
      amountSats: 13,
      resource: "/paid/lookup",
    });
    expect(challenge.wwwAuthenticate).toMatch(/^L402 macaroon="/);

    const paid = await payL402Challenge({ wallet: bob, wwwAuthenticate: challenge.wwwAuthenticate });
    const verified = verifyL402Credential({
      rootKey,
      authorization: paid.authorization,
      resource: "/paid/lookup",
    });
    expect(verified.paymentHash).toBe(challenge.paymentHash);

    await expect(async () =>
      verifyL402Credential({
        rootKey,
        authorization: `L402 ${challenge.macaroon}:${"00".repeat(32)}`,
        resource: "/paid/lookup",
      }),
    ).rejects.toThrow(/preimage/);
  });

  it("rejects a credential minted for another resource", async () => {
    const { bob, aliceBackend } = pair();
    const rootKey = randomBytes(32);
    const challenge = await createL402Challenge({
      rootKey,
      backend: aliceBackend,
      amountSats: 8,
      resource: "/paid/translate",
    });
    const paid = await payL402Challenge({ wallet: bob, wwwAuthenticate: challenge.wwwAuthenticate });
    expect(() =>
      verifyL402Credential({
        rootKey,
        authorization: paid.authorization,
        resource: "/paid/brief",
      }),
    ).toThrow(/not valid for this resource/);
  });
});

describe("invoice and LNURL helpers", () => {
  it("reads amounts from mock and BOLT11 invoices", () => {
    expect(amountSatsFromBolt11("lnzksim21s1p" + "ab".repeat(32) + "t1xabcd")).toBe(21);
    expect(amountSatsFromBolt11("lnbc2500u1pjexample")).toBe(250_000);
    expect(amountSatsFromBolt11("lnbc1u1pjexample")).toBe(100);
    expect(amountSatsFromBolt11("lntb20m1pjexample")).toBe(2_000_000);
  });

  it("round-trips an LNURL", () => {
    const url = "https://example.com/lnurl/pay";
    const encoded = encodeLnurl(url);
    expect(encoded.startsWith("LNURL1")).toBe(true);
    expect(decodeLnurl(encoded)).toBe(url);
  });

  it("parses an NWC connection string", () => {
    const pubkey = "a".repeat(64);
    const secret = "b".repeat(64);
    const parsed = parseNwcUrl(
      `nostr+walletconnect://${pubkey}?relay=${encodeURIComponent("wss://relay.example.com")}&secret=${secret}`,
    );
    expect(parsed.walletPubkey).toBe(pubkey);
    expect(parsed.secretHex).toBe(secret);
    expect(parsed.relays[0]).toBe("wss://relay.example.com");
  });
});
