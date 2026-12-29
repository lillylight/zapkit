import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  createL402Challenge,
  decodeInvoice,
  formatAuthorization,
  readL402Challenge,
  verifyL402Credential,
} from "../../src/index";
import { SERVICE_KINDS, type PaymentView, type ServiceKind, type ServiceView } from "../types";
import { getAgent, walletOf } from "./agents";
import { sql } from "./db";
import { HttpError, sats, text, toErrorResponse } from "./http";
import { l402RootKey } from "./keys";
import { assertPublicUrl, publicFetch, readText } from "./network";
import { getPayment, markInvoicePaid, payFromAgent, recordInvoice } from "./payments";

const INVOICE_SECONDS = 600;
const MAX_OPEN_CHALLENGES = 30;

const VIEW = `s.id, s.agent_id as "agentId", s.name, s.description, s.kind, s.content, s.price_sats::float8 as "priceSats"`;

export function listServices(owner: string): Promise<ServiceView[]> {
  return sql<ServiceView>(
    `select ${VIEW}, count(p.id)::int as sales, coalesce(sum(p.amount_sats), 0)::float8 as "earnedSats"
     from services s left join payments p on p.service_id = s.id and p.direction = 'in' and p.status = 'paid'
     where s.owner = $1 and s.archived_at is null group by s.id order by s.created_at`,
    [owner],
  );
}

const serviceSchema = z
  .object({
    agentId: z.string(),
    name: text("The name", 80),
    description: z.string().trim().max(300).default(""),
    kind: z.enum(Object.keys(SERVICE_KINDS) as [ServiceKind, ...ServiceKind[]]),
    content: z.string().trim().max(20_000).optional(),
    priceSats: sats("The price"),
  })
  .refine((service) => service.kind !== "content" || service.content, { message: "Write the text that buyers will get" });

export async function createService(owner: string, body: unknown): Promise<{ id: string }> {
  const input = serviceSchema.parse(body);
  await getAgent(owner, input.agentId);
  const id = randomUUID();
  await sql(
    `insert into services (id, owner, agent_id, name, description, kind, content, price_sats)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      owner,
      input.agentId,
      input.name,
      input.description,
      input.kind,
      input.kind === "content" ? input.content : null,
      input.priceSats,
    ],
  );
  return { id };
}

export async function archiveService(owner: string, id: string): Promise<void> {
  const rows = await sql(
    "update services set archived_at = now() where id = $1 and owner = $2 and archived_at is null returning id",
    [id, owner],
  );
  if (rows.length === 0) throw new HttpError(404, "Service not found");
}

async function mempool(path: string): Promise<Response> {
  const response = await publicFetch(`https://mempool.space/api${path}`, { signal: AbortSignal.timeout(10_000) });
  if (response.status === 404) throw new HttpError(404, "Not found on the Bitcoin network");
  if (!response.ok) throw new HttpError(502, "mempool.space is not available right now");
  return response;
}

/** Runs before the buyer is asked to pay, so nobody pays for input that cannot work. */
function checkInput(kind: ServiceKind, input: string): void {
  if (kind === "transaction" && !/^[0-9a-f]{64}$/i.test(input)) {
    throw new HttpError(400, "Send ?input= with a 64 character transaction ID");
  }
  if (kind === "decode") decodeInvoice(input);
}

async function runService(kind: ServiceKind, content: string | null, input: string): Promise<unknown> {
  switch (kind) {
    case "content":
      return { content };
    case "fees":
      return { unit: "sat/vB", ...((await (await mempool("/v1/fees/recommended")).json()) as object) };
    case "block": {
      const hash = await (await mempool("/blocks/tip/hash")).text();
      const block = (await (await mempool(`/block/${hash}`)).json()) as Record<string, unknown>;
      return { height: block.height, hash: block.id, timestamp: block.timestamp, transactions: block.tx_count };
    }
    case "price":
      return (await mempool("/v1/prices")).json();
    case "transaction": {
      const tx = (await (await mempool(`/tx/${input.toLowerCase()}`)).json()) as Record<string, unknown>;
      return { txid: tx.txid, status: tx.status, feeSats: tx.fee, weight: tx.weight };
    }
    case "decode":
      return decodeInvoice(input);
  }
}

/**
 * The paid endpoint. Any L402 client can use it: the first request gets a 402
 * with an invoice, and the same request with proof of payment gets the result.
 * Each payment buys one result.
 */
export async function serveL402(serviceId: string, input: string, authorization: string | null): Promise<Response> {
  try {
    const [service] = await sql<ServiceView & { owner: string; walletConnection: string }>(
      `select ${VIEW}, s.owner, a.wallet_connection as "walletConnection"
       from services s join agents a on a.id = s.agent_id and a.archived_at is null
       where s.id = $1 and s.archived_at is null`,
      [serviceId],
    );
    if (!service) throw new HttpError(404, "Service not found");
    if (input.length > 4_000) throw new HttpError(400, "The input is too long");
    checkInput(service.kind, input);
    const rootKey = await l402RootKey();
    const resource = `zapkit:${service.id}`;

    if (authorization) {
      let paymentHash: string | undefined;
      try {
        ({ paymentHash } = verifyL402Credential({ rootKey, authorization, resource }));
      } catch (error) {
        throw new HttpError(401, (error as Error).message);
      }
      // The proof of payment is only revealed by paying, so this also settles the sale.
      await markInvoicePaid(paymentHash);
      const claimed = await sql(
        `update payments set redeemed_at = now()
         where payment_hash = $1 and direction = 'in' and service_id = $2 and redeemed_at is null returning id`,
        [paymentHash, service.id],
      );
      if (claimed.length === 0) throw new HttpError(401, "This payment has already been used. Ask again without it to pay again.");
      try {
        const result = await runService(service.kind, service.content, input);
        return Response.json(result, { headers: { "Cache-Control": "private, no-store" } });
      } catch (error) {
        await sql("update payments set redeemed_at = null where payment_hash = $1 and direction = 'in'", [paymentHash]);
        throw error;
      }
    }

    const [{ count }] = await sql<{ count: number }>(
      `select count(*)::int as count from payments
       where service_id = $1 and status = 'open' and created_at > now() - interval '10 minutes'`,
      [service.id],
    );
    if (count >= MAX_OPEN_CHALLENGES) throw new HttpError(429, "Too many unpaid requests. Try again in a few minutes.");
    const { invoice, wwwAuthenticate } = await createL402Challenge({
      rootKey,
      backend: await walletOf({ id: service.agentId, walletConnection: service.walletConnection }),
      amountSats: service.priceSats,
      resource,
      memo: service.name,
      invoiceExpirySeconds: INVOICE_SECONDS,
    });
    await recordInvoice({ id: service.agentId, owner: service.owner }, invoice, service.id);
    return Response.json(
      { error: "Payment required", priceSats: service.priceSats, invoice: invoice.bolt11 },
      { status: 402, headers: { "WWW-Authenticate": wwwAuthenticate, "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}

const purchaseSchema = z.object({
  serviceId: z.string().optional(),
  url: z.string().trim().max(2_000).optional(),
  input: z.string().trim().max(4_000).nullish(),
  maxSats: sats("The highest price"),
});

const OWN_SERVICE = "service:";

/** Your own services are called directly, with the same L402 exchange an outside buyer goes through. */
async function requestTarget(target: string, input: string | null, authorization: string | null): Promise<Response> {
  if (target.startsWith(OWN_SERVICE)) {
    return serveL402(target.slice(OWN_SERVICE.length), input ?? "", authorization);
  }
  return publicFetch(target, {
    headers: authorization ? { Authorization: authorization } : {},
    signal: AbortSignal.timeout(15_000),
  });
}

async function errorFrom(response: Response): Promise<string> {
  const body = await readText(response).catch(() => "");
  try {
    return String((JSON.parse(body) as { error?: string }).error ?? body).slice(0, 200);
  } catch {
    return body.slice(0, 200) || `The seller answered ${response.status}`;
  }
}

/** Buys one result from a service, paying from the agent's wallet and within its limits. */
export async function purchase(owner: string, agentId: string, body: unknown): Promise<PaymentView> {
  const request = purchaseSchema.parse(body);
  const agent = await getAgent(owner, agentId);
  let target: string;
  let memo: string;
  if (request.serviceId) {
    const service = (await listServices(owner)).find(({ id }) => id === request.serviceId);
    if (!service) throw new HttpError(404, "Service not found");
    if (service.agentId === agentId) throw new HttpError(400, "An agent cannot buy from itself");
    target = OWN_SERVICE + service.id;
    memo = service.name;
  } else {
    const url = assertPublicUrl(request.url ?? "", "https:");
    target = url.href;
    memo = url.host + url.pathname;
  }
  const input = request.input || null;
  const response = await requestTarget(target, input, null);
  if (response.status !== 402) {
    throw new HttpError(400, response.ok ? "That address does not ask for a payment" : await errorFrom(response));
  }
  const challenge = readL402Challenge(response, request.maxSats);
  await response.body?.cancel();
  const payment = await payFromAgent(owner, agent, challenge.invoice.bolt11, {
    memo,
    purchase: { target, input, macaroon: challenge.macaroon },
  });
  return deliver(owner, payment.id);
}

/** Collects what a purchase paid for. Safe to repeat when the seller was unavailable. */
export async function deliver(owner: string, paymentId: string): Promise<PaymentView> {
  const [purchased] = await sql<{ target: string; input: string | null; macaroon: string; preimage: string; result: string | null }>(
    `select purchase_target as target, purchase_input as input, purchase_macaroon as macaroon, preimage, purchase_result as result
     from payments where id = $1 and owner = $2 and status = 'paid' and purchase_target is not null`,
    [paymentId, owner],
  );
  if (!purchased) throw new HttpError(404, "There is no paid purchase to collect");
  if (purchased.result === null) {
    let error: string | null = null;
    let result: string | null = null;
    try {
      const response = await requestTarget(
        purchased.target,
        purchased.input,
        formatAuthorization(purchased.macaroon, purchased.preimage),
      );
      if (response.ok) result = await readText(response);
      else error = `Paid, but not delivered: ${await errorFrom(response)}`;
    } catch (cause) {
      error = `Paid, but not delivered: ${(cause as Error).message}`;
    }
    await sql("update payments set purchase_result = $2, error = $3 where id = $1", [paymentId, result, error]);
  }
  return getPayment(owner, paymentId);
}
