/** Runs the MCP server and the example paid API as real processes, with real test wallets. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NwcBackend } from "../src/index";

const { LIVE_NWC_BUYER, LIVE_NWC_SELLER } = process.env;
const PORT = "4817";
const URL = `http://127.0.0.1:${PORT}/fees`;

describe.skipIf(!LIVE_NWC_BUYER || !LIVE_NWC_SELLER)("MCP server", { timeout: 90_000 }, () => {
  const budgetFile = join(mkdtempSync(join(tmpdir(), "zapkit-mcp-")), "budget.json");
  let seller: ChildProcess;
  let client: Client;

  async function connect() {
    const next = new Client({ name: "test", version: "1" });
    await next.connect(
      new StdioClientTransport({
        command: "npx",
        args: ["tsx", "mcp/server.ts"],
        env: {
          ...(process.env as Record<string, string>),
          NWC_URL: LIVE_NWC_BUYER!,
          ZAPKIT_BUDGET_FILE: budgetFile,
          ZAPKIT_MAX_PAYMENT_SATS: "15",
          ZAPKIT_DAILY_LIMIT_SATS: "18",
        },
      }),
    );
    return next;
  }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 80_000 });
    const [{ text }] = result.content as Array<{ text: string }>;
    return { isError: Boolean(result.isError), data: JSON.parse(text) as Record<string, never> };
  }

  beforeAll(async () => {
    const { network } = await new NwcBackend(LIVE_NWC_BUYER!).getInfo();
    if (!network || network === "mainnet") throw new Error("Refusing to run on mainnet");
    seller = spawn("node", ["--import", "tsx", "examples/paid-api.ts"], {
      env: { ...process.env, NWC_URL: LIVE_NWC_SELLER, PORT, L402_ROOT_KEY: randomBytes(32).toString("hex") },
      stdio: "inherit",
    });
    client = await connect();
    await vi.waitFor(() => fetch(URL), { timeout: 15_000, interval: 300 });
  }, 60_000);
  afterAll(async () => {
    seller?.kill();
    await client?.close();
  });

  it("offers no way to change its own limits", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("pay_invoice");
    expect(names.filter((name) => /set|limit/.test(name))).toEqual([]);
  });

  it("pays for a URL and returns live data", async () => {
    const { data, isError } = await tool("fetch_paid_url", { url: URL, maxSats: 10 });
    expect(isError, JSON.stringify(data)).toBe(false);
    expect(JSON.parse(data.body)).toHaveProperty("fastestFee");
    expect(data.paidSats).toBeGreaterThanOrEqual(10);
  });

  it("keeps the daily limit after a restart", async () => {
    await client.close();
    client = await connect();
    const { data, isError } = await tool("fetch_paid_url", { url: URL, maxSats: 10 });
    expect(isError).toBe(true);
    expect(data).toMatchObject({ code: "BUDGET_EXCEEDED" });
  });
});
