/**
 * Runs the LND and LNbits clients against real servers on regtest.
 *   REGTEST_LND_ALICE_URL, REGTEST_LND_ALICE_MACAROON, REGTEST_LND_ALICE_CERT and the
 *   same for BOB: written to regtest.env by scripts/regtest.sh
 *   REGTEST_LNBITS_URL, REGTEST_LNBITS_INVOICE_KEY, REGTEST_LNBITS_ADMIN_KEY: from an LNbits server you run
 */
import { describe, expect, it } from "vitest";
import { LnbitsBackend, LndBackend, decodeInvoice, preimageMatches, type WalletBackend } from "../src/index";

const env = process.env;
const lnd = (name: "ALICE" | "BOB") =>
  new LndBackend({
    restUrl: env[`REGTEST_LND_${name}_URL`]!,
    macaroonHex: env[`REGTEST_LND_${name}_MACAROON`]!,
    tlsCertPath: env[`REGTEST_LND_${name}_CERT`],
  });

async function payAndCheck(payer: WalletBackend, payee: WalletBackend, amountSats: number) {
  const invoice = await payee.createInvoice({ amountSats, memo: "zapkit" });
  expect((await payee.lookupInvoice(invoice.paymentHash)).status).toBe("open");
  expect(await payer.lookupPayment(invoice.paymentHash)).toEqual({ state: "not_found" });
  const paid = await payer.payInvoice(invoice.bolt11);
  expect(preimageMatches(paid.preimage, invoice.paymentHash)).toBe(true);
  // The payer has its proof a moment before the payee's node records the settlement.
  await expect.poll(() => payee.lookupInvoice(invoice.paymentHash)).toMatchObject({ status: "paid", amountSats });
  expect(await payer.lookupPayment(invoice.paymentHash)).toMatchObject({ state: "succeeded", preimage: paid.preimage });
}

describe.skipIf(!env.REGTEST_LND_ALICE_URL)("LND", { timeout: 60_000 }, () => {
  it("pays and gets paid", async () => {
    await payAndCheck(lnd("ALICE"), lnd("BOB"), 1234);
    expect((await lnd("ALICE").getBalance()).balanceSats).toBeGreaterThan(0);
  });

  it("decodes invoices the same way LND does", async () => {
    const { bolt11 } = await lnd("BOB").createInvoice({ amountSats: 777, memo: "crème brûlée", expirySeconds: 1200 });
    const theirs = await (lnd("ALICE") as unknown as { json(path: string): Promise<Record<string, string>> }).json(
      `/v1/payreq/${bolt11}`,
    );
    const ours = decodeInvoice(bolt11);
    expect([ours.paymentHash, ours.memo, ours.amountSats, ours.createdAt, ours.expiresAt - ours.createdAt]).toEqual([
      theirs.payment_hash,
      theirs.description,
      Number(theirs.num_satoshis),
      Number(theirs.timestamp),
      Number(theirs.expiry),
    ]);
  });

  it("reports a payment that cannot be routed as failed", async () => {
    const invoice = await lnd("BOB").createInvoice({ amountSats: 5_000_000 });
    await expect(lnd("ALICE").payInvoice(invoice.bolt11)).rejects.toMatchObject({ code: "PAYMENT_FAILED" });
    await expect(lnd("ALICE").lookupPayment(invoice.paymentHash)).resolves.not.toMatchObject({ state: "succeeded" });
  });
});

describe.skipIf(!env.REGTEST_LNBITS_URL)("LNbits", { timeout: 60_000 }, () => {
  const lnbits = new LnbitsBackend({
    url: env.REGTEST_LNBITS_URL ?? "",
    invoiceKey: env.REGTEST_LNBITS_INVOICE_KEY ?? "",
    adminKey: env.REGTEST_LNBITS_ADMIN_KEY ?? "",
  });

  it("gets paid and pays", async () => {
    await payAndCheck(lnd("BOB"), lnbits, 5000);
    await expect.poll(async () => (await lnbits.getBalance()).balanceSats, { timeout: 15_000 }).toBeGreaterThan(4000);
    await payAndCheck(lnbits, lnd("BOB"), 300);
  });

  it("reports a payment above the balance as failed", async () => {
    const invoice = await lnd("BOB").createInvoice({ amountSats: 900_000 });
    await expect(lnbits.payInvoice(invoice.bolt11)).rejects.toMatchObject({ code: "PAYMENT_FAILED" });
  });
});
