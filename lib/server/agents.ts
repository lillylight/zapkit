import { randomUUID } from "node:crypto";
import { z } from "zod";
import { NwcBackend, WalletError, decodeInvoice, type Network } from "../../src/index";
import type { AgentView } from "../types";
import { sql } from "./db";
import { HttpError, sats, text } from "./http";
import { decryptConnection, encryptConnection } from "./keys";
import { walletWebSocket } from "./network";

/** Leaves room to record the outcome before the 60 second limit of a request. */
const PAY_TIMEOUT_MS = 35_000;

const limits = {
  maxPaymentSats: sats("The limit per payment"),
  dailyLimitSats: sats("The daily limit"),
  totalLimitSats: sats("The total limit").nullable(),
};
const connection = text("The wallet connection", 2_000);
const instructions = z.string().trim().max(2_000).default("");
const createSchema = z.object({
  name: text("The name", 60),
  walletConnection: connection,
  instructions,
  ...limits,
});
const updateSchema = z
  .object({
    name: text("The name", 60),
    walletConnection: connection,
    instructions: z.string().trim().max(2_000),
    ...limits,
  })
  .partial();

export type AgentRow = AgentView & { walletConnection: string };

const VIEW = `id, name, instructions, network, wallet_alias as "walletAlias",
  max_payment_sats::float8 as "maxPaymentSats", daily_limit_sats::float8 as "dailyLimitSats",
  total_limit_sats::float8 as "totalLimitSats",
  (case when spent_day = (now() at time zone 'utc')::date then spent_today_sats else 0 end)::float8 as "spentTodaySats",
  spent_total_sats::float8 as "spentTotalSats", extract(epoch from created_at)::float8 as "createdAt"`;

export function listAgents(owner: string): Promise<AgentView[]> {
  return sql<AgentView>(`select ${VIEW} from agents where owner = $1 and archived_at is null order by created_at`, [owner]);
}

export async function getAgent(owner: string, id: string): Promise<AgentRow> {
  const [agent] = await sql<AgentRow>(
    `select ${VIEW}, wallet_connection as "walletConnection" from agents
     where id = $1 and owner = $2 and archived_at is null`,
    [id, owner],
  );
  if (!agent) throw new HttpError(404, "Agent not found");
  return agent;
}

export async function walletOf(agent: Pick<AgentRow, "id" | "walletConnection">): Promise<NwcBackend> {
  return openWallet(await decryptConnection(agent.id, agent.walletConnection));
}

const openWallet = (url: string) => new NwcBackend(url, { webSocket: walletWebSocket(), payTimeoutMs: PAY_TIMEOUT_MS });

/** Talks to the wallet before anything is saved, so a stored connection is one that worked. */
async function checkWallet(url: string): Promise<{ network: Network; alias: string | null }> {
  const wallet = openWallet(url);
  const info = await wallet.getInfo();
  const missing = ["make_invoice", "lookup_invoice", "pay_invoice", "get_balance"].filter(
    (method) => info.methods.length > 0 && !info.methods.includes(method),
  );
  if (missing.length > 0) {
    throw new WalletError(`This connection is not allowed to: ${missing.join(", ")}. Create one with those permissions.`);
  }
  // Some wallets do not say which network they use, but an invoice always does.
  const network =
    info.network ?? decodeInvoice((await wallet.createInvoice({ amountSats: 1, expirySeconds: 60 })).bolt11).network;
  return { network, alias: info.alias?.slice(0, 60) || null };
}

export async function createAgent(owner: string, body: unknown): Promise<{ id: string }> {
  const input = createSchema.parse(body);
  const [{ count }] = await sql<{ count: number }>(
    "select count(*)::int as count from agents where owner = $1 and archived_at is null",
    [owner],
  );
  if (count >= 50) throw new HttpError(400, "You can have up to 50 agents");
  const wallet = await checkWallet(input.walletConnection);
  const id = randomUUID();
  await sql(
    `insert into agents (id, owner, name, instructions, network, wallet_alias, wallet_connection,
       max_payment_sats, daily_limit_sats, total_limit_sats)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      owner,
      input.name,
      input.instructions,
      wallet.network,
      wallet.alias,
      await encryptConnection(id, input.walletConnection),
      input.maxPaymentSats,
      input.dailyLimitSats,
      input.totalLimitSats,
    ],
  );
  return { id };
}

export async function updateAgent(owner: string, id: string, body: unknown): Promise<void> {
  const input = updateSchema.parse(body);
  await getAgent(owner, id);
  const wallet = input.walletConnection ? await checkWallet(input.walletConnection) : undefined;
  await sql(
    `update agents set
       name = coalesce($3, name),
       instructions = coalesce($4, instructions),
       max_payment_sats = coalesce($5, max_payment_sats),
       daily_limit_sats = coalesce($6, daily_limit_sats),
       total_limit_sats = case when $7 then $8 else total_limit_sats end,
       wallet_connection = coalesce($9, wallet_connection),
       network = coalesce($10, network),
       wallet_alias = case when $9::text is null then wallet_alias else $11 end
     where id = $1 and owner = $2`,
    [
      id,
      owner,
      input.name ?? null,
      input.instructions ?? null,
      input.maxPaymentSats ?? null,
      input.dailyLimitSats ?? null,
      input.totalLimitSats !== undefined,
      input.totalLimitSats ?? null,
      input.walletConnection ? await encryptConnection(id, input.walletConnection) : null,
      wallet?.network ?? null,
      wallet?.alias ?? null,
    ],
  );
}

/** Keeps the payment history but erases the wallet connection. */
export async function archiveAgent(owner: string, id: string): Promise<void> {
  await getAgent(owner, id);
  const [{ count }] = await sql<{ count: number }>(
    "select count(*)::int as count from payments where agent_id = $1 and status in ('pending', 'unknown')",
    [id],
  );
  if (count > 0) throw new HttpError(409, "A payment from this agent has not been confirmed yet. Check it first.");
  await sql("update services set archived_at = now() where agent_id = $1 and archived_at is null", [id]);
  await sql("update agents set archived_at = now(), wallet_connection = '' where id = $1 and owner = $2", [id, owner]);
}
