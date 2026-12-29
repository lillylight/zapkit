import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AgentWallet,
  FileBudgetStore,
  PaymentError,
  PaymentUnknownError,
  SpendingBudget,
  createBackendFromEnv,
  decodeInvoice,
  decodeLnurl,
  decodeMacaroon,
  encodeLnurl,
  lnurlPayUrl,
  mintMacaroon,
  parseNwcUrl,
  verifyMacaroon,
  type PaymentResult,
  type WalletBackend,
} from "../src/index";
import { encodeInvoice } from "./support/invoice";

// Published examples from the BOLT11 specification.
const COFFEE =
  "lnbc2500u1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdq5xysxxatsyp3k7enxv4jsxqzpu9qrsgquk0rl77nj30yxdy8j9vdx85fkpmdla2087ne0xh8nhedh8w27kyke0lp53ut353s06fv3qfegext0eh0ymjpf39tuven09sam30g4vgpfna3rh";
const DONATION =
  "lnbc1pvjluezsp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygspp5qqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqqqsyqcyq5rqwzqfqypqdpl2pkx2ctnv5sxxmmwwd5kgetjypeh2ursdae8g6twvus8g6rfwvs8qun0dfjkxaq9qrsgq357wnc5r2ueh7ck6q93dj32dlqnls087fxdwk8qakdyafkq3yap9us6v52vjjsrvywa6rt52cm9r9zqt8r2t7mlcwspyetp5h2tztugp9lfyql";
const NO_PAYMENT_HASH =
  "lnbc25m1pvjluezdq5vdhkven9v5sxyetpdeessp5zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygs9q5sqqqqqqqqqqqqqqqqsgqjy08jd52dtj25pefkh0enc54lxtjtr8wnum2msrq2d8uztp9vhhpccq93ljpff0kkjgzkzcp2czlyenjphf6upazjlc8uxw7za0ynusqrfhg8u";
const SPEC_HASH = "0001020304050607080900010203040506070809000102030405060708090102";

describe("BOLT11", () => {
  it("decodes the specification's examples", () => {
    expect(decodeInvoice(COFFEE)).toMatchObject({
      network: "mainnet",
      amountSats: 250_000,
      paymentHash: SPEC_HASH,
      memo: "1 cup coffee",
      createdAt: 1_496_314_658,
      expiresAt: 1_496_314_658 + 60,
    });
    expect(decodeInvoice(DONATION).amountSats).toBeUndefined();
  });

  it("rejects altered invoices and invoices without a payment hash", () => {
    expect(() => decodeInvoice(COFFEE.replace("2500u", "2400u"))).toThrow(/checksum/);
    expect(() => decodeInvoice(NO_PAYMENT_HASH)).toThrow(/no payment hash/);
    expect(() => decodeInvoice("hello")).toThrow();
  });

  it("rounds amounts below one sat up", () => {
    expect(decodeInvoice(encodeInvoice({ hrp: "lnbcrt15n", paymentHash: SPEC_HASH })).amountSats).toBe(2);
    expect(decodeInvoice(encodeInvoice({ hrp: "lntbs10u", paymentHash: SPEC_HASH })).network).toBe("signet");
  });
});

describe("budgets", () => {
  it("applies the per-payment, daily and total limits", () => {
    const budget = new SpendingBudget({ maxPaymentSats: 50, dailyLimitSats: 80, totalLimitSats: 100 });
    const day1 = Date.UTC(2026, 0, 1);
    const day2 = Date.UTC(2026, 0, 2);
    expect(() => budget.reserve(51, day1)).toThrow(/per payment/);
    budget.reserve(50, day1);
    expect(() => budget.reserve(31, day1)).toThrow(/daily/);
    budget.reserve(40, day2);
    expect(() => budget.reserve(11, day2)).toThrow(/total/);
  });

  it("gives money back on the day it was reserved for", () => {
    const budget = new SpendingBudget({ dailyLimitSats: 100 });
    const yesterday = budget.reserve(60, Date.UTC(2026, 0, 1));
    budget.reserve(70, Date.UTC(2026, 0, 2));
    budget.release(yesterday, Date.UTC(2026, 0, 2));
    expect(budget.snapshot(Date.UTC(2026, 0, 2))).toMatchObject({ spentTodaySats: 70, spentTotalSats: 70 });
  });

  it("keeps counters across restarts and refuses a damaged file", () => {
    const path = join(mkdtempSync(join(tmpdir(), "zapkit-")), "budget.json");
    new SpendingBudget({ totalLimitSats: 100 }, new FileBudgetStore(path)).reserve(90);
    const restarted = new SpendingBudget({ totalLimitSats: 100 }, new FileBudgetStore(path));
    expect(() => restarted.reserve(11)).toThrow(/total/);
    writeFileSync(path, "{}");
    expect(() => restarted.reserve(1)).toThrow(/damaged/);
  });
});

describe("AgentWallet", () => {
  const invoice = (sats: number) => encodeInvoice({ hrp: `lnbcrt${sats * 10}n`, paymentHash: SPEC_HASH, fresh: true });
  const walletWith = (payInvoice: () => Promise<PaymentResult>) =>
    new AgentWallet({
      agentId: "test",
      backend: { kind: "nwc", payInvoice } as unknown as WalletBackend,
      budget: { dailyLimitSats: 100 },
    });
  const paid = { feeSats: 1 } as PaymentResult;

  it("cannot overspend when payments run at the same time", async () => {
    let sent = 0;
    const wallet = walletWith(async () => {
      sent++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return paid;
    });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => wallet.payInvoice(invoice(40))));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(sent).toBe(2);
    expect(wallet.getBudget().spentTodaySats).toBe(82);
  });

  it("refunds a failed payment but not one with an unknown outcome", async () => {
    const failed = walletWith(() => Promise.reject(new PaymentError("no route")));
    await expect(failed.payInvoice(invoice(40))).rejects.toThrow("no route");
    expect(failed.getBudget().spentTodaySats).toBe(0);

    const unknown = walletWith(() => Promise.reject(new PaymentUnknownError("timeout")));
    await expect(unknown.payInvoice(invoice(40))).rejects.toThrow("timeout");
    expect(unknown.getBudget().spentTodaySats).toBe(40);
  });

  it("refuses expired and amountless invoices", async () => {
    const wallet = walletWith(async () => paid);
    await expect(wallet.payInvoice(COFFEE)).rejects.toThrow(/expired/);
    await expect(wallet.payInvoice(DONATION)).rejects.toThrow(/amount/);
  });
});

describe("macaroons", () => {
  const rootKey = Buffer.from("a".repeat(64), "hex");

  it("matches a token produced by pymacaroons", () => {
    // Macaroon(location="zapkit", identifier="id-1", key=rootKey, version=MACAROON_V2) + two caveats
    const encoded = mintMacaroon({
      rootKey,
      identifier: Buffer.from("id-1"),
      caveats: ["resource=/a", "expires_at=5"],
      location: "zapkit",
    });
    expect(encoded).toBe(
      "AgEGemFwa2l0AgRpZC0xAAILcmVzb3VyY2U9L2EAAgxleHBpcmVzX2F0PTUAAAYgNMXhjMqCEpYTERxmbUy2iuJBJV3mLlN4pwejiXJvbrI=",
    );
  });

  it("rejects a changed caveat and a different key", () => {
    const encoded = mintMacaroon({ rootKey, identifier: Buffer.from("id"), caveats: ["resource=/a"] });
    expect(verifyMacaroon(rootKey, encoded).caveats).toEqual(["resource=/a"]);
    const altered = Buffer.from(encoded, "base64");
    altered[altered.indexOf("/a") + 1] = "b".charCodeAt(0);
    expect(decodeMacaroon(altered.toString("base64")).caveats).toEqual(["resource=/b"]);
    expect(() => verifyMacaroon(rootKey, altered.toString("base64"))).toThrow(/signature/);
    expect(() => verifyMacaroon(Buffer.alloc(32), encoded)).toThrow(/signature/);
    expect(() => decodeMacaroon("AgE=")).toThrow(/not a valid/i);
  });
});

describe("configuration", () => {
  it("has no fallback wallet", () => {
    expect(() => createBackendFromEnv({ NODE_ENV: "test" })).toThrow(/No wallet is configured/);
    expect(() => createBackendFromEnv({ NODE_ENV: "test", ZAPKIT_BACKEND: "mock" })).toThrow(/Unknown/);
  });

  it("parses wallet connection strings", () => {
    const key = "ab".repeat(32);
    const parsed = parseNwcUrl(`nostr+walletconnect://${key}?relay=wss%3A%2F%2Fa.example&relay=wss://b.example&secret=${key}`);
    expect(parsed.relays).toEqual(["wss://a.example", "wss://b.example"]);
    expect(() => parseNwcUrl(`nostr+walletconnect://${key}?relay=wss://a.example`)).toThrow(/secret/);
  });

  it("resolves lightning addresses and LNURLs", () => {
    expect(lnurlPayUrl("Alice@example.com")).toBe("https://example.com/.well-known/lnurlp/alice");
    expect(decodeLnurl(encodeLnurl("https://example.com/pay"))).toBe("https://example.com/pay");
  });
});
