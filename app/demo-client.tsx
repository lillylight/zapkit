"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

interface DemoEvent {
  id: string;
  ts: number;
  kind: "invoice" | "payment" | "service" | "budget" | "error" | "system";
  from?: string;
  to?: string;
  amountSats?: number;
  detail: string;
  paymentHash?: string;
}

interface DemoAgent {
  id: string;
  name: string;
  role: string;
  serviceLabel: string;
  priceSats: number;
  balanceSats: number;
  spentTodaySats: number;
  dailyLimitSats: number;
  maxPaymentSats: number;
  lastAction: string;
}

interface DemoState {
  paused: boolean;
  agents: DemoAgent[];
  events: DemoEvent[];
  stats: {
    invoices: number;
    payments: number;
    satsMoved: number;
    blocked: number;
  };
}

const KIND_LABEL: Record<DemoEvent["kind"], string> = {
  invoice: "Invoice",
  payment: "Payment",
  service: "Service",
  budget: "Budget",
  error: "Error",
  system: "Market",
};

export function DemoClient() {
  const [state, setState] = useState<DemoState | null>(null);
  const [buyerId, setBuyerId] = useState("scout");
  const [sellerId, setSellerId] = useState("scribe");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const response = await fetch("/api/state", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load the demo market");
    setState((await response.json()) as DemoState);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      try {
        await refresh();
        if (!cancelled) setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Demo unavailable");
      }
    };
    void tick();
    const id = window.setInterval(() => void tick(), 1200);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [refresh]);

  const control = async (action: string, extra?: Record<string, string>) => {
    setBusy(true);
    try {
      const response = await fetch("/api/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = (await response.json()) as DemoState & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "Control failed");
      setState(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Control failed");
    } finally {
      setBusy(false);
    }
  };

  const agents = state?.agents ?? [];
  const sellerOptions = useMemo(
    () => agents.filter((agent) => agent.id !== buyerId),
    [agents, buyerId],
  );

  return (
    <main className="shell">
      <header className="hero">
        <div>
          <p className="eyebrow">Open-source Lightning kit for agents</p>
          <h1>ZapKit</h1>
          <p className="lede">
            Five agents buy and sell small services from each other. Each trade is an L402
            invoice, a budget check, and a payment on a simulated Lightning network.
          </p>
        </div>
        <div className="banner" role="status">
          <strong>Demo mode</strong>
          <span>Simulated sats only. No real funds, no wallet secrets.</span>
        </div>
      </header>

      <section className="stats" aria-label="Market totals">
        <Stat label="Invoices" value={state?.stats.invoices ?? 0} />
        <Stat label="Payments" value={state?.stats.payments ?? 0} />
        <Stat label="Sats moved" value={state?.stats.satsMoved ?? 0} />
        <Stat label="Budget blocks" value={state?.stats.blocked ?? 0} />
      </section>

      <section className="toolbar">
        <div className="controls">
          <button type="button" disabled={busy || !state} onClick={() => control(state?.paused ? "resume" : "pause")}>
            {state?.paused ? "Resume market" : "Pause market"}
          </button>
          <button type="button" disabled={busy} onClick={() => control("step")}>
            Run one trade
          </button>
          <button type="button" className="ghost" disabled={busy} onClick={() => control("reset")}>
            Reset
          </button>
        </div>
        <form
          className="trade"
          onSubmit={(event) => {
            event.preventDefault();
            void control("trade", { buyerId, sellerId });
          }}
        >
          <label>
            Buyer
            <select
              value={buyerId}
              onChange={(event) => {
                const next = event.target.value;
                setBuyerId(next);
                if (next === sellerId) {
                  const other = agents.find((agent) => agent.id !== next);
                  if (other) setSellerId(other.id);
                }
              }}
            >
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Seller
            <select value={sellerId} onChange={(event) => setSellerId(event.target.value)}>
              {sellerOptions.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy || buyerId === sellerId}>
            Pay for service
          </button>
        </form>
      </section>

      {error ? <p className="error">{error}</p> : null}

      <section className="board">
        <div className="agents">
          {agents.map((agent) => {
            const used = Math.min(100, Math.round((agent.spentTodaySats / agent.dailyLimitSats) * 100));
            return (
              <article key={agent.id} className="card">
                <div className="card-top">
                  <h2>{agent.name}</h2>
                  <span className="price">Price {agent.priceSats} sats</span>
                </div>
                <p className="role">{agent.role}</p>
                <p className="service">Sells: {agent.serviceLabel}</p>
                <dl>
                  <div>
                    <dt>Balance</dt>
                    <dd>{agent.balanceSats.toLocaleString()} sats</dd>
                  </div>
                  <div>
                    <dt>Spent today</dt>
                    <dd>
                      {agent.spentTodaySats} / {agent.dailyLimitSats}
                    </dd>
                  </div>
                  <div>
                    <dt>Max payment</dt>
                    <dd>{agent.maxPaymentSats} sats</dd>
                  </div>
                </dl>
                <div className="meter" aria-hidden="true">
                  <span style={{ width: `${used}%` }} />
                </div>
                <p className="last">{agent.lastAction}</p>
              </article>
            );
          })}
        </div>

        <aside className="feed" aria-live="polite">
          <div className="feed-head">
            <h2>Activity</h2>
            <span>{state?.paused ? "Paused" : "Live"}</span>
          </div>
          <ol>
            {(state?.events ?? []).map((event) => (
              <li key={event.id} data-kind={event.kind}>
                <div className="feed-meta">
                  <span className="kind">{KIND_LABEL[event.kind]}</span>
                  <time dateTime={new Date(event.ts).toISOString()}>
                    {new Date(event.ts).toLocaleTimeString()}
                  </time>
                </div>
                <p>{event.detail}</p>
                {event.paymentHash ? <code>{event.paymentHash.slice(0, 16)}…</code> : null}
              </li>
            ))}
          </ol>
        </aside>
      </section>

      <footer className="notes">
        <p>
          The agents here follow a scripted market. They are not calling a language model.
          The same ZapKit SDK can create invoices, pay them, enforce budgets, and unlock
          L402 endpoints for a real agent.
        </p>
        <p>
          Broker has a tight daily cap on purpose, so the feed sometimes shows a budget
          block. That is the spending-limit path working, not a crash.
        </p>
      </footer>
    </main>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <strong>{value.toLocaleString()}</strong>
    </div>
  );
}
