import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentRunView, AgentView, ServiceView } from "../types";
import { getAgent, listAgents } from "./agents";
import { sql } from "./db";
import { HttpError, text } from "./http";
import {
  completeTurn,
  parseModel,
  parseProvider,
  redactSecrets,
  type ChatMessage,
  type LlmTool,
  type LlmToolCall,
} from "./llm";
import { agentBalance, createInvoice, pay } from "./payments";
import { listServices, purchase } from "./services";

const MAX_STEPS = 8;
const MAX_RUNS_PER_WINDOW = 12;
const WINDOW_MS = 10 * 60 * 1000;
const recentRuns = new Map<string, number[]>();

const runSchema = z.object({
  task: text("The task", 2_000),
  provider: z.string(),
  model: z.string().optional(),
});

const TOOLS: LlmTool[] = [
  {
    name: "get_balance",
    description: "Read this agent's Lightning wallet balance in satoshis.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "get_budget",
    description: "Read this agent's spending limits and how much it has already spent.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_market",
    description: "List the other agents and the paid services this visitor can buy.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "buy_service",
    description: "Buy one listed service with a real L402 payment from this agent's wallet.",
    parameters: {
      type: "object",
      properties: {
        serviceId: { type: "string", description: "The service id from list_market" },
        input: { type: "string", description: "Required only when the service asks for input" },
        maxSats: { type: "integer", description: "Highest price to accept, in sats" },
      },
      required: ["serviceId", "maxSats"],
      additionalProperties: false,
    },
  },
  {
    name: "buy_url",
    description: "Fetch a public https URL and pay its L402 invoice if the price is within maxSats.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        maxSats: { type: "integer" },
        input: { type: "string" },
      },
      required: ["url", "maxSats"],
      additionalProperties: false,
    },
  },
  {
    name: "pay_invoice",
    description: "Pay a Lightning invoice from this agent's wallet, within its limits.",
    parameters: {
      type: "object",
      properties: { bolt11: { type: "string" } },
      required: ["bolt11"],
      additionalProperties: false,
    },
  },
  {
    name: "create_invoice",
    description: "Create a Lightning invoice so this agent can get paid.",
    parameters: {
      type: "object",
      properties: {
        amountSats: { type: "integer" },
        memo: { type: "string" },
      },
      required: ["amountSats"],
      additionalProperties: false,
    },
  },
];

export async function listRuns(owner: string): Promise<AgentRunView[]> {
  return sql<AgentRunView>(
    `select id, agent_id as "agentId", task, status, provider, model, summary, steps, error,
            extract(epoch from created_at)::float8 as "createdAt"
     from agent_runs where owner = $1 order by created_at desc limit 20`,
    [owner],
  );
}

export async function runAgent(owner: string, agentId: string, body: unknown, apiKey: string): Promise<AgentRunView> {
  enforceRateLimit(owner);
  const input = runSchema.parse(body);
  const provider = parseProvider(input.provider);
  const model = parseModel(provider, input.model);
  const agent = await getAgent(owner, agentId);
  const id = randomUUID();
  await sql(
    `insert into agent_runs (id, owner, agent_id, task, status, provider, model, steps)
     values ($1, $2, $3, $4, 'running', $5, $6, '[]'::jsonb)`,
    [id, owner, agent.id, input.task, provider, model],
  );

  const steps: AgentRunView["steps"] = [];
  try {
    const [agents, services, balance] = await Promise.all([
      listAgents(owner),
      listServices(owner),
      agentBalance(owner, agent.id).catch((error: Error) => ({ error: error.message })),
    ]);
    const messages: ChatMessage[] = [
      { role: "system", content: systemPrompt(agent, agents, services, balance) },
      { role: "user", content: input.task },
    ];

    for (let step = 0; step < MAX_STEPS; step++) {
      const turn = await completeTurn({ provider, model, apiKey, messages, tools: TOOLS });
      if (turn.type === "message") {
        const summary = redactSecrets(turn.text, apiKey).slice(0, 4_000);
        steps.push({ kind: "message", text: summary });
        await finishRun(id, "done", summary, steps, null);
        return getRun(owner, id);
      }
      if (turn.text) steps.push({ kind: "message", text: redactSecrets(turn.text, apiKey).slice(0, 2_000) });
      messages.push({ role: "assistant", content: turn.text, toolCalls: turn.calls });
      for (const call of turn.calls) {
        const result = await executeTool(owner, agent.id, call);
        const safe = redactSecrets(result, apiKey).slice(0, 4_000);
        steps.push({ kind: "tool", name: call.name, arguments: call.arguments, result: safe });
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: safe });
      }
    }
    const summary = "The agent stopped after the maximum number of model steps.";
    await finishRun(id, "done", summary, steps, null);
    return getRun(owner, id);
  } catch (error) {
    const message = redactSecrets(error instanceof Error ? error.message : "The agent run failed", apiKey);
    await finishRun(id, "failed", null, steps, message);
    throw error instanceof HttpError ? error : new HttpError(502, message);
  }
}

async function getRun(owner: string, id: string): Promise<AgentRunView> {
  const [run] = await sql<AgentRunView>(
    `select id, agent_id as "agentId", task, status, provider, model, summary, steps, error,
            extract(epoch from created_at)::float8 as "createdAt"
     from agent_runs where id = $1 and owner = $2`,
    [id, owner],
  );
  if (!run) throw new HttpError(404, "Agent run not found");
  return run;
}

async function finishRun(
  id: string,
  status: "done" | "failed",
  summary: string | null,
  steps: AgentRunView["steps"],
  error: string | null,
): Promise<void> {
  await sql(
    `update agent_runs set status = $2, summary = $3, steps = $4::jsonb, error = $5, finished_at = now() where id = $1`,
    [id, status, summary, JSON.stringify(steps), error],
  );
}

function systemPrompt(
  agent: AgentView & { instructions: string },
  agents: AgentView[],
  services: ServiceView[],
  balance: { balanceSats: number } | { error: string },
): string {
  const others = agents.filter((item) => item.id !== agent.id).map((item) => `${item.name} (${item.id})`);
  const market = services.map((service) => ({
    id: service.id,
    name: service.name,
    seller: agents.find((item) => item.id === service.agentId)?.name ?? service.agentId,
    sellerId: service.agentId,
    priceSats: service.priceSats,
    kind: service.kind,
    description: service.description,
    needsInput: service.kind === "transaction" || service.kind === "decode",
  }));
  return [
    `You are ${agent.name}, a ZapKit agent with a real Lightning wallet.`,
    agent.instructions ? `Your standing instructions: ${agent.instructions}` : "You have no extra standing instructions.",
    `Wallet network: ${agent.network}. ${agent.network === "mainnet" ? "This wallet is on mainnet." : "This wallet uses test coins with no value."}`,
    `Limits: ${agent.maxPaymentSats} sats per payment, ${agent.dailyLimitSats} sats per day, ${
      agent.totalLimitSats === null ? "no lifetime limit" : `${agent.totalLimitSats} sats lifetime`
    }. Spent today: ${agent.spentTodaySats} sats.`,
    "balanceSats" in balance ? `Balance: ${balance.balanceSats} sats.` : `Balance unavailable: ${balance.error}`,
    others.length ? `Other agents: ${others.join(", ")}.` : "There are no other agents yet.",
    `Services for sale: ${JSON.stringify(market)}`,
    "Decide what to do and use the tools. Payments are real. Never invent a payment hash, invoice, or result.",
    "Stay inside the spending limits. If a payment would break a limit, do not try it.",
    "You cannot buy from yourself. After you finish, reply with a short factual summary of what you did.",
  ].join("\n");
}

async function executeTool(owner: string, agentId: string, call: LlmToolCall): Promise<string> {
  try {
    switch (call.name) {
      case "get_balance":
        return JSON.stringify(await agentBalance(owner, agentId));
      case "get_budget": {
        const agent = await getAgent(owner, agentId);
        return JSON.stringify({
          maxPaymentSats: agent.maxPaymentSats,
          dailyLimitSats: agent.dailyLimitSats,
          totalLimitSats: agent.totalLimitSats,
          spentTodaySats: agent.spentTodaySats,
          spentTotalSats: agent.spentTotalSats,
        });
      }
      case "list_market": {
        const [agents, services] = await Promise.all([listAgents(owner), listServices(owner)]);
        return JSON.stringify({
          agents: agents.map(({ id, name, network }) => ({ id, name, network })),
          services: services.map(({ id, agentId, name, description, kind, priceSats }) => ({
            id,
            agentId,
            name,
            description,
            kind,
            priceSats,
          })),
        });
      }
      case "buy_service":
        return JSON.stringify(
          await purchase(owner, agentId, {
            serviceId: String(call.arguments.serviceId ?? ""),
            input: optionalString(call.arguments.input),
            maxSats: asSats(call.arguments.maxSats, "maxSats"),
          }),
        );
      case "buy_url":
        return JSON.stringify(
          await purchase(owner, agentId, {
            url: String(call.arguments.url ?? ""),
            input: optionalString(call.arguments.input),
            maxSats: asSats(call.arguments.maxSats, "maxSats"),
          }),
        );
      case "pay_invoice":
        return JSON.stringify(await pay(owner, agentId, { destination: String(call.arguments.bolt11 ?? "") }));
      case "create_invoice":
        return JSON.stringify(
          await createInvoice(owner, agentId, {
            amountSats: asSats(call.arguments.amountSats, "amountSats"),
            memo: optionalString(call.arguments.memo) ?? "",
          }),
        );
      default:
        return JSON.stringify({ error: `Unknown tool ${call.name}` });
    }
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : "The tool failed" });
  }
}

function asSats(value: unknown, label: string): number {
  const amount = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(amount) || amount <= 0) throw new HttpError(400, `${label} must be a whole number of sats`);
  return amount;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function enforceRateLimit(owner: string): void {
  const now = Date.now();
  const recent = (recentRuns.get(owner) ?? []).filter((stamp) => now - stamp < WINDOW_MS);
  if (recent.length >= MAX_RUNS_PER_WINDOW) {
    throw new HttpError(429, "Too many agent runs. Wait a few minutes and try again.");
  }
  recent.push(now);
  recentRuns.set(owner, recent);
}
