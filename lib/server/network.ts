import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, WebSocket as UndiciWebSocket, fetch as undiciFetch } from "undici";
import { ZapkitError } from "../../src/errors";

/**
 * Users choose relay, LNURL and L402 addresses, so the server must not let them
 * reach its own network. The check runs on the address actually connected to,
 * which also covers names that later resolve somewhere else.
 */
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");
const tunnelledIpv6 = new BlockList();
tunnelledIpv6.addSubnet("2001::", 32, "ipv6");
tunnelledIpv6.addSubnet("2001:db8::", 32, "ipv6");
tunnelledIpv6.addSubnet("2002::", 16, "ipv6");

/**
 * Development machines behind a proxy can resolve every name to a reserved
 * range. ZAPKIT_DEV_PROXY_SUBNET ("198.18.0.0/15") allows that range there. A
 * published app ignores it.
 */
const devProxy = new BlockList();
const [proxyNetwork, proxyPrefix] = (process.env.ZAPKIT_DEV_PROXY_SUBNET ?? "").split("/");
if (proxyNetwork && !process.env.CURSOR_APP_ID && process.env.NODE_ENV !== "production") {
  devProxy.addSubnet(proxyNetwork, Number(proxyPrefix), "ipv4");
}

export function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4 && devProxy.check(address, "ipv4")) return true;
  if (isIP(address) === 4) return !blocked.check(address, "ipv4");
  return isIP(address) === 6 && publicIpv6.check(address, "ipv6") && !tunnelledIpv6.check(address, "ipv6");
}

const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "", 0);
    if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(new Error("That address is not on the public internet"), "", 0);
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const dispatcher = new Agent({ connect: { lookup: publicLookup, timeout: 10_000 }, headersTimeout: 30_000 });

export function assertPublicUrl(url: string | URL, protocol: "https:" | "wss:"): URL {
  if (!URL.canParse(String(url))) throw new ZapkitError("BAD_ADDRESS", "That is not a valid address");
  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (parsed.protocol !== protocol || (isIP(host) && !isPublicAddress(host))) {
    throw new ZapkitError("BAD_ADDRESS", `Only public ${protocol}// addresses are allowed`);
  }
  return parsed;
}

export const PublicWebSocket = class extends UndiciWebSocket {
  constructor(url: string | URL) {
    super(assertPublicUrl(url, "wss:"), { dispatcher });
  }
} as unknown as typeof WebSocket;

const loopback = new Set(["127.0.0.1", "localhost", "::1"]);

/** Local development may talk to a regtest wallet relay. A published app never does. */
const LocalOrPublicWebSocket = class extends UndiciWebSocket {
  constructor(url: string | URL) {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    if (loopback.has(host) && (parsed.protocol === "ws:" || parsed.protocol === "wss:")) {
      super(parsed);
      return;
    }
    super(assertPublicUrl(url, "wss:"), { dispatcher });
  }
} as unknown as typeof WebSocket;

export function walletWebSocket(): typeof WebSocket {
  if (process.env.CURSOR_APP_ID || process.env.NODE_ENV === "production") return PublicWebSocket;
  return LocalOrPublicWebSocket;
}

export const publicFetch = ((url: string | URL, init?: RequestInit) =>
  undiciFetch(assertPublicUrl(url, "https:"), {
    ...(init as object),
    redirect: "error",
    dispatcher,
  })) as unknown as typeof fetch;

/** Reads a response without letting the other server fill up memory. */
export async function readText(response: Response, maxBytes = 64_000): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new ZapkitError("TOO_LARGE", "The response is too large to store");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8").replaceAll("\0", "");
}
