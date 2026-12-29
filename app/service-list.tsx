"use client";

import { useState } from "react";
import { SERVICE_KINDS, type AgentView, type ServiceView } from "@/lib/types";
import { api, formatSats } from "./api";
import type { OpenDialog } from "./console";
import { CopyButton } from "./ui";

export function ServiceList({
  agents,
  services,
  open,
  reload,
}: {
  agents: AgentView[];
  services: ServiceView[];
  open: (dialog: OpenDialog) => void;
  reload: () => Promise<void>;
}) {
  const [error, setError] = useState("");
  return (
    <section aria-labelledby="services-title">
      <div className="section-head">
        <h2 id="services-title">For sale</h2>
        <div className="actions">
          <button type="button" className="ghost" onClick={() => open({ type: "buy" })}>
            Buy from a URL
          </button>
          <button type="button" onClick={() => open({ type: "service" })}>
            Sell something
          </button>
        </div>
      </div>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {services.length === 0 && (
        <p className="muted">
          Nothing for sale yet. Each thing you sell gets its own address that charges per request using the open L402 standard.
        </p>
      )}
      <ul className="services">
        {services.map((service) => (
          <li key={service.id} className="card">
            <div className="card-top">
              <h3>{service.name}</h3>
              <span className="price">{formatSats(service.priceSats)}</span>
            </div>
            <p className="muted">
              {service.description || SERVICE_KINDS[service.kind].hint} Sold by{" "}
              {agents.find((agent) => agent.id === service.agentId)?.name}. {service.sales} sold, {formatSats(service.earnedSats)}{" "}
              earned.
            </p>
            <div className="actions">
              <button
                type="button"
                className="small"
                disabled={!agents.some((agent) => agent.id !== service.agentId)}
                title={agents.length < 2 ? "Add a second agent to buy this" : undefined}
                onClick={() => open({ type: "buy", service })}
              >
                Buy with an agent
              </button>
              <CopyButton value={typeof location === "undefined" ? "" : `${location.origin}/api/l402/${service.id}`} label="Copy address" />
              <button
                type="button"
                className="ghost small"
                onClick={async () => {
                  if (!confirm(`Stop selling ${service.name}?`)) return;
                  try {
                    await api(`services/${service.id}`, "DELETE");
                    setError("");
                    await reload();
                  } catch (cause) {
                    setError((cause as Error).message);
                  }
                }}
              >
                Stop selling
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
