import { convertBits, encodeBech32Words } from "../../src/bech32";

const number = (value: number, length: number) =>
  Array.from({ length }, (_, i) => Math.floor(value / 32 ** (length - 1 - i)) % 32);

/** Builds an invoice with an empty signature: enough to decode, and no wallet would pay it. */
export function encodeInvoice(options: { hrp: string; paymentHash: string; fresh?: boolean }): string {
  const hash = convertBits([...Buffer.from(options.paymentHash, "hex")], 8, 5, true);
  return encodeBech32Words(options.hrp, [
    ...number(options.fresh ? Math.floor(Date.now() / 1000) : 1_496_314_658, 7),
    1,
    ...number(hash.length, 2),
    ...hash,
    ...new Array<number>(104).fill(0),
  ]);
}
