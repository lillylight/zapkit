/**
 * A small public API that charges per request with L402.
 *
 *   NWC_URL="nostr+walletconnect://..." L402_ROOT_KEY=$(openssl rand -hex 32) npm run example:seller
 *   curl -i http://localhost:4000/fees
 *
 * Used payments are remembered in memory. Keep them in a database if you run
 * more than one process, or they can be used again after a restart.
 */
import { createServer } from "node:http";
import { createBackendFromEnv, createL402Challenge, verifyL402Credential } from "../src/index";

const PRICE_SATS = 10;
const RESOURCE = "/fees";

if (!/^[0-9a-f]{64}$/i.test(process.env.L402_ROOT_KEY ?? "")) {
  console.error("Set L402_ROOT_KEY to 64 hex characters (openssl rand -hex 32)");
  process.exit(1);
}
const rootKey = Buffer.from(process.env.L402_ROOT_KEY!, "hex");
const wallet = createBackendFromEnv();
const used = new Set<string>();

const server = createServer(async (request, response) => {
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
  try {
    if (request.url !== RESOURCE) return json(404, { error: "Not found" });
    const { authorization } = request.headers;
    if (!authorization) {
      const challenge = await createL402Challenge({ rootKey, backend: wallet, amountSats: PRICE_SATS, resource: RESOURCE });
      return json(402, { error: "Payment required" }, { "WWW-Authenticate": challenge.wwwAuthenticate });
    }
    let paymentHash: string;
    try {
      ({ paymentHash } = verifyL402Credential({ rootKey, authorization, resource: RESOURCE }));
    } catch (error) {
      return json(401, { error: (error as Error).message });
    }
    if (used.has(paymentHash)) return json(401, { error: "This payment has already been used" });
    used.add(paymentHash);
    try {
      const fees = await fetch("https://mempool.space/api/v1/fees/recommended", { signal: AbortSignal.timeout(10_000) });
      if (!fees.ok) throw new Error(`mempool.space answered ${fees.status}`);
      return json(200, await fees.json());
    } catch (error) {
      used.delete(paymentHash);
      throw error;
    }
  } catch (error) {
    console.error(error);
    return json(502, { error: "Not available right now. Your payment can still be used." });
  }
});

server.listen(Number(process.env.PORT ?? 4000), () => {
  console.log(`Selling ${RESOURCE} for ${PRICE_SATS} sats on port ${process.env.PORT ?? 4000}`);
});
