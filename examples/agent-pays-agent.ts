import { AgentWallet, MockLightningNetwork, createL402Challenge, payL402Challenge, verifyL402Credential } from "../src/index";
import { randomBytes } from "node:crypto";

const network = new MockLightningNetwork();
const scribe = new AgentWallet({
  agentId: "scribe",
  backend: network.createWallet({ id: "scribe", balanceSats: 1_000 }),
});
const scout = new AgentWallet({
  agentId: "scout",
  backend: network.createWallet({ id: "scout", balanceSats: 1_000 }),
  budget: { maxPaymentSats: 50, dailyLimitSats: 200 },
});

const invoice = await scribe.createInvoice({ amountSats: 21, memo: "one-paragraph brief" });
const paid = await scout.payInvoice(invoice.bolt11);
console.log("direct payment", {
  paymentHash: paid.paymentHash,
  scribe: await scribe.getBalance(),
  scout: await scout.getBalance(),
});

const rootKey = randomBytes(32);
const challenge = await createL402Challenge({
  rootKey,
  backend: scribe.backend,
  amountSats: 13,
  resource: "/paid/lookup",
});
const credential = await payL402Challenge({
  wallet: scout,
  wwwAuthenticate: challenge.wwwAuthenticate,
});
const verified = verifyL402Credential({
  rootKey,
  authorization: credential.authorization,
  resource: "/paid/lookup",
});
console.log("l402 unlock", verified.paymentHash);
