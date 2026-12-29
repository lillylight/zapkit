#!/usr/bin/env node
import { homedir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  AgentWallet,
  FileBudgetStore,
  L402DeliveryError,
  createBackendFromEnv,
  decodeInvoice,
  l402Fetch,
  requestLnurlInvoice,
} from "../src/index";

const MAX_RESPONSE_CHARACTERS = 50_000;

function limitFromEnv(name: string, fallback?: number): number | undefined {
  const value = process.env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number of sats`);
  return Number(value);
}

function openWallet(): AgentWallet {
  const agentId = process.env.ZAPKIT_AGENT_ID?.trim() || "mcp-agent";
  if (!/^[\w.-]{1,64}$/.test(agentId)) throw new Error("ZAPKIT_AGENT_ID may only use letters, numbers, dots, - and _");
  const budgetFile = process.env.ZAPKIT_BUDGET_FILE || join(homedir(), ".zapkit", `budget-${agentId}.json`);
  return new AgentWallet({
    agentId,
    backend: createBackendFromEnv(),
    budget: {
      maxPaymentSats: limitFromEnv("ZAPKIT_MAX_PAYMENT_SATS", 1_000),
      dailyLimitSats: limitFromEnv("ZAPKIT_DAILY_LIMIT_SATS", 10_000),
      totalLimitSats: limitFromEnv("ZAPKIT_TOTAL_LIMIT_SATS"),
    },
    budgetStore: new FileBudgetStore(budgetFile),
  });
}

let wallet: AgentWallet;
try {
  wallet = openWallet();
} catch (error) {
  console.error(`ZapKit could not start: ${(error as Error).message}`);
  process.exit(1);
}

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

async function reply(work: () => Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await work(), null, 2) }] };
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    // With the credential the agent can collect what it paid for without paying twice.
    const authorization = error instanceof L402DeliveryError ? { authorization: error.authorization } : {};
    return { content: [{ type: "text", text: JSON.stringify({ error: message, code, ...authorization }) }], isError: true };
  }
}

const server = new McpServer({ name: "zapkit", version: "0.2.0" });
const paymentHash = z.string().regex(/^[0-9a-f]{64}$/i);
const amountSats = z.number().int().positive();

server.registerTool(
  "get_balance",
  { description: "Read the wallet balance in satoshis.", inputSchema: {}, annotations: { readOnlyHint: true } },
  () => reply(() => wallet.getBalance()),
);

server.registerTool(
  "get_budget",
  {
    description: "Read the spending limits and what is left. Only the operator can change them.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  () => reply(() => wallet.getBudget()),
);

server.registerTool(
  "decode_invoice",
  {
    description: "Read the amount, description and expiry of a Lightning invoice without paying it.",
    inputSchema: { bolt11: z.string().min(1) },
    annotations: { readOnlyHint: true },
  },
  ({ bolt11 }) => reply(() => decodeInvoice(bolt11)),
);

server.registerTool(
  "create_invoice",
  {
    description: "Create a Lightning invoice to get paid.",
    inputSchema: { amountSats, memo: z.string().max(500).optional(), expirySeconds: amountSats.max(604_800).optional() },
  },
  (params) => reply(() => wallet.createInvoice(params)),
);

server.registerTool(
  "check_invoice",
  {
    description: "Check whether an invoice you created has been paid.",
    inputSchema: { paymentHash },
    annotations: { readOnlyHint: true },
  },
  (params) => reply(() => wallet.lookupInvoice(params.paymentHash)),
);

server.registerTool(
  "pay_invoice",
  {
    description: "Pay a Lightning invoice within the spending limits. The amount comes from the invoice.",
    inputSchema: { bolt11: z.string().min(1) },
  },
  ({ bolt11 }) => reply(() => wallet.payInvoice(bolt11)),
);

server.registerTool(
  "check_payment",
  {
    description: "Check a payment you sent. Use this before retrying when pay_invoice returned PAYMENT_UNKNOWN.",
    inputSchema: { paymentHash },
    annotations: { readOnlyHint: true },
  },
  (params) => reply(() => wallet.lookupPayment(params.paymentHash)),
);

server.registerTool(
  "pay_address",
  {
    description: "Send sats to a lightning address (name@example.com) or LNURL within the spending limits.",
    inputSchema: { destination: z.string().min(1), amountSats },
  },
  (params) =>
    reply(async () => {
      const { bolt11, description } = await requestLnurlInvoice(params.destination, params.amountSats);
      return { description, ...(await wallet.payInvoice(bolt11)) };
    }),
);

server.registerTool(
  "fetch_paid_url",
  {
    description:
      "Fetch an https URL and, if it asks for an L402 payment of at most maxSats, pay and return the content. " +
      "To collect something already paid for, pass the authorization value from the earlier error.",
    inputSchema: {
      url: z.string().url(),
      maxSats: amountSats,
      method: z.enum(["GET", "POST"]).optional(),
      body: z.string().optional(),
      authorization: z.string().optional(),
    },
  },
  ({ url, maxSats, method, body, authorization }) =>
    reply(async () => {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (authorization) headers.Authorization = authorization;
      const { response, payment } = await l402Fetch({ wallet, url, maxSats, init: { method, body, headers } });
      const text = await response.text();
      return {
        status: response.status,
        paidSats: payment ? payment.amountSats + payment.feeSats : 0,
        paymentHash: payment?.paymentHash,
        body: text.slice(0, MAX_RESPONSE_CHARACTERS),
        truncated: text.length > MAX_RESPONSE_CHARACTERS || undefined,
      };
    }),
);

await server.connect(new StdioServerTransport());
