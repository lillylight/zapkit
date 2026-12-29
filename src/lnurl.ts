import { convertBits, decodeBech32, encodeBech32 } from "./bech32";
import { decodePayableInvoice } from "./bolt11";
import { InvoiceError } from "./errors";

type Fetch = typeof fetch;

export interface LnurlPayParams {
  callback: string;
  minSendableMsats: number;
  maxSendableMsats: number;
  description: string;
}

export function decodeLnurl(lnurl: string): string {
  const { hrp, words } = decodeBech32(lnurl.trim().replace(/^lightning:/i, ""));
  if (hrp !== "lnurl") throw new InvoiceError("Not an LNURL");
  return Buffer.from(convertBits(words, 5, 8, false)).toString("utf8");
}

export function encodeLnurl(url: string): string {
  return encodeBech32("lnurl", Buffer.from(url, "utf8")).toUpperCase();
}

const LIGHTNING_ADDRESS = /^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z]{2,})$/i;

/** Turns a lightning address (name@example.com), an LNURL or a plain URL into the LNURL-pay URL. */
export function lnurlPayUrl(destination: string): string {
  const trimmed = destination.trim();
  const address = LIGHTNING_ADDRESS.exec(trimmed);
  if (address) return `https://${address[2]}/.well-known/lnurlp/${address[1].toLowerCase()}`;
  return /^https?:/i.test(trimmed) ? trimmed : decodeLnurl(trimmed);
}

async function getJson(url: string, request: Fetch): Promise<Record<string, unknown>> {
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed?.protocol !== "https:") throw new InvoiceError("LNURL endpoints must use https");
  const response = await request(parsed.href, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new InvoiceError(`The LNURL server answered ${response.status}`);
  const data = (await response.json()) as Record<string, unknown>;
  if (data.status === "ERROR") throw new InvoiceError(`LNURL error: ${String(data.reason ?? "unknown")}`);
  return data;
}

export async function fetchLnurlPay(destination: string, request: Fetch = fetch): Promise<LnurlPayParams> {
  const data = await getJson(lnurlPayUrl(destination), request);
  const minSendableMsats = Number(data.minSendable);
  const maxSendableMsats = Number(data.maxSendable);
  if (data.tag !== "payRequest" || typeof data.callback !== "string" || !(minSendableMsats <= maxSendableMsats)) {
    throw new InvoiceError("The LNURL server did not return a pay request");
  }
  let description = "";
  try {
    const entries = JSON.parse(String(data.metadata)) as Array<[string, string]>;
    description = entries.find(([type]) => type === "text/plain")?.[1] ?? "";
  } catch {
    // The description is only informative.
  }
  return { callback: data.callback, minSendableMsats, maxSendableMsats, description };
}

/** Resolves a lightning address or LNURL to an invoice for exactly the requested amount. */
export async function requestLnurlInvoice(
  destination: string,
  amountSats: number,
  request: Fetch = fetch,
): Promise<{ bolt11: string; description: string }> {
  const params = await fetchLnurlPay(destination, request);
  const msats = amountSats * 1000;
  if (msats < params.minSendableMsats || msats > params.maxSendableMsats) {
    const min = Math.ceil(params.minSendableMsats / 1000);
    const max = Math.floor(params.maxSendableMsats / 1000);
    throw new InvoiceError(`The recipient accepts between ${min} and ${max} sats`);
  }
  if (!URL.canParse(params.callback)) throw new InvoiceError("The LNURL callback is not a valid URL");
  const callback = new URL(params.callback);
  callback.searchParams.set("amount", String(msats));
  const data = await getJson(callback.href, request);
  if (typeof data.pr !== "string") throw new InvoiceError("The LNURL server did not return an invoice");
  const invoice = decodePayableInvoice(data.pr);
  if (invoice.amountMsats !== msats) {
    throw new InvoiceError(`Asked for a ${amountSats} sat invoice but the server returned one for ${invoice.amountSats} sats`);
  }
  return { bolt11: invoice.bolt11, description: params.description };
}
