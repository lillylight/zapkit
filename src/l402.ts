import { randomBytes } from "node:crypto";
import { decodePayableInvoice } from "./bolt11";
import { preimageMatches } from "./crypto";
import { InvoiceError, ZapkitError } from "./errors";
import { decodeMacaroon, mintMacaroon, verifyMacaroon } from "./macaroon";
import type { Invoice, PaymentResult, WalletBackend } from "./types";

const IDENTIFIER_VERSION = 0;
const IDENTIFIER_LENGTH = 66;

export interface L402Challenge {
  macaroon: string;
  invoice: Invoice;
  wwwAuthenticate: string;
}

/** The L402 identifier: 2-byte version, 32-byte payment hash, 32-byte random token id. */
function encodeIdentifier(paymentHash: string): Buffer {
  const version = Buffer.alloc(2);
  version.writeUInt16BE(IDENTIFIER_VERSION);
  return Buffer.concat([version, Buffer.from(paymentHash, "hex"), randomBytes(32)]);
}

function paymentHashFromIdentifier(identifier: Buffer): string {
  if (identifier.length !== IDENTIFIER_LENGTH || identifier.readUInt16BE(0) !== IDENTIFIER_VERSION) {
    throw new InvoiceError("The macaroon is not an L402 token");
  }
  return identifier.subarray(2, 34).toString("hex");
}

export function formatChallenge(macaroon: string, bolt11: string): string {
  return `L402 macaroon="${macaroon}", invoice="${bolt11}"`;
}

export function parseChallenge(header: string): { macaroon: string; invoice: string } {
  const macaroon = /\b(?:macaroon|token)="([^"]+)"/i.exec(header)?.[1];
  const invoice = /\binvoice="([^"]+)"/i.exec(header)?.[1];
  if (!/\b(L402|LSAT)\s/i.test(header) || !macaroon || !invoice) {
    throw new InvoiceError("The server did not send an L402 challenge");
  }
  return { macaroon, invoice };
}

export function formatAuthorization(macaroon: string, preimage: string): string {
  return `L402 ${macaroon}:${preimage}`;
}

/** Seller side: creates an invoice and a macaroon that is only valid with its preimage. */
export async function createL402Challenge(options: {
  rootKey: Buffer;
  backend: Pick<WalletBackend, "createInvoice">;
  amountSats: number;
  resource: string;
  memo?: string;
  /** How long the buyer has to pay the invoice. */
  invoiceExpirySeconds?: number;
  /** How long the credential works. Must outlast the invoice. */
  credentialExpirySeconds?: number;
}): Promise<L402Challenge> {
  const invoiceExpiry = options.invoiceExpirySeconds ?? 600;
  const credentialExpiry = Math.max(options.credentialExpirySeconds ?? 86_400, invoiceExpiry);
  const invoice = await options.backend.createInvoice({
    amountSats: options.amountSats,
    memo: options.memo,
    expirySeconds: invoiceExpiry,
  });
  const macaroon = mintMacaroon({
    rootKey: options.rootKey,
    identifier: encodeIdentifier(invoice.paymentHash),
    caveats: [`resource=${options.resource}`, `expires_at=${Math.floor(Date.now() / 1000) + credentialExpiry}`],
  });
  return { macaroon, invoice, wwwAuthenticate: formatChallenge(macaroon, invoice.bolt11) };
}

/**
 * Seller side: checks a credential and returns the payment hash it was bought
 * with. The credential stays valid until it expires, so a seller charging per
 * request must also record which payment hashes were already used.
 */
export function verifyL402Credential(options: {
  rootKey: Buffer;
  authorization: string;
  resource: string;
  now?: number;
}): { paymentHash: string } {
  const match = /^(?:L402|LSAT)\s+([A-Za-z0-9+/=_-]+):([0-9a-fA-F]{64})$/i.exec(options.authorization.trim());
  if (!match) throw new InvoiceError("The Authorization header is not an L402 credential");
  const macaroon = verifyMacaroon(options.rootKey, match[1]);
  const now = options.now ?? Math.floor(Date.now() / 1000);

  let boundToResource = false;
  for (const caveat of macaroon.caveats) {
    const separator = caveat.indexOf("=");
    const name = caveat.slice(0, separator);
    const value = caveat.slice(separator + 1);
    if (name === "resource") {
      if (value !== options.resource) throw new InvoiceError("The credential was bought for a different resource");
      boundToResource = true;
    } else if (name === "expires_at") {
      if (!(Number(value) > now)) throw new InvoiceError("The credential has expired");
    } else {
      // A holder can add caveats to narrow a macaroon, so ignoring one would widen it.
      throw new InvoiceError(`The credential has an unsupported caveat: ${name}`);
    }
  }
  if (!boundToResource) throw new InvoiceError("The credential is not bound to a resource");

  const paymentHash = paymentHashFromIdentifier(macaroon.identifier);
  if (!preimageMatches(match[2], paymentHash)) {
    throw new InvoiceError("The preimage does not match the invoice, so it has not been paid");
  }
  return { paymentHash };
}

/** Buyer side: reads a 402 response and checks the invoice against the caller's price limit. */
export function readL402Challenge(response: Response, maxSats: number) {
  const { macaroon, invoice } = parseChallenge(response.headers.get("www-authenticate") ?? "");
  const decoded = decodePayableInvoice(invoice);
  if (decoded.amountSats > maxSats) {
    throw new ZapkitError(
      "PRICE_TOO_HIGH",
      `The server asks for ${decoded.amountSats} sats, over the ${maxSats} sat limit for this request`,
    );
  }
  let boundHash: string | undefined;
  try {
    boundHash = paymentHashFromIdentifier(decodeMacaroon(macaroon).identifier);
  } catch {
    // Some servers use another token format. The buyer only has to send it back.
  }
  if (boundHash && boundHash !== decoded.paymentHash) {
    throw new InvoiceError("The macaroon and the invoice are for different payments, so paying would not unlock it");
  }
  return { macaroon, invoice: decoded };
}

/** An L402 payment went through but the server did not deliver. `authorization` can be sent again. */
export class L402DeliveryError extends ZapkitError {
  constructor(
    message: string,
    readonly authorization: string,
    readonly payment: PaymentResult,
  ) {
    super("L402_NOT_DELIVERED", message);
    this.name = "L402DeliveryError";
  }
}

/**
 * Buyer side: fetches a URL and, if the server asks for payment, pays and
 * fetches again. Redirects are refused so the credential only goes to the
 * server that issued it.
 */
export async function l402Fetch(options: {
  wallet: { payInvoice(bolt11: string): Promise<PaymentResult> };
  url: string;
  maxSats: number;
  init?: { method?: string; headers?: Record<string, string>; body?: string };
  fetch?: typeof fetch;
}): Promise<{ response: Response; payment?: PaymentResult }> {
  const url = new URL(options.url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new InvoiceError("L402 URLs must use https");
  }
  const request = options.fetch ?? fetch;
  const send = (headers?: Record<string, string>) =>
    request(url.href, {
      ...options.init,
      headers: { ...options.init?.headers, ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });

  const first = await send();
  if (first.status !== 402) return { response: first };
  const { macaroon, invoice } = readL402Challenge(first, options.maxSats);
  await first.body?.cancel();
  const payment = await options.wallet.payInvoice(invoice.bolt11);
  const authorization = formatAuthorization(macaroon, payment.preimage);
  let response: Response;
  try {
    response = await send({ Authorization: authorization });
  } catch (error) {
    throw new L402DeliveryError(`Paid, but the server did not answer: ${(error as Error).message}`, authorization, payment);
  }
  if (!response.ok) {
    throw new L402DeliveryError(`Paid, but the server answered ${response.status}`, authorization, payment);
  }
  return { response, payment };
}
