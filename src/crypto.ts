import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { PaymentUnknownError } from "./errors";

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hmacSha256(key: Buffer | string, data: Buffer | string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export function preimageMatches(preimage: string, paymentHash: string): boolean {
  return /^[0-9a-f]{64}$/i.test(preimage) && sha256Hex(Buffer.from(preimage, "hex")) === paymentHash;
}

export function assertPreimage(preimage: unknown, paymentHash: string): string {
  if (typeof preimage !== "string" || !preimageMatches(preimage, paymentHash)) {
    throw new PaymentUnknownError("The wallet reported success without a valid proof of payment");
  }
  return preimage.toLowerCase();
}
