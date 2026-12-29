"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type InputHTMLAttributes, type ReactNode } from "react";

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header className="dialog-head">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="ghost small" onClick={onClose}>
          Close
        </button>
      </header>
      {children}
    </dialog>
  );
}

/** A form that shows progress and errors, and cannot be sent twice. */
export function ActionForm({
  onSubmit,
  submitLabel,
  busyLabel,
  children,
}: {
  onSubmit: (values: FormData) => Promise<void>;
  submitLabel: string;
  busyLabel: string;
  children: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      await onSubmit(values);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Something went wrong");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className="form">
      {children}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy}>
        {busy ? busyLabel : submitLabel}
      </button>
    </form>
  );
}

export function Field({
  label,
  hint,
  ...input
}: { label: string; hint?: ReactNode } & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-describedby={hint ? `${id}-hint` : undefined} autoComplete="off" {...input} />
      {hint && (
        <p className="hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}

export const SatsField = (props: { label: string; name: string; defaultValue?: number | null; required?: boolean; hint?: string }) => (
  <Field type="number" min={1} max={1_000_000_000} step={1} inputMode="numeric" {...props} defaultValue={props.defaultValue ?? undefined} />
);

export const numberFrom = (values: FormData, name: string): number | null => {
  const value = String(values.get(name) ?? "").trim();
  return value === "" ? null : Number(value);
};

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [state, setState] = useState(label);
  return (
    <button
      type="button"
      className="ghost small"
      onClick={async () => {
        const copied = await navigator.clipboard.writeText(value).then(
          () => true,
          () => false,
        );
        setState(copied ? "Copied" : "Copy failed");
        setTimeout(() => setState(label), 1500);
      }}
    >
      {state}
    </button>
  );
}
