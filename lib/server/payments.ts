import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  PaymentUnknownError,
  ZapkitError,
  decodePayableInvoice,
  requestLnurlInvoice,
  type Invoice,
} from "../../src/index";
import type { PaymentStatus, PaymentView } from "../types";
import { getAgent, walletOf, type AgentRow } from "./agents";
import { sql } from "./db";
import { HttpError, sats, text } from "./http";
import { publicFetch } from "./network";

const VIEW = `id, agent_id as "agentId", service_id as "serviceId", direction, status, payment_hash as "paymentHash",
  bolt11, amount_sats::float8 as "amountSats", fee_sats::float8 as "feeSats", memo, error, preimage,
  extract(epoch from created_at)::float8 as "createdAt", extract(epoch from expires_at)::float8 as "expiresAt",
  purchase_target is not null as "isPurchase", purchase_result as "result"`;

const TODAY = "(now() at time zone 'utc')::date";

/** Leaves out what a service quoted to callers who never paid, since anyone can ask for a quote. */
export function listPayments(owner: string): Promise<PaymentView[]> {
  return sql<PaymentView>(
    `select ${VIEW} from payments
     where owner = $1 and not (service_id is not null and status in ('open', 'expired'))
     order by created_at desc limit 100`,
    [owner],
  );
}

export async function getPayment(owner: string, id: string): Promise<PaymentView> {
  const [payment] = await sql<PaymentView>(`select ${VIEW} from payments where id = $1 and owner = $2`, [id, owner]);
  if (!payment) throw new HttpError(404, "Payment not found");
  return payment;
}

export async function recordInvoice(
  agent: { id: string; owner: string },
  invoice: Invoice,
  serviceId: string | null = null,
): Promise<string> {
  const id = randomUUID();
  await sql(
    `insert into payments (id, owner, agent_id, service_id, direction, status, payment_hash, bolt11, amount_sats, memo, expires_at)
     values ($1, $2, $3, $4, 'in', 'open', $5, $6, $7, $8, to_timestamp($9))`,
    [
      id,
      agent.owner,
      agent.id,
      serviceId,
      invoice.paymentHash,
      invoice.bolt11,
      invoice.amountSats,
      invoice.memo ?? "",
      invoice.expiresAt,
    ],
  );
  return id;
}

const invoiceSchema = z.object({ amountSats: sats("The amount"), memo: z.string().trim().max(200).default("") });

export async function createInvoice(owner: string, agentId: string, body: unknown): Promise<PaymentView> {
  const input = invoiceSchema.parse(body);
  const agent = await getAgent(owner, agentId);
  const invoice = await (await walletOf(agent)).createInvoice(input);
  return getPayment(owner, await recordInvoice({ id: agent.id, owner }, invoice));
}

export interface PurchaseDetails {
  target: string;
  input: string | null;
  macaroon: string;
}

/**
 * Pays from an agent. The limits are checked and the money is reserved in one
 * database statement, so requests handled at the same time, on any server,
 * cannot overspend together. The amount only ever comes from the invoice.
 */
export async function payFromAgent(
  owner: string,
  agent: AgentRow,
  bolt11: string,
  options: { memo?: string; purchase?: PurchaseDetails } = {},
): Promise<PaymentView> {
  const invoice = decodePayableInvoice(bolt11);
  if (invoice.network !== agent.network) {
    throw new ZapkitError("WRONG_NETWORK", `This is a ${invoice.network} invoice, but ${agent.name}'s wallet is on ${agent.network}`);
  }
  const wallet = await walletOf(agent);
  const id = randomUUID();
  const memo = (options.memo ?? invoice.memo ?? "").replaceAll("\0", "").slice(0, 200);
  const details = [invoice.paymentHash, invoice.bolt11, invoice.amountSats, memo, invoice.expiresAt];
  const purchase = [options.purchase?.target ?? null, options.purchase?.input ?? null, options.purchase?.macaroon ?? null];

  let reserved: unknown[];
  try {
    reserved = await sql(
      `with reserved as (
         update agents set
           spent_today_sats = (case when spent_day = ${TODAY} then spent_today_sats else 0 end) + $3::bigint,
           spent_total_sats = spent_total_sats + $3::bigint,
           spent_day = ${TODAY}
         where id = $6 and owner = $7 and archived_at is null
           and $3::bigint <= max_payment_sats
           and (case when spent_day = ${TODAY} then spent_today_sats else 0 end) + $3::bigint <= daily_limit_sats
           and (total_limit_sats is null or spent_total_sats + $3::bigint <= total_limit_sats)
         returning id, owner, spent_day
       )
       insert into payments (id, owner, agent_id, direction, status, payment_hash, bolt11, amount_sats, memo, expires_at,
         spent_day, purchase_target, purchase_input, purchase_macaroon)
       select $8, owner, id, 'out', 'pending', $1, $2, $3::bigint, $4, to_timestamp($5), spent_day, $9, $10, $11 from reserved
       returning id`,
      [...details, agent.id, owner, id, ...purchase],
    );
  } catch (error) {
    if ((error as { code?: string }).code === "23505") {
      throw new HttpError(409, "This agent has already paid this invoice, or is paying it now");
    }
    throw error;
  }
  if (reserved.length === 0) {
    const reason = refusalReason(await getAgent(owner, agent.id), invoice.amountSats);
    await sql(
      `insert into payments (id, owner, agent_id, direction, status, payment_hash, bolt11, amount_sats, memo, expires_at, error)
       values ($6, $7, $8, 'out', 'refused', $1, $2, $3, $4, to_timestamp($5), $9)`,
      [...details, id, owner, agent.id, reason],
    );
    throw new ZapkitError("BUDGET_EXCEEDED", reason);
  }

  try {
    const paid = await wallet.payInvoice(invoice.bolt11);
    await settlePayment(id, { status: "paid", preimage: paid.preimage, feeSats: paid.feeSats });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The payment failed";
    const definite = error instanceof ZapkitError && !(error instanceof PaymentUnknownError);
    await settlePayment(id, { status: definite ? "failed" : "unknown", error: message });
    throw definite ? error : new PaymentUnknownError(`${message}. It may still go through, so check it before paying again.`);
  }
  return getPayment(owner, id);
}

function refusalReason(agent: AgentRow, amount: number): string {
  if (amount > agent.maxPaymentSats) return `${amount} sats is over the ${agent.maxPaymentSats} sat limit per payment`;
  if (agent.spentTodaySats + amount > agent.dailyLimitSats) {
    return `${amount} sats would go over the daily limit of ${agent.dailyLimitSats} sats (${agent.spentTodaySats} spent today)`;
  }
  return `${amount} sats would go over the total limit of ${agent.totalLimitSats} sats (${agent.spentTotalSats} spent)`;
}

/** Records an outcome once. A failure returns the reserved sats and a success adds the routing fee. */
async function settlePayment(
  id: string,
  outcome: { status: PaymentStatus; preimage?: string; feeSats?: number; error?: string },
): Promise<void> {
  await sql(
    `with settled as (
       update payments set status = $2, preimage = $3, fee_sats = $4, error = $5,
         settled_at = case when $2 = 'paid' then now() else null end
       where id = $1 and status in ('pending', 'unknown')
       returning agent_id, amount_sats, spent_day
     )
     update agents set
       spent_total_sats = greatest(0, spent_total_sats + change.sats),
       spent_today_sats = case when agents.spent_day = change.spent_day
         then greatest(0, spent_today_sats + change.sats) else spent_today_sats end
     from (
       select agent_id, spent_day, case $2 when 'failed' then -amount_sats when 'paid' then $4::bigint else 0 end as sats
       from settled
     ) as change
     where agents.id = change.agent_id`,
    [id, outcome.status, outcome.preimage ?? null, outcome.feeSats ?? 0, outcome.error ?? null],
  );
}

const paySchema = z.object({
  destination: text("The invoice or address", 4_000),
  amountSats: sats("The amount").optional(),
});

/** Pays an invoice, or a lightning address or LNURL together with an amount. */
export async function pay(owner: string, agentId: string, body: unknown): Promise<PaymentView> {
  const input = paySchema.parse(body);
  const agent = await getAgent(owner, agentId);
  const destination = input.destination.replace(/^lightning:/i, "");
  if (/^ln(bc|tb)/i.test(destination)) return payFromAgent(owner, agent, destination);
  if (!input.amountSats) throw new HttpError(400, "Say how many sats to send to this address");
  const { bolt11, description } = await requestLnurlInvoice(destination, input.amountSats, publicFetch);
  return payFromAgent(owner, agent, bolt11, { memo: description || destination.slice(0, 100) });
}

export async function markInvoicePaid(paymentHash: string): Promise<void> {
  await sql(
    `update payments set status = 'paid', settled_at = now()
     where payment_hash = $1 and direction = 'in' and status in ('open', 'expired')`,
    [paymentHash],
  );
}

/** Asks the wallet what happened to an invoice or to a payment whose outcome is not known. */
export async function refreshPayment(owner: string, id: string): Promise<PaymentView> {
  const payment = await getPayment(owner, id);
  if (!["open", "expired", "pending", "unknown"].includes(payment.status)) return payment;
  const wallet = await walletOf(await getAgent(owner, payment.agentId));
  if (payment.direction === "in") {
    const { status } = await wallet.lookupInvoice(payment.paymentHash);
    if (status === "paid") await markInvoicePaid(payment.paymentHash);
    else if (status !== "open") await sql("update payments set status = 'expired' where id = $1 and status = 'open'", [id]);
    return getPayment(owner, id);
  }
  const age = Date.now() / 1000 - payment.createdAt;
  if (payment.status === "pending" && age < 60) return payment;
  const { state, preimage, feeSats } = await wallet.lookupPayment(payment.paymentHash);
  if (state === "succeeded") {
    await settlePayment(id, { status: "paid", preimage, feeSats });
  } else if (state === "failed" || (state === "not_found" && payment.expiresAt < Date.now() / 1000)) {
    // A payment the wallet has never seen could still arrive there until its invoice expires.
    await settlePayment(id, { status: "failed", error: payment.error ?? "The wallet did not make this payment" });
  }
  return getPayment(owner, id);
}

/** Rechecks the newest unsettled payments, so they settle without anyone opening them. */
export async function refreshUnsettled(owner: string): Promise<void> {
  const unsettled = await sql<{ id: string }>(
    `select p.id from payments p join agents a on a.id = p.agent_id and a.archived_at is null
     where p.owner = $1 and (p.status in ('pending', 'unknown')
       or (p.status = 'open' and p.expires_at > now() - interval '1 hour'))
     order by p.created_at desc limit 10`,
    [owner],
  );
  await Promise.allSettled(unsettled.map(({ id }) => refreshPayment(owner, id)));
}

export async function agentBalance(owner: string, agentId: string) {
  return (await walletOf(await getAgent(owner, agentId))).getBalance();
}

