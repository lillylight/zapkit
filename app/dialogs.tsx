"use client";

import QRCode from "qrcode";
import { useEffect, useRef, useState } from "react";
import { SERVICE_KINDS, type AgentRunView, type AgentView, type PaymentView, type ServiceKind, type ServiceView } from "@/lib/types";
import type { LlmSession } from "./llm-session";
import { api, formatSats } from "./api";
import { statusLabel } from "./feed";
import { ActionForm, CopyButton, Dialog, Field, SatsField, numberFrom } from "./ui";

type Close = { onClose: () => void };
type Reload = { reload: () => Promise<void> };
type OnPayment = { onPayment: (id: string) => Promise<void> };

export function AgentDialog({ agent, onClose, onDone }: Close & { agent?: AgentView; onDone: () => Promise<void> }) {
  return (
    <Dialog title={agent ? `${agent.name} settings` : "Add agent"} onClose={onClose}>
      <ActionForm
        submitLabel={agent ? "Save" : "Connect wallet"}
        busyLabel={agent ? "Saving..." : "Checking the wallet..."}
        onSubmit={async (values) => {
          const walletConnection = String(values.get("walletConnection")).trim();
          const body = {
            name: String(values.get("name")),
            instructions: String(values.get("instructions") ?? ""),
            maxPaymentSats: numberFrom(values, "maxPaymentSats"),
            dailyLimitSats: numberFrom(values, "dailyLimitSats"),
            totalLimitSats: numberFrom(values, "totalLimitSats"),
            ...(walletConnection || !agent ? { walletConnection } : {}),
          };
          await (agent ? api(`agents/${agent.id}`, "PATCH", body) : api("agents", "POST", body));
          await onDone();
        }}
      >
        <Field label="Name" name="name" required maxLength={60} defaultValue={agent?.name} placeholder="Research agent" />
        <label className="field">
          Instructions for the language model (optional)
          <textarea
            name="instructions"
            rows={3}
            maxLength={2000}
            defaultValue={agent?.instructions}
            placeholder="Buy useful data under the spending limits. Do not pay more than 20 sats for one item."
          />
        </label>
        <Field
          label={agent ? "Replace the wallet connection (optional)" : "Wallet connection string"}
          name="walletConnection"
          type="password"
          required={!agent}
          placeholder="nostr+walletconnect://..."
          hint="It lets ZapKit spend from this wallet, up to the budget you set there. It is stored encrypted and never shown again."
        />
        <div className="field-row">
          <SatsField label="Limit per payment (sats)" name="maxPaymentSats" required defaultValue={agent?.maxPaymentSats ?? 100} />
          <SatsField label="Daily limit (sats)" name="dailyLimitSats" required defaultValue={agent?.dailyLimitSats ?? 1000} />
          <SatsField label="Total limit (optional)" name="totalLimitSats" defaultValue={agent?.totalLimitSats} />
        </div>
      </ActionForm>
    </Dialog>
  );
}

export function ServiceDialog({
  agents,
  agent,
  onClose,
  onDone,
}: Close & { agents: AgentView[]; agent?: AgentView; onDone: () => Promise<void> }) {
  const [kind, setKind] = useState<ServiceKind>("content");
  return (
    <Dialog title="Sell something" onClose={onClose}>
      <ActionForm
        submitLabel="Start selling"
        busyLabel="Saving..."
        onSubmit={async (values) => {
          await api("services", "POST", {
            agentId: values.get("agentId"),
            name: values.get("name"),
            description: values.get("description"),
            kind,
            content: values.get("content") ?? undefined,
            priceSats: numberFrom(values, "priceSats"),
          });
          await onDone();
        }}
      >
        <label className="field">
          What buyers get
          <select value={kind} onChange={(event) => setKind(event.target.value as ServiceKind)}>
            {Object.entries(SERVICE_KINDS).map(([value, { label }]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="hint">{SERVICE_KINDS[kind].hint}</span>
        </label>
        {kind === "content" && (
          <label className="field">
            Text to sell
            <textarea name="content" required rows={5} maxLength={20_000} />
          </label>
        )}
        <Field label="Name" name="name" required maxLength={80} />
        <Field label="Description (optional)" name="description" maxLength={300} />
        <div className="field-row">
          <label className="field">
            Paid to
            <select name="agentId" defaultValue={agent?.id}>
              {agents.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          <SatsField label="Price (sats)" name="priceSats" required defaultValue={10} />
        </div>
      </ActionForm>
    </Dialog>
  );
}

export function InvoiceDialog({ agent, onClose, onPayment }: Close & OnPayment & { agent: AgentView }) {
  return (
    <Dialog title={`Get paid to ${agent.name}`} onClose={onClose}>
      <ActionForm
        submitLabel="Create invoice"
        busyLabel="Asking the wallet..."
        onSubmit={async (values) => {
          const { id } = await api<PaymentView>(`agents/${agent.id}/invoices`, "POST", {
            amountSats: numberFrom(values, "amountSats"),
            memo: values.get("memo"),
          });
          await onPayment(id);
        }}
      >
        <SatsField label="Amount (sats)" name="amountSats" required />
        <Field label="What it is for (optional)" name="memo" maxLength={200} />
      </ActionForm>
    </Dialog>
  );
}

/** A refused, failed or unconfirmed payment is in the activity list too, so that must update as well. */
async function reloadOnError<T>(work: Promise<T>, reload: () => Promise<void>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    await reload();
    throw error;
  }
}

export function PayDialog({ agent, onClose, onPayment, reload }: Close & OnPayment & Reload & { agent: AgentView }) {
  const [destination, setDestination] = useState("");
  const isInvoice = /^(lightning:)?ln(bc|tb)/i.test(destination.trim());
  return (
    <Dialog title={`Pay from ${agent.name}`} onClose={onClose}>
      <ActionForm
        submitLabel="Pay"
        busyLabel="Paying..."
        onSubmit={async (values) => {
          const body = { destination, ...(isInvoice ? {} : { amountSats: numberFrom(values, "amountSats") }) };
          const { id } = await reloadOnError(api<PaymentView>(`agents/${agent.id}/payments`, "POST", body), reload);
          await onPayment(id);
        }}
      >
        <Field
          label="Lightning invoice or address"
          name="destination"
          required
          value={destination}
          onChange={(event) => setDestination(event.target.value)}
          placeholder="lnbc... or name@example.com"
        />
        {destination.trim() !== "" && !isInvoice && <SatsField label="Amount (sats)" name="amountSats" required />}
      </ActionForm>
    </Dialog>
  );
}

export function BuyDialog({
  agents,
  services,
  service,
  agent,
  onClose,
  onPayment,
  reload,
}: Close & OnPayment & Reload & { agents: AgentView[]; services: ServiceView[]; service?: ServiceView; agent?: AgentView }) {
  const buyers = agents.filter(({ id }) => id !== service?.agentId);
  const current = services.find(({ id }) => id === service?.id);
  const inputLabel = current ? SERVICE_KINDS[current.kind].input : null;
  return (
    <Dialog title={current ? `Buy ${current.name}` : "Buy from a URL"} onClose={onClose}>
      <ActionForm
        submitLabel={current ? `Pay ${formatSats(current.priceSats)}` : "Pay and fetch"}
        busyLabel="Paying..."
        onSubmit={async (values) => {
          const purchase = current
            ? { serviceId: current.id, input: values.get("input"), maxSats: current.priceSats }
            : { url: values.get("url"), maxSats: numberFrom(values, "maxSats") };
          const { id } = await reloadOnError(
            api<PaymentView>(`agents/${String(values.get("buyer"))}/purchases`, "POST", purchase),
            reload,
          );
          await onPayment(id);
        }}
      >
        {!current && (
          <>
            <Field label="Address" name="url" type="url" required placeholder="https://" hint="Any API that charges with L402." />
            <SatsField label="Highest price to accept (sats)" name="maxSats" required defaultValue={100} />
          </>
        )}
        {inputLabel && <Field label={inputLabel} name="input" required />}
        <label className="field">
          Buyer
          <select name="buyer" defaultValue={agent?.id}>
            {buyers.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </ActionForm>
    </Dialog>
  );
}

export function RunDialog({
  agent,
  session,
  onClose,
  onDone,
  reload,
}: Close & Reload & { agent: AgentView; session?: LlmSession; onDone: () => Promise<void> }) {
  return (
    <Dialog title={`Run ${agent.name}`} onClose={onClose}>
      <p>
        The language model uses <strong>your API key</strong> for this session. It can spend from this agent&apos;s wallet,
        within the limits you set. Payments are real.
      </p>
      <ActionForm
        submitLabel="Ask the agent to act"
        busyLabel="The model is deciding..."
        onSubmit={async (values) => {
          if (!session?.apiKey) throw new Error("Add your own API key first");
          await reloadOnError(
            api(`agents/${agent.id}/run`, "POST", {
              task: values.get("task"),
              provider: session.provider,
              model: session.model,
            }, { "X-Zapkit-Llm-Key": session.apiKey }),
            reload,
          );
          await onDone();
        }}
      >
        <label className="field">
          Task
          <textarea
            name="task"
            required
            rows={4}
            maxLength={2000}
            placeholder="Look at what is for sale. If another agent sells something for 10 sats or less, buy it."
          />
        </label>
      </ActionForm>
    </Dialog>
  );
}

export function RunResultDialog({
  run,
  agents,
  onClose,
}: Close & { run?: AgentRunView; agents: AgentView[] }) {
  if (!run) {
    return (
      <Dialog title="Agent run" onClose={onClose}>
        <p>That run is no longer in the recent list.</p>
      </Dialog>
    );
  }
  const agentName = agents.find((agent) => agent.id === run.agentId)?.name ?? "Removed agent";
  return (
    <Dialog title={`${agentName} run`} onClose={onClose}>
      <p className="muted">
        {run.provider} / {run.model}
      </p>
      <p>{run.task}</p>
      {run.error && <p className="error">{run.error}</p>}
      {run.summary && (
        <>
          <h3>Result</h3>
          <pre>{run.summary}</pre>
        </>
      )}
      {run.steps.length > 0 && (
        <>
          <h3>What the model did</h3>
          <ol className="run-steps">
            {run.steps.map((step, index) => (
              <li key={index}>
                {step.kind === "message" ? (
                  <pre>{step.text}</pre>
                ) : (
                  <>
                    <strong>{step.name}</strong>
                    <pre>{JSON.stringify(step.arguments, null, 2)}</pre>
                    <pre>{step.result}</pre>
                  </>
                )}
              </li>
            ))}
          </ol>
        </>
      )}
    </Dialog>
  );
}

const CHECK_MS = 4_000;

export function PaymentDialog({
  payment,
  agents,
  onClose,
  reload,
}: Close & Reload & { payment: PaymentView; agents: AgentView[] }) {
  const [error, setError] = useState("");
  const [qr, setQr] = useState("");
  const [busy, setBusy] = useState(false);
  const checking = useRef(false);
  const waiting = payment.direction === "in" && payment.status === "open" && payment.expiresAt * 1000 > Date.now();
  const unconfirmed = payment.status === "unknown" || payment.status === "pending";

  useEffect(() => {
    if (waiting) void QRCode.toDataURL(payment.bolt11.toUpperCase(), { margin: 2, width: 260 }).then(setQr);
  }, [waiting, payment.bolt11]);

  useEffect(() => {
    if (!waiting && !unconfirmed) return;
    const timer = setInterval(async () => {
      if (checking.current) return;
      checking.current = true;
      try {
        await api(`payments/${payment.id}/refresh`, "POST");
        setError("");
        await reload();
      } catch (cause) {
        setError((cause as Error).message);
      } finally {
        checking.current = false;
      }
    }, CHECK_MS);
    return () => clearInterval(timer);
  }, [waiting, unconfirmed, payment.id, reload]);

  const agentName = agents.find((agent) => agent.id === payment.agentId)?.name ?? "Removed agent";
  const undelivered = payment.isPurchase && payment.status === "paid" && payment.result === null;
  return (
    <Dialog title={formatSats(payment.amountSats)} onClose={onClose}>
      <p className="status big" data-status={payment.status} role="status">
        {statusLabel(payment)}
      </p>
      <p className="muted">
        {payment.direction === "in" ? "To" : "From"} {agentName}
        {payment.memo && `, for ${payment.memo}`}
      </p>
      {waiting && (
        <div className="invoice">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {qr && <img src={qr} width={260} height={260} alt="Lightning invoice QR code" />}
          <CopyButton value={payment.bolt11} label="Copy invoice" />
        </div>
      )}
      {unconfirmed && <p>The wallet has not confirmed this yet. Checking every few seconds. The sats stay counted until it is certain.</p>}
      {(payment.error || error) && <p className="error">{error || payment.error}</p>}
      {payment.result !== null && (
        <>
          <h3>What you bought</h3>
          <pre>{prettyResult(payment.result)}</pre>
        </>
      )}
      {undelivered && (
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api(`payments/${payment.id}/deliver`, "POST");
              setError("");
              await reload();
            } catch (cause) {
              setError((cause as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "Asking the seller..." : "Collect it again, without paying"}
        </button>
      )}
      <dl className="details">
        {payment.feeSats > 0 && (
          <>
            <dt>Routing fee</dt>
            <dd>{formatSats(payment.feeSats)}</dd>
          </>
        )}
        <dt>Payment hash</dt>
        <dd>{payment.paymentHash}</dd>
        {payment.preimage && (
          <>
            <dt>Proof of payment</dt>
            <dd>{payment.preimage}</dd>
          </>
        )}
      </dl>
    </Dialog>
  );
}

function prettyResult(result: string): string {
  try {
    const data = JSON.parse(result) as { content?: unknown };
    return typeof data.content === "string" ? data.content : JSON.stringify(data, null, 2);
  } catch {
    return result;
  }
}
