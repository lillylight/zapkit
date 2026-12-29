import { hmacSha256, safeEqual } from "./crypto";
import { InvoiceError } from "./errors";

/**
 * Macaroons in the V2 binary format used by libmacaroons, LND and Aperture.
 * First-party caveats only, which is all L402 needs.
 */
export interface Macaroon {
  location?: string;
  identifier: Buffer;
  caveats: string[];
  signature: Buffer;
}

const VERSION = 2;
const FIELD = { end: 0, location: 1, identifier: 2, verificationId: 4, signature: 6 };

function sign(rootKey: Buffer, identifier: Buffer, caveats: string[]): Buffer {
  const key = hmacSha256("macaroons-key-generator", rootKey);
  return caveats.reduce((signature, caveat) => hmacSha256(signature, caveat), hmacSha256(key, identifier));
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  return Buffer.from([...bytes, value]);
}

function field(type: number, data: Buffer): Buffer {
  return Buffer.concat([varint(type), varint(data.length), data]);
}

export function mintMacaroon(options: {
  rootKey: Buffer;
  identifier: Buffer;
  caveats: string[];
  location?: string;
}): string {
  const end = Buffer.from([FIELD.end]);
  return Buffer.concat([
    Buffer.from([VERSION]),
    ...(options.location ? [field(FIELD.location, Buffer.from(options.location))] : []),
    field(FIELD.identifier, options.identifier),
    end,
    ...options.caveats.flatMap((caveat) => [field(FIELD.identifier, Buffer.from(caveat)), end]),
    end,
    field(FIELD.signature, sign(options.rootKey, options.identifier, options.caveats)),
  ]).toString("base64");
}

export function decodeMacaroon(encoded: string): Macaroon {
  // Buffer accepts both the standard and the URL-safe base64 alphabet.
  const data = Buffer.from(encoded, "base64");
  let position = 0;
  const bad = () => new InvoiceError("Not a valid V2 macaroon");

  const readVarint = () => {
    let value = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      if (position >= data.length) throw bad();
      const byte = data[position++];
      value |= (byte & 0x7f) << shift;
      if (byte < 0x80) return value;
    }
    throw bad();
  };
  const readField = (type: number) => {
    if (data[position] !== type) return undefined;
    position++;
    const length = readVarint();
    if (position + length > data.length) throw bad();
    position += length;
    return data.subarray(position - length, position);
  };
  const readEnd = () => {
    if (data[position++] !== FIELD.end) throw bad();
  };

  if (data[position++] !== VERSION) throw bad();
  const location = readField(FIELD.location)?.toString("utf8");
  const identifier = readField(FIELD.identifier);
  if (!identifier) throw bad();
  readEnd();
  const caveats: string[] = [];
  while (position < data.length && data[position] !== FIELD.end) {
    readField(FIELD.location);
    const caveat = readField(FIELD.identifier);
    if (!caveat) throw bad();
    if (readField(FIELD.verificationId)) throw new InvoiceError("Third-party caveats are not supported");
    readEnd();
    caveats.push(caveat.toString("utf8"));
  }
  readEnd();
  const signature = readField(FIELD.signature);
  if (signature?.length !== 32 || position !== data.length) throw bad();
  return { location, identifier, caveats, signature };
}

export function verifyMacaroon(rootKey: Buffer, encoded: string): Macaroon {
  const macaroon = decodeMacaroon(encoded);
  if (!safeEqual(macaroon.signature, sign(rootKey, macaroon.identifier, macaroon.caveats))) {
    throw new InvoiceError("The macaroon signature is not valid");
  }
  return macaroon;
}
