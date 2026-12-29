import { InvoiceError } from "./errors";

const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i++) {
      if ((top >> i) & 1) chk ^= GENERATORS[i];
    }
  }
  return chk;
}

function expandHrp(hrp: string): number[] {
  const codes = [...hrp].map((c) => c.charCodeAt(0));
  return [...codes.map((c) => c >> 5), 0, ...codes.map((c) => c & 31)];
}

export function convertBits(data: number[], from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const mask = (1 << to) - 1;
  for (const value of data) {
    acc = ((acc << from) | value) & 0xffff;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & mask);
    }
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & mask);
  } else if (bits >= from || ((acc << (to - bits)) & mask) !== 0) {
    throw new InvoiceError("Invalid bech32 padding");
  }
  return out;
}

/** Returns the prefix and the 5-bit words, without the checksum. */
export function decodeBech32(input: string): { hrp: string; words: number[] } {
  const str = input.trim();
  if (str.toLowerCase() !== str && str.toUpperCase() !== str) {
    throw new InvoiceError("Bech32 string has mixed case");
  }
  const lower = str.toLowerCase();
  const separator = lower.lastIndexOf("1");
  if (separator < 1 || separator + 7 > lower.length) {
    throw new InvoiceError("Invalid bech32 string");
  }
  const hrp = lower.slice(0, separator);
  const words = [...lower.slice(separator + 1)].map((c) => {
    const index = ALPHABET.indexOf(c);
    if (index === -1) throw new InvoiceError("Invalid bech32 character");
    return index;
  });
  if (polymod([...expandHrp(hrp), ...words]) !== 1) {
    throw new InvoiceError("Invalid bech32 checksum");
  }
  return { hrp, words: words.slice(0, -6) };
}

export function encodeBech32Words(hrp: string, words: number[]): string {
  const mod = polymod([...expandHrp(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((d) => ALPHABET[d]).join("")}`;
}

export function encodeBech32(hrp: string, bytes: Buffer): string {
  return encodeBech32Words(hrp, convertBits([...bytes], 8, 5, true));
}
