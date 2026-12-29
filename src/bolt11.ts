import type { DecodedInvoice } from "./types";
import { InvoiceError } from "./errors";

const MOCK_PREFIX = "lnzksim";

/**
 * Mock invoices are deliberately not BOLT11. They use the `lnzksim` prefix so
 * they cannot be mistaken for a payable mainnet, testnet, or regtest invoice.
 *
 * Format: lnzksim{amountSats}s1p{paymentHash}t{expiresAt}x{nonce}
 */
export function encodeMockInvoice(params: {
  amountSats: number;
  paymentHash: string;
  expiresAt: number;
  nonce: string;
}): string {
  return `${MOCK_PREFIX}${params.amountSats}s1p${params.paymentHash}t${params.expiresAt}x${params.nonce}`;
}

export function isMockInvoice(bolt11: string): boolean {
  return bolt11.toLowerCase().startsWith(MOCK_PREFIX);
}

export function decodeMockInvoice(bolt11: string): DecodedInvoice {
  const match = /^lnzksim(\d+)s1p([0-9a-f]{64})t(\d+)x([0-9a-f]+)$/i.exec(bolt11.trim());
  if (!match) {
    throw new InvoiceError("Not a ZapKit mock invoice");
  }
  return {
    bolt11: bolt11.trim(),
    amountSats: Number(match[1]),
    paymentHash: match[2].toLowerCase(),
    expiresAt: Number(match[3]),
    network: "simulated",
    simulated: true,
  };
}

/**
 * Read the amount from a BOLT11 human-readable part.
 * Supports lnbc, lntb, lnbcrt, and lnsb prefixes with m/u/n/p multipliers.
 * Returns undefined for amountless invoices.
 */
export function amountSatsFromBolt11(bolt11: string): number | undefined {
  const invoice = bolt11.trim().toLowerCase();
  if (isMockInvoice(invoice)) {
    return decodeMockInvoice(invoice).amountSats;
  }

  const hrpMatch = /^(lnbc|lntb|lnbcrt|lnsb)(\d+)?([munp])?1/.exec(invoice);
  if (!hrpMatch) {
    throw new InvoiceError("Unrecognized Lightning invoice prefix");
  }
  if (!hrpMatch[2]) return undefined;

  const digits = hrpMatch[2];
  const multiplier = hrpMatch[3];
  // Amount is in BTC * 10^-multiplier, converted to sats (* 1e8).
  const btc = Number(digits);
  if (!Number.isFinite(btc)) {
    throw new InvoiceError("Invalid invoice amount");
  }

  let sats: number;
  switch (multiplier) {
    case "m":
      sats = btc * 100_000;
      break;
    case "u":
      sats = btc * 100;
      break;
    case "n":
      sats = btc / 10;
      break;
    case "p":
      sats = btc / 10_000;
      break;
    default:
      sats = btc * 100_000_000;
      break;
  }

  if (!Number.isInteger(sats)) {
    // Sub-satoshi invoices are rounded up so a budget check never under-counts.
    return Math.ceil(sats);
  }
  return sats;
}

export function networkFromBolt11(bolt11: string): string | undefined {
  const invoice = bolt11.trim().toLowerCase();
  if (invoice.startsWith("lnbcrt")) return "regtest";
  if (invoice.startsWith("lntb")) return "testnet";
  if (invoice.startsWith("lnsb")) return "signet";
  if (invoice.startsWith("lnbc")) return "mainnet";
  if (isMockInvoice(invoice)) return "simulated";
  return undefined;
}

export function decodeInvoiceLoose(bolt11: string): DecodedInvoice {
  const trimmed = bolt11.trim();
  if (isMockInvoice(trimmed)) return decodeMockInvoice(trimmed);
  return {
    bolt11: trimmed,
    amountSats: amountSatsFromBolt11(trimmed),
    network: networkFromBolt11(trimmed),
    simulated: false,
  };
}
