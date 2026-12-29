import { InvoiceError } from "./errors";

const BECH32_ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function bech32Polymod(values: number[]): number {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) {
      if ((top >> i) & 1) chk ^= generators[i];
    }
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const high = [...hrp].map((c) => c.charCodeAt(0) >> 5);
  const low = [...hrp].map((c) => c.charCodeAt(0) & 31);
  return [...high, 0, ...low];
}

function convertBits(data: number[], from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (const value of data) {
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    throw new InvoiceError("Invalid bech32 padding");
  }
  return out;
}

export function decodeBech32(input: string): { hrp: string; bytes: Buffer } {
  const str = input.trim();
  if (str.toLowerCase() !== str && str.toUpperCase() !== str) {
    throw new InvoiceError("Bech32 string has mixed case");
  }
  const lower = str.toLowerCase();
  const pos = lower.lastIndexOf("1");
  if (pos < 1 || pos + 7 > lower.length) {
    throw new InvoiceError("Invalid bech32 string");
  }
  const hrp = lower.slice(0, pos);
  const data = [...lower.slice(pos + 1)].map((c) => {
    const idx = BECH32_ALPHABET.indexOf(c);
    if (idx === -1) throw new InvoiceError("Invalid bech32 character");
    return idx;
  });
  if (bech32Polymod([...hrpExpand(hrp), ...data]) !== 1) {
    throw new InvoiceError("Invalid bech32 checksum");
  }
  const bytes = Buffer.from(convertBits(data.slice(0, -6), 5, 8, false));
  return { hrp, bytes };
}

export function encodeBech32(hrp: string, bytes: Buffer): string {
  const data = convertBits([...bytes], 8, 5, true);
  const values = [...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0];
  const polymod = bech32Polymod(values) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (polymod >> (5 * (5 - i))) & 31);
  return hrp + "1" + [...data, ...checksum].map((d) => BECH32_ALPHABET[d]).join("");
}

export function decodeLnurl(lnurl: string): string {
  const raw = lnurl.trim().replace(/^lightning:/i, "");
  const { hrp, bytes } = decodeBech32(raw);
  if (hrp !== "lnurl") {
    throw new InvoiceError("Not an LNURL");
  }
  return bytes.toString("utf8");
}

export function encodeLnurl(url: string): string {
  return encodeBech32("lnurl", Buffer.from(url, "utf8")).toUpperCase();
}

export interface LnurlPayParams {
  callback: string;
  minSendable: number;
  maxSendable: number;
  metadata: string;
  tag: string;
  description: string;
}

function assertSafeHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InvoiceError("LNURL did not decode to a valid URL");
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol === "https:") return parsed;
  if (parsed.protocol === "http:" && local) return parsed;
  throw new InvoiceError("LNURL endpoints must use https, or http on localhost");
}

export async function fetchLnurlPay(lnurlOrUrl: string): Promise<LnurlPayParams> {
  const url = lnurlOrUrl.startsWith("http") ? lnurlOrUrl : decodeLnurl(lnurlOrUrl);
  const parsed = assertSafeHttpUrl(url);
  const response = await fetch(parsed);
  if (!response.ok) {
    throw new InvoiceError(`LNURL request failed with ${response.status}`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (data.status === "ERROR") {
    throw new InvoiceError(String(data.reason ?? "LNURL error"));
  }
  if (data.tag !== "payRequest") {
    throw new InvoiceError("LNURL is not a pay request");
  }
  const metadata = String(data.metadata ?? "[]");
  let description = "";
  try {
    const entries = JSON.parse(metadata) as Array<[string, string]>;
    description = entries.find((entry) => entry[0] === "text/plain")?.[1] ?? "";
  } catch {
    description = "";
  }
  return {
    callback: String(data.callback),
    minSendable: Number(data.minSendable),
    maxSendable: Number(data.maxSendable),
    metadata,
    tag: "payRequest",
    description,
  };
}

export async function fetchLnurlInvoice(callback: string, amountMsats: number): Promise<string> {
  const parsed = assertSafeHttpUrl(callback);
  parsed.searchParams.set("amount", String(amountMsats));
  const response = await fetch(parsed);
  if (!response.ok) {
    throw new InvoiceError(`LNURL callback failed with ${response.status}`);
  }
  const data = (await response.json()) as { pr?: string; status?: string; reason?: string };
  if (data.status === "ERROR" || !data.pr) {
    throw new InvoiceError(data.reason ?? "LNURL callback did not return an invoice");
  }
  return data.pr;
}
