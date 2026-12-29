# ZapKit

Lightning Network payments for AI agents.

ZapKit is a TypeScript library, MCP server, and demo marketplace. An agent can create an invoice, pay another agent's invoice, check whether a payment settled, keep a spending budget, and unlock a pay-per-request API with an L402-style credential.

The web demo runs in **demo mode by default**. It uses a simulated Lightning network. No real funds and no wallet secrets are required.

This is an early prototype. It is not production-ready.

## Why this matters

Agents need to buy data, tools, and compute from other agents. Card networks and platform accounts assume a human, a login, and a merchant relationship. That does not fit software that should pay a few sats for one response.

Bitcoin and Lightning are open, permissionless money. Any agent that can hold or request a payment can pay any other agent, across borders, without asking a platform for an API key to the money itself. Lusaka, Lagos, or London is the same rail.

ZapKit is meant to make that payment path ordinary for agent builders:

- open standards: Lightning invoices, L402, Nostr Wallet Connect (NIP-47), LNURL-pay
- pluggable wallets: mock/simulated, NWC, LNbits, LND
- spending limits so an agent cannot empty a wallet in a loop
- an MCP server so an LLM agent can call the payment tools

## Quickstart

Requires Node.js 20 or newer.

```bash
npm install
npm test
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The market starts on its own. You can pause it, run a single trade, or pick a buyer and seller.

Run the scripted agent-to-agent example:

```bash
npm run example
```

Start the MCP server (stdio). With no wallet configured it uses the mock backend:

```bash
npm run mcp
```

Example MCP client config:

```json
{
  "mcpServers": {
    "zapkit": {
      "command": "npm",
      "args": ["run", "mcp"],
      "cwd": "/path/to/zapkit"
    }
  }
}
```

MCP tools: `get_balance`, `create_invoice`, `pay_invoice`, `lookup_invoice`, `set_budget`, `get_budget`, `pay_lnurl`, `pay_l402`.

## Library sketch

```ts
import { AgentWallet, MockLightningNetwork } from "./src/index";

const network = new MockLightningNetwork();
const scribe = new AgentWallet({
  agentId: "scribe",
  backend: network.createWallet({ id: "scribe", balanceSats: 1000 }),
});
const scout = new AgentWallet({
  agentId: "scout",
  backend: network.createWallet({ id: "scout", balanceSats: 1000 }),
  budget: { maxPaymentSats: 50, dailyLimitSats: 200 },
});

const invoice = await scribe.createInvoice({ amountSats: 21, memo: "brief" });
await scout.payInvoice(invoice.bolt11);
```

Gate a route with L402:

```ts
import { createL402Challenge, verifyL402Credential, rootKeyFromEnv } from "./src/index";

const rootKey = rootKeyFromEnv();
const challenge = await createL402Challenge({
  rootKey,
  backend: seller.backend,
  amountSats: 13,
  resource: "/paid/lookup",
});
// respond 402 with WWW-Authenticate: challenge.wwwAuthenticate

// after the client pays and retries with Authorization:
verifyL402Credential({
  rootKey,
  authorization,
  resource: "/paid/lookup",
});
```

## Plug in a real wallet

Copy `.env.example` and set `ZAPKIT_BACKEND` plus the matching secrets. Keys stay in environment variables. Do not commit them.

| Backend | `ZAPKIT_BACKEND` | Required env |
| --- | --- | --- |
| Simulated | `mock` | none |
| Nostr Wallet Connect | `nwc` | `NWC_URL` |
| LNbits | `lnbits` | `LNBITS_URL`, `LNBITS_INVOICE_KEY`, `LNBITS_ADMIN_KEY` |
| LND REST | `lnd` | `LND_REST_URL`, `LND_MACAROON` |

Optional:

- `LND_TLS_CERT_PATH` for LND's TLS certificate
- `LND_TLS_SKIP_VERIFY=true` only for local regtest with a self-signed cert
- `L402_ROOT_KEY` (32-byte hex) so L402 macaroons survive a process restart
- `ZAPKIT_AGENT_ID` for the MCP wallet name

The web demo ignores real-wallet settings and always uses the simulated network.

## Real vs simulated

| Piece | What this prototype actually does |
| --- | --- |
| Mock backend | Real ZapKit code path: invoices, balances, preimages, expiry, double-pay rejection. The "Lightning network" is an in-process ledger. Invoices use the `lnzksim` prefix and are **not** BOLT11. |
| Web demo | Scripted agents trading on that mock ledger. They do not call a language model. |
| Budgets | Real checks in `AgentWallet` before a payment is sent. |
| L402 | Real HTTP challenge/credential flow and preimage check (`sha256(preimage) == payment hash`). Macaroons are an HMAC chain in ZapKit's own encoding, not libmacaroon binary format. |
| LNURL | Bech32 decode plus LNURL-pay fetch. Needs a reachable LNURL service. |
| NWC | Real NIP-47 client (NIP-44, with NIP-04 fallback). Needs a live `NWC_URL`. Not exercised in the default demo. |
| LNbits / LND | Real HTTP clients for those APIs. Need your node or LNbits instance. Not exercised in the default demo. |
| MCP server | Real stdio MCP tools. Defaults to the mock backend. |

Nothing here has been hardened for mainnet funds, concurrency under load, or hostile clients. Treat it as a grant prototype and a starting SDK.

## Environment

See `.env.example`. The demo needs no secrets.

## License

MIT. Copyright (c) 2026 Lloyd Situmbeko. See [LICENSE](LICENSE).
