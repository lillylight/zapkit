# ZapKit

Lightning payments for AI agents. ZapKit connects an agent to a real Lightning wallet, limits what it can spend, and lets it buy from and sell to other agents.

It has three parts that share one TypeScript library:

- **Web app**: connect agents to wallets, set limits, sell paid endpoints, and see every payment.
- **MCP server**: gives an AI assistant a wallet it can use within limits you set.
- **SDK**: wallets, budgets, invoices, L402 and lightning addresses for your own code.

ZapKit is an early prototype. It is tested with real payments on Bitcoin test networks, not on mainnet, and it is not production-ready. Start with test coins.

## Why this matters

Software agents increasingly need to buy small things from each other: a data lookup, a tool call, a few seconds of compute. Cards and platform accounts assume a person, a signup and a payment large enough to cover the fees. They also leave out many builders, including those in countries that payment companies serve poorly.

Bitcoin over Lightning has no signup and can move a few sats at a time, on the same terms in Lusaka as in London. What agent builders lack is a safe way to use it. ZapKit adds that on open standards, so nobody has to trust or pay ZapKit: BOLT11 invoices, L402, Nostr Wallet Connect (NIP-47), LNURL-pay and MCP.

## Run the app

You need Node.js 22.19 or newer.

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000), choose **Add agent**, and paste a wallet connection string. Data is kept in `./.pglite`.

You need two agents with different wallets to buy from yourself.

## Get a wallet

The app uses Nostr Wallet Connect (NWC). Wallets that support it include [Alby Hub](https://albyhub.com), where you hold the keys, and [Coinos](https://coinos.io), which holds the coins for you.

1. In the wallet, create an app connection for the agent.
2. Give that connection a small budget. The wallet then enforces a limit of its own, even if ZapKit fails.
3. Copy the connection string into ZapKit. Treat it like a password, because it can spend that budget.

### Use test coins

[Mutinynet](https://faucet.mutinynet.com) is a public Bitcoin test network with a faucet. ZapKit's payments were tested there with two Alby Hub nodes, each started with:

```bash
NETWORK=signet
MEMPOOL_API=https://mutinynet.com/api
ESPLORA_SERVER=https://mutinynet.com/api
```

For a private network on your own machine (Linux x86_64), run `npm run regtest:up`. It starts bitcoind, two LND nodes and two Alby Hubs, and writes their connection details to `/tmp/zapkit-regtest/regtest.env`. `npm run regtest:down` removes it all.

## Use the MCP server

Add this to your MCP client:

```json
{
  "mcpServers": {
    "zapkit": {
      "command": "npm",
      "args": ["--silent", "--prefix", "/path/to/zapkit", "run", "mcp"],
      "env": {
        "NWC_URL": "nostr+walletconnect://...",
        "ZAPKIT_MAX_PAYMENT_SATS": "100",
        "ZAPKIT_DAILY_LIMIT_SATS": "1000"
      }
    }
  }
}
```

| Tool | What it does |
| --- | --- |
| `get_balance`, `get_budget` | Read the balance, the limits and what is left |
| `create_invoice`, `check_invoice` | Get paid |
| `decode_invoice`, `pay_invoice`, `check_payment` | Pay an invoice and confirm what happened |
| `pay_address` | Pay a lightning address or LNURL |
| `fetch_paid_url` | Fetch a URL and pay its L402 price, up to a maximum |

Limits come only from the environment. No tool can change them, and spending is remembered between restarts. LNbits and LND wallets work here too: see [.env.example](.env.example).

## Use the SDK

The SDK is not on npm yet. Import it from `src/index.ts`.

```ts
import { AgentWallet, FileBudgetStore, NwcBackend, l402Fetch } from "./src/index";

const wallet = new AgentWallet({
  agentId: "researcher",
  backend: new NwcBackend(process.env.NWC_URL!),
  budget: { maxPaymentSats: 50, dailyLimitSats: 500 },
  budgetStore: new FileBudgetStore("./budget.json"),
});

await wallet.payInvoice("lnbc...");

const { response } = await l402Fetch({ wallet, url: "https://api.example.com/data", maxSats: 20 });
```

To charge for your own API, see [examples/paid-api.ts](examples/paid-api.ts), a complete L402 seller:

```bash
NWC_URL="nostr+walletconnect://..." L402_ROOT_KEY=$(openssl rand -hex 32) npm run example:seller
```

## How spending stays limited

- The amount is reserved before a payment is sent, in one step, so payments made at the same time cannot overspend together.
- The amount always comes from the invoice, never from the agent.
- A failed payment gives its reservation back. If the outcome is unknown, the sats stay counted. The app keeps checking with the wallet and settles it; the SDK and MCP server leave them counted.
- In the app, an agent can pay an invoice only once, and only a signed-in person can change wallets, limits and services.

## What has been tested

| Part | Tested with |
| --- | --- |
| Payments, budgets and L402 through NWC | Real payments on Mutinynet and on regtest |
| Web app | Real payments on Mutinynet, through its API and in a browser, on Postgres and PGlite |
| MCP server | Real payments on Mutinynet, buying from the example seller |
| LND and LNbits wallets | Real servers on regtest |
| Lightning addresses | Real payments on Mutinynet, to a local LNURL server and to the public faucet's address |
| NWC wallets that only support NIP-04 encryption | Alby Hub 1.13.0 on LND 0.17. The wallet sends no encryption tag. Balance, invoices, payment and lookup worked, including through the app |
| Buying from an outside L402 seller in the app | The app paid a public Aperture server and received the result. A price over the limit was refused |
| Mainnet | Not tested |

Nothing in the product is simulated. There is no demo mode and no mock wallet: without a wallet, ZapKit does nothing. In development the app signs you in as a local test user.

## Known limits

- Routing fees are only known after a payment, so they can take spending slightly over a limit.
- Wallet connections are encrypted in the database, but the key is stored in the same database. Someone with a full copy of it can read them, so always set a budget in the wallet too.
- The example seller remembers used payments in memory, so a restart forgets them.
- Sign-in uses Grok Bot's app identity. A production copy hosted anywhere else refuses all requests to the console until you replace `identify` in `lib/server/http.ts` with your own sign-in.
- The code has not had an outside security review.

## Tests

```bash
npm test
npm run typecheck
```

The tests that make payments are skipped unless you provide wallets:

- `LIVE_NWC_BUYER` and `LIVE_NWC_SELLER`, two connection strings, for the SDK and MCP tests. Add `ZAPKIT_URL` for the app tests. These refuse to run on mainnet.
- The `REGTEST_` variables listed at the top of [tests/backends.live.test.ts](tests/backends.live.test.ts), for the LND and LNbits tests. Use only test servers, because these do not check the network.

## Project layout

| Path | Contents |
| --- | --- |
| `src/` | The SDK |
| `mcp/` | The MCP server |
| `app/`, `lib/`, `migrations/` | The web app |
| `examples/` | A standalone paid API |
| `tests/`, `scripts/` | Tests, database migration and the regtest network |

## License

MIT. Copyright (c) 2026 Lloyd Situmbeko. See [LICENSE](LICENSE).
