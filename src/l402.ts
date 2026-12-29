import { sha256Hex, hmacSha256, randomBytesHex, safeEqual, hexToBytes } from "./crypto";
import { InvoiceError, PaymentError } from "./errors";
import type { AgentWallet } from "./agent-wallet";
import type { Invoice, WalletBackend } from "./types";

export interface Macaroon {
  version: 1;
  paymentHash: string;
  tokenId: string;
  caveats: string[];
  signature: string;
}

export interface L402Challenge {
  macaroon: string;
  invoice: string;
  paymentHash: string;
  amountSats: number;
  wwwAuthenticate: string;
}

export interface L402MintOptions {
  rootKey: Buffer;
  backend: WalletBackend;
  amountSats: number;
  resource: string;
  memo?: string;
  expirySeconds?: number;
}

function signMacaroon(rootKey: Buffer, paymentHash: string, tokenId: string, caveats: string[]): string {
  let sig = hmacSha256(rootKey, Buffer.from(`zk1:${paymentHash}:${tokenId}`, "utf8"));
  for (const caveat of caveats) {
    sig = hmacSha256(sig, caveat);
  }
  return sig.toString("hex");
}

export function encodeMacaroon(macaroon: Macaroon): string {
  return Buffer.from(JSON.stringify(macaroon), "utf8").toString("base64");
}

export function decodeMacaroon(encoded: string): Macaroon {
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as Macaroon;
    if (parsed.version !== 1 || !parsed.paymentHash || !parsed.tokenId || !parsed.signature) {
      throw new Error("bad macaroon");
    }
    return parsed;
  } catch {
    throw new InvoiceError("Invalid L402 macaroon");
  }
}

export function mintMacaroon(options: {
  rootKey: Buffer;
  paymentHash: string;
  caveats: string[];
}): { macaroon: Macaroon; encoded: string } {
  const tokenId = randomBytesHex(32);
  const signature = signMacaroon(options.rootKey, options.paymentHash, tokenId, options.caveats);
  const macaroon: Macaroon = {
    version: 1,
    paymentHash: options.paymentHash,
    tokenId,
    caveats: options.caveats,
    signature,
  };
  return { macaroon, encoded: encodeMacaroon(macaroon) };
}

export function verifyMacaroon(rootKey: Buffer, encoded: string, now = Math.floor(Date.now() / 1000)): Macaroon {
  const macaroon = decodeMacaroon(encoded);
  const expected = signMacaroon(rootKey, macaroon.paymentHash, macaroon.tokenId, macaroon.caveats);
  if (!safeEqual(hexToBytes(macaroon.signature), hexToBytes(expected))) {
    throw new InvoiceError("L402 macaroon signature is invalid");
  }
  for (const caveat of macaroon.caveats) {
    if (caveat.startsWith("expires=")) {
      const expires = Number(caveat.slice("expires=".length));
      if (!Number.isFinite(expires) || expires <= now) {
        throw new InvoiceError("L402 macaroon has expired");
      }
    }
  }
  return macaroon;
}

export function formatChallengeHeader(macaroon: string, invoice: string): string {
  return `L402 macaroon="${macaroon}", invoice="${invoice}"`;
}

export function parseChallengeHeader(header: string): { macaroon: string; invoice: string } {
  const scheme = header.trim();
  if (!/^L402\s/i.test(scheme) && !/^LSAT\s/i.test(scheme)) {
    throw new InvoiceError("WWW-Authenticate header is not an L402 challenge");
  }
  const macaroon = /macaroon="([^"]+)"/i.exec(scheme)?.[1];
  const invoice = /invoice="([^"]+)"/i.exec(scheme)?.[1];
  if (!macaroon || !invoice) {
    throw new InvoiceError("L402 challenge is missing macaroon or invoice");
  }
  return { macaroon, invoice };
}

export function formatAuthorization(macaroon: string, preimage: string): string {
  return `L402 ${macaroon}:${preimage}`;
}

export function parseAuthorization(header: string): { macaroon: string; preimage: string } {
  const match = /^(?:L402|LSAT)\s+([^:]+):([0-9a-fA-F]+)$/.exec(header.trim());
  if (!match) {
    throw new InvoiceError("Authorization header is not an L402 credential");
  }
  return { macaroon: match[1], preimage: match[2].toLowerCase() };
}

export async function createL402Challenge(options: L402MintOptions): Promise<L402Challenge> {
  const expirySeconds = options.expirySeconds ?? 600;
  const invoice: Invoice = await options.backend.createInvoice({
    amountSats: options.amountSats,
    memo: options.memo ?? `L402 ${options.resource}`,
    expirySeconds,
  });
  const expires = Math.floor(Date.now() / 1000) + expirySeconds;
  const { encoded } = mintMacaroon({
    rootKey: options.rootKey,
    paymentHash: invoice.paymentHash,
    caveats: [`resource=${options.resource}`, `expires=${expires}`, `amount=${options.amountSats}`],
  });
  return {
    macaroon: encoded,
    invoice: invoice.bolt11,
    paymentHash: invoice.paymentHash,
    amountSats: options.amountSats,
    wwwAuthenticate: formatChallengeHeader(encoded, invoice.bolt11),
  };
}

export function verifyL402Credential(options: {
  rootKey: Buffer;
  authorization: string;
  resource?: string;
}): { paymentHash: string; preimage: string; macaroon: Macaroon } {
  const { macaroon: encoded, preimage } = parseAuthorization(options.authorization);
  const macaroon = verifyMacaroon(options.rootKey, encoded);
  if (options.resource) {
    const resourceCaveat = macaroon.caveats.find((c) => c.startsWith("resource="));
    if (resourceCaveat && resourceCaveat !== `resource=${options.resource}`) {
      throw new InvoiceError("L402 macaroon is not valid for this resource");
    }
  }
  const expectedHash = sha256Hex(hexToBytes(preimage));
  if (expectedHash !== macaroon.paymentHash) {
    throw new PaymentError("L402 preimage does not match the invoice payment hash");
  }
  return { paymentHash: macaroon.paymentHash, preimage, macaroon };
}

export async function payL402Challenge(options: {
  wallet: AgentWallet;
  wwwAuthenticate: string;
}): Promise<{ authorization: string; preimage: string; paymentHash: string }> {
  const { macaroon, invoice } = parseChallengeHeader(options.wwwAuthenticate);
  const paid = await options.wallet.payInvoice(invoice);
  if (!paid.preimage) {
    throw new PaymentError("Wallet paid the invoice but did not return a preimage");
  }
  return {
    authorization: formatAuthorization(macaroon, paid.preimage),
    preimage: paid.preimage,
    paymentHash: paid.paymentHash,
  };
}

export function rootKeyFromEnv(env: NodeJS.ProcessEnv = process.env): Buffer {
  if (env.L402_ROOT_KEY && /^[0-9a-fA-F]{64}$/.test(env.L402_ROOT_KEY)) {
    return Buffer.from(env.L402_ROOT_KEY, "hex");
  }
  // Ephemeral key: challenges die with the process. Fine for local demo, not for production.
  return Buffer.from(randomBytesHex(32), "hex");
}
