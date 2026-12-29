"use client";

import { useEffect, useState } from "react";
import type { AgentView } from "@/lib/types";
import { api, formatSats } from "./api";
import type { OpenDialog } from "./console";

export function AgentCard({
  agent,
  paymentCount,
  canRun,
  open,
  reload,
}: {
  agent: AgentView;
  paymentCount: number;
  canRun: boolean;
  open: (dialog: OpenDialog) => void;
  reload: () => Promise<void>;
}) {
  const [balance, setBalance] = useState<number>();
  const [walletError, setWalletError] = useState("");
  const [attempt, setAttempt] = useState(0);

  // Every settled payment can move a balance, so it is read again when the count changes.
  useEffect(() => {
    let current = true;
    api<{ balanceSats: number }>(`agents/${agent.id}/balance`).then(
      ({ balanceSats }) => {
        if (!current) return;
        setBalance(balanceSats);
        setWalletError("");
      },
      (error: Error) => current && setWalletError(error.message),
    );
    return () => {
      current = false;
    };
  }, [agent.id, paymentCount, attempt]);

  const used = Math.min(100, (agent.spentTodaySats / agent.dailyLimitSats) * 100);
  return (
    <article className="card">
      <div className="card-top">
        <h3>{agent.name}</h3>
        {agent.network !== "mainnet" && <span className="tag">{agent.network} test coins</span>}
      </div>
      <p className="balance">{balance === undefined ? (walletError ? "Unavailable" : "Checking wallet...") : formatSats(balance)}</p>
      {walletError && (
        <p className="error">
          {walletError}{" "}
          <button type="button" className="link" onClick={() => setAttempt(attempt + 1)}>
            Try again
          </button>
        </p>
      )}
      <div
        className="meter"
        role="meter"
        aria-label={`Daily limit used by ${agent.name}`}
        aria-valuemin={0}
        aria-valuemax={agent.dailyLimitSats}
        aria-valuenow={agent.spentTodaySats}
      >
        <span style={{ width: `${used}%` }} />
      </div>
      <p className="muted">
        {agent.spentTodaySats.toLocaleString("en")} of {formatSats(agent.dailyLimitSats)} spent today (UTC). Up to{" "}
        {formatSats(agent.maxPaymentSats)} per payment
        {agent.totalLimitSats === null
          ? "."
          : `, and ${agent.spentTotalSats.toLocaleString("en")} of ${formatSats(agent.totalLimitSats)} in total.`}
      </p>
      {agent.instructions && <p className="muted">{agent.instructions}</p>}
      <div className="actions">
        <button type="button" className="small" disabled={!canRun} title={canRun ? undefined : "Add your API key first"} onClick={() => open({ type: "run", agent })}>
          Run with model
        </button>
        <button type="button" className="ghost small" onClick={() => open({ type: "pay", agent })}>
          Pay
        </button>
        <button type="button" className="ghost small" onClick={() => open({ type: "invoice", agent })}>
          Get paid
        </button>
        <button type="button" className="ghost small" onClick={() => open({ type: "agent", agent })}>
          Settings
        </button>
        <button
          type="button"
          className="ghost small"
          onClick={async () => {
            if (!confirm(`Remove ${agent.name}? Its services stop and its wallet connection is deleted. Its coins stay in your wallet.`)) return;
            try {
              await api(`agents/${agent.id}`, "DELETE");
              await reload();
            } catch (error) {
              setWalletError((error as Error).message);
            }
          }}
        >
          Remove
        </button>
      </div>
    </article>
  );
}
