"use client";

import { useCallback, useEffect, useState } from "react";
import type { AgentView, ServiceView, StateView } from "@/lib/types";
import { AgentCard } from "./agent-card";
import { api, formatSats } from "./api";
import {
  AgentDialog,
  BuyDialog,
  InvoiceDialog,
  PayDialog,
  PaymentDialog,
  RunDialog,
  RunResultDialog,
  ServiceDialog,
} from "./dialogs";
import { Feed } from "./feed";
import { LlmPanel } from "./llm-panel";
import type { LlmSession } from "./llm-session";
import { ServiceList } from "./service-list";

export type OpenDialog =
  | { type: "agent"; agent?: AgentView }
  | { type: "service"; agent?: AgentView }
  | { type: "invoice"; agent: AgentView }
  | { type: "pay"; agent: AgentView }
  | { type: "buy"; service?: ServiceView; agent?: AgentView }
  | { type: "run"; agent: AgentView }
  | { type: "agent-run"; id: string }
  | { type: "payment"; id: string };

const REFRESH_MS = 5_000;
const SETTLE_MS = 15_000;

export function Console() {
  const [state, setState] = useState<StateView>();
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<OpenDialog>();
  const [llm, setLlm] = useState<LlmSession>();

  const reload = useCallback(async () => {
    try {
      setState(await api<StateView>("state"));
      setError("");
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  useEffect(() => {
    void reload();
    const timer = setInterval(() => document.visibilityState === "visible" && void reload(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [reload]);

  // A failed check is retried on the next round, and wallet problems already show on the agent's card.
  useEffect(() => {
    const settle = () => {
      if (document.visibilityState === "visible") void api("payments/refresh", "POST").then(reload, () => undefined);
    };
    settle();
    const timer = setInterval(settle, SETTLE_MS);
    return () => clearInterval(timer);
  }, [reload]);

  const close = () => setDialog(undefined);
  const done = async () => {
    await reload();
    close();
  };
  const showPayment = async (id: string) => {
    await reload();
    setDialog({ type: "payment", id });
  };

  if (!state) {
    return (
      <main className="shell">
        <Header />
        <p className={error ? "error" : "muted"} role="status">
          {error || "Loading your agents..."}
        </p>
      </main>
    );
  }

  const { agents, services, payments, viewer } = state;
  const settled = payments.filter((payment) => payment.status === "paid");
  const total = (direction: "in" | "out") =>
    settled.filter((p) => p.direction === direction).reduce((sum, p) => sum + p.amountSats + p.feeSats, 0);
  const selected = dialog?.type === "payment" ? payments.find((payment) => payment.id === dialog.id) : undefined;

  return (
    <main className="shell">
      <Header />
      {error && (
        <p className="notice error" role="alert">
          {error}
        </p>
      )}

      {agents.length === 0 ? (
        <div className="landing">
          <Welcome canManage={viewer.canManage} onAdd={() => setDialog({ type: "agent" })} />
          <LlmPanel onChange={setLlm} />
        </div>
      ) : (
        <>
          <LlmPanel onChange={setLlm} />
          <dl className="stats">
            <div>
              <dt>Received recently</dt>
              <dd>{formatSats(total("in"))}</dd>
            </div>
            <div>
              <dt>Spent recently, with fees</dt>
              <dd>{formatSats(total("out"))}</dd>
            </div>
            <div>
              <dt>Settled payments</dt>
              <dd>{settled.length}</dd>
            </div>
          </dl>
          <div className="board">
            <div className="column">
              <section aria-labelledby="agents-title">
                <div className="section-head">
                  <h2 id="agents-title">Agents</h2>
                  <button type="button" onClick={() => setDialog({ type: "agent" })}>
                    Add agent
                  </button>
                </div>
                <div className="agents">
                  {agents.map((agent) => (
                    <AgentCard
                      key={agent.id}
                      agent={agent}
                      paymentCount={settled.length}
                      canRun={Boolean(llm?.apiKey)}
                      open={setDialog}
                      reload={reload}
                    />
                  ))}
                </div>
              </section>
              <ServiceList agents={agents} services={services} open={setDialog} reload={reload} />
            </div>
            <Feed agents={agents} payments={payments} runs={state.runs} open={setDialog} />
          </div>
        </>
      )}

      {dialog?.type === "agent" && <AgentDialog agent={dialog.agent} onClose={close} onDone={done} />}
      {dialog?.type === "run" && (
        <RunDialog agent={dialog.agent} session={llm} onClose={close} onDone={done} reload={reload} />
      )}
      {dialog?.type === "agent-run" && (
        <RunResultDialog run={state.runs.find((run) => run.id === dialog.id)} agents={agents} onClose={close} />
      )}
      {dialog?.type === "service" && <ServiceDialog agents={agents} agent={dialog.agent} onClose={close} onDone={done} />}
      {dialog?.type === "invoice" && <InvoiceDialog agent={dialog.agent} onClose={close} onPayment={showPayment} />}
      {dialog?.type === "pay" && <PayDialog agent={dialog.agent} onClose={close} onPayment={showPayment} reload={reload} />}
      {dialog?.type === "buy" && (
        <BuyDialog
          agents={agents}
          services={services}
          service={dialog.service}
          agent={dialog.agent}
          onClose={close}
          onPayment={showPayment}
          reload={reload}
        />
      )}
      {selected && <PaymentDialog key={selected.id} payment={selected} agents={agents} onClose={close} reload={reload} />}
    </main>
  );
}

function Header() {
  return (
    <header className="hero">
      <p className="brand">ZapKit</p>
      <h1>Lightning payments for AI agents</h1>
      <p className="lede">Connect a wallet, set a spending limit, and let an agent pay with your own language-model key.</p>
    </header>
  );
}

function Welcome({ canManage, onAdd }: { canManage: boolean; onAdd: () => void }) {
  return (
    <section className="welcome" aria-labelledby="welcome-title">
      <p className="eyebrow">Wallet</p>
      <h2 id="welcome-title">Connect your first agent</h2>
      <p>
        The agent pays and gets paid through a Lightning wallet you control. ZapKit uses Nostr Wallet Connect and never holds
        your coins.
      </p>
      <ol>
        <li>
          Open a Nostr Wallet Connect wallet, such as{" "}
          <a href="https://albyhub.com" target="_blank" rel="noreferrer">
            Alby Hub
          </a>{" "}
          or{" "}
          <a href="https://coinos.io" target="_blank" rel="noreferrer">
            Coinos
          </a>
          .
        </li>
        <li>Create an app connection with its own small budget.</li>
        <li>Paste the connection string here. Test-network wallets work too.</li>
      </ol>
      <button type="button" onClick={onAdd} disabled={!canManage}>
        Add agent
      </button>
    </section>
  );
}
