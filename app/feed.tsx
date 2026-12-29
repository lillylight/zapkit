"use client";

import type { AgentRunView, AgentView, PaymentView } from "@/lib/types";
import { formatSats } from "./api";
import type { OpenDialog } from "./console";

const STATUS: Record<PaymentView["status"], string> = {
  open: "Waiting for payment",
  pending: "Sending",
  paid: "Paid",
  expired: "Expired",
  failed: "Failed",
  unknown: "Not confirmed",
  refused: "Stopped by limit",
};

export function statusLabel(payment: PaymentView): string {
  if (payment.status === "open" && payment.expiresAt * 1000 < Date.now()) return STATUS.expired;
  if (payment.status === "paid" && payment.direction === "in") return "Received";
  return STATUS[payment.status];
}

export function Feed({
  agents,
  payments,
  runs,
  open,
}: {
  agents: AgentView[];
  payments: PaymentView[];
  runs: AgentRunView[];
  open: (dialog: OpenDialog) => void;
}) {
  return (
    <section className="feed" aria-labelledby="feed-title">
      <h2 id="feed-title">Activity</h2>
      {runs.length > 0 && (
        <ol className="runs">
          {runs.map((run) => (
            <li key={run.id}>
              <button type="button" className="feed-item" onClick={() => open({ type: "agent-run", id: run.id })}>
                <span className="feed-line">
                  <strong>{agents.find((agent) => agent.id === run.agentId)?.name ?? "Removed agent"}</strong>
                  <span className="status" data-status={run.status === "done" ? "paid" : run.status === "failed" ? "failed" : "pending"}>
                    {run.status === "done" ? "Model finished" : run.status === "failed" ? "Model failed" : "Model running"}
                  </span>
                </span>
                <span className="feed-line muted">
                  <span className="memo">{run.task}</span>
                  <time dateTime={new Date(run.createdAt * 1000).toISOString()}>
                    {new Date(run.createdAt * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}
                  </time>
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {payments.length === 0 && runs.length === 0 && <p className="muted">Payments and agent decisions will show up here.</p>}
      <ol>
        {payments.map((payment) => (
          <li key={payment.id}>
            <button type="button" className="feed-item" onClick={() => open({ type: "payment", id: payment.id })}>
              <span className="feed-line">
                <strong>{agents.find((agent) => agent.id === payment.agentId)?.name ?? "Removed agent"}</strong>
                <span className="amount" data-direction={payment.status === "paid" ? payment.direction : undefined}>
                  {payment.direction === "in" ? "+" : "-"}
                  {formatSats(payment.amountSats)}
                </span>
              </span>
              <span className="feed-line muted">
                <span className="memo">{payment.memo || (payment.direction === "in" ? "Invoice" : "Payment")}</span>
                <time dateTime={new Date(payment.createdAt * 1000).toISOString()}>
                  {new Date(payment.createdAt * 1000).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}
                </time>
              </span>
              <span className="status" data-status={payment.status}>
                {statusLabel(payment)}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
