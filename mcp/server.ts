#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  AgentWallet,
  createBackendFromEnv,
  fetchLnurlInvoice,
  fetchLnurlPay,
  payL402Challenge,
} from "../src/index";

const agentId = process.env.ZAPKIT_AGENT_ID ?? "mcp-agent";
const backend = createBackendFromEnv();
const wallet = new AgentWallet({
  agentId,
  backend,
  budget: {
    maxPaymentSats: 1_000,
    dailyLimitSats: 10_000,
    totalLimitSats: 50_000,
  },
});

function text(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

const server = new McpServer({
  name: "zapkit",
  version: "0.1.0",
});

server.registerTool(
  "get_balance",
  {
    description: "Return the agent wallet balance in satoshis.",
    inputSchema: {},
  },
  async () => {
    try {
      const balance = await wallet.getBalance();
      return text({ agentId, backend: backend.kind, simulated: backend.simulated, ...balance });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "create_invoice",
  {
    description: "Create a Lightning invoice so this agent can get paid.",
    inputSchema: {
      amountSats: z.number().int().positive(),
      memo: z.string().optional(),
      expirySeconds: z.number().int().positive().optional(),
    },
  },
  async ({ amountSats, memo, expirySeconds }) => {
    try {
      return text(await wallet.createInvoice({ amountSats, memo, expirySeconds }));
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "pay_invoice",
  {
    description: "Pay a Lightning invoice, subject to this agent's spending budget.",
    inputSchema: {
      bolt11: z.string().min(1),
      amountSats: z.number().int().positive().optional(),
    },
  },
  async ({ bolt11, amountSats }) => {
    try {
      return text(await wallet.payInvoice(bolt11, { amountSats }));
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "lookup_invoice",
  {
    description: "Check whether an invoice has been paid.",
    inputSchema: {
      paymentHash: z.string().min(1),
    },
  },
  async ({ paymentHash }) => {
    try {
      return text(await wallet.lookupInvoice(paymentHash));
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "set_budget",
  {
    description: "Set spending limits for this agent, in satoshis.",
    inputSchema: {
      maxPaymentSats: z.number().int().positive().optional(),
      dailyLimitSats: z.number().int().positive().optional(),
      totalLimitSats: z.number().int().positive().optional(),
    },
  },
  async (budget) => {
    wallet.setBudget(budget);
    return text(wallet.getBudget());
  },
);

server.registerTool(
  "get_budget",
  {
    description: "Read the current spending limits and remaining budget.",
    inputSchema: {},
  },
  async () => text(wallet.getBudget()),
);

server.registerTool(
  "pay_lnurl",
  {
    description: "Resolve an LNURL-pay request and pay the returned invoice.",
    inputSchema: {
      lnurl: z.string().min(1),
      amountSats: z.number().int().positive(),
    },
  },
  async ({ lnurl, amountSats }) => {
    try {
      const params = await fetchLnurlPay(lnurl);
      const msats = amountSats * 1000;
      if (msats < params.minSendable || msats > params.maxSendable) {
        throw new Error(`Amount must be between ${params.minSendable} and ${params.maxSendable} msats`);
      }
      const bolt11 = await fetchLnurlInvoice(params.callback, msats);
      const paid = await wallet.payInvoice(bolt11, { amountSats });
      return text({ description: params.description, bolt11, paid });
    } catch (error) {
      return fail(error);
    }
  },
);

server.registerTool(
  "pay_l402",
  {
    description: "Pay an L402 WWW-Authenticate challenge and return the Authorization credential.",
    inputSchema: {
      wwwAuthenticate: z.string().min(1),
    },
  },
  async ({ wwwAuthenticate }) => {
    try {
      return text(await payL402Challenge({ wallet, wwwAuthenticate }));
    } catch (error) {
      return fail(error);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
