import { convertBits, decodeBech32 } from "./bech32";
import { InvoiceError } from "./errors";
import type { DecodedInvoice, Network } from "./types";

const NETWORKS: Record<string, Network> = {
  bc: "mainnet",
  tb: "testnet",
  tbs: "signet",
  bcrt: "regtest",
};

const TIMESTAMP_WORDS = 7;
const SIGNATURE_WORDS = 104;
const HASH_WORDS = 52;
const NODE_ID_WORDS = 53;
const TAG = { paymentHash: 1, expiry: 6, description: 13, payee: 19, descriptionHash: 23 };

function amountMsats(digits: string, multiplier: string | undefined): number {
  const value = BigInt(digits);
  let msats: bigint;
  switch (multiplier) {
    case "m":
      msats = value * 100_000_000n;
      break;
    case "u":
      msats = value * 100_000n;
      break;
    case "n":
      msats = value * 100n;
      break;
    case "p":
      if (value % 10n !== 0n) throw new InvoiceError("Invoice amount is smaller than one millisatoshi");
      msats = value / 10n;
      break;
    default:
      msats = value * 100_000_000_000n;
  }
  if (msats <= 0n || msats > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new InvoiceError("Invalid invoice amount");
  }
  return Number(msats);
}

const wordsToNumber = (words: number[]) => words.reduce((total, word) => total * 32 + word, 0);
const wordsToBytes = (words: number[]) => Buffer.from(convertBits(words, 5, 8, false));

/**
 * Decodes a BOLT11 invoice and checks its bech32 checksum. The payee signature
 * is not checked here: the paying wallet does that before it sends anything.
 */
export function decodeInvoice(input: string): DecodedInvoice {
  const bolt11 = input.trim().replace(/^lightning:/i, "").toLowerCase();
  const { hrp, words } = decodeBech32(bolt11);
  const prefix = /^ln(bcrt|bc|tbs|tb)(?:(\d+)([munp])?)?$/.exec(hrp);
  if (!prefix || words.length < TIMESTAMP_WORDS + SIGNATURE_WORDS) {
    throw new InvoiceError("Not a BOLT11 Lightning invoice");
  }
  const msats = prefix[2] ? amountMsats(prefix[2], prefix[3]) : undefined;
  const createdAt = wordsToNumber(words.slice(0, TIMESTAMP_WORDS));
  const fields = words.slice(TIMESTAMP_WORDS, -SIGNATURE_WORDS);

  let expirySeconds = 3600;
  let paymentHash: string | undefined;
  let memo: string | undefined;
  let payee: string | undefined;
  let descriptionHash: string | undefined;
  for (let i = 0; i + 3 <= fields.length; ) {
    const tag = fields[i];
    const length = fields[i + 1] * 32 + fields[i + 2];
    const value = fields.slice(i + 3, i + 3 + length);
    if (value.length !== length) throw new InvoiceError("Truncated invoice field");
    i += 3 + length;
    if (tag === TAG.paymentHash && length === HASH_WORDS) {
      if (paymentHash) throw new InvoiceError("Invoice has more than one payment hash");
      paymentHash = wordsToBytes(value).toString("hex");
    } else if (tag === TAG.descriptionHash && length === HASH_WORDS) {
      descriptionHash = wordsToBytes(value).toString("hex");
    } else if (tag === TAG.payee && length === NODE_ID_WORDS) {
      payee = wordsToBytes(value).toString("hex");
    } else if (tag === TAG.description) {
      memo = wordsToBytes(value).toString("utf8");
    } else if (tag === TAG.expiry) {
      expirySeconds = wordsToNumber(value);
    }
  }
  if (!paymentHash) throw new InvoiceError("Invoice has no payment hash");

  return {
    bolt11,
    network: NETWORKS[prefix[1]],
    paymentHash,
    amountMsats: msats,
    amountSats: msats === undefined ? undefined : Math.ceil(msats / 1000),
    memo,
    descriptionHash,
    payee,
    createdAt,
    expiresAt: createdAt + expirySeconds,
  };
}

/** Decodes an invoice that is about to be paid: it must state an amount and must not have expired. */
export function decodePayableInvoice(
  input: string,
  now = Math.floor(Date.now() / 1000),
): DecodedInvoice & { amountSats: number; amountMsats: number } {
  const decoded = decodeInvoice(input);
  const { amountSats, amountMsats: msats } = decoded;
  if (amountSats === undefined || msats === undefined) {
    throw new InvoiceError("This invoice does not state an amount, so a budget cannot be applied to it");
  }
  if (decoded.expiresAt <= now) throw new InvoiceError("This invoice has expired");
  return { ...decoded, amountSats, amountMsats: msats };
}
