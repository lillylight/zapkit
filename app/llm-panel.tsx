"use client";

import { useEffect, useState } from "react";
import { api } from "./api";
import { LLM_PROVIDER_CHOICES, clearLlmSession, readLlmSession, writeLlmSession, type LlmSession } from "./llm-session";
import { Field } from "./ui";

export function LlmPanel({ onChange }: { onChange: (session: LlmSession | undefined) => void }) {
  const [provider, setProvider] = useState("openai");
  const [model, setModel] = useState("gpt-4o-mini");
  const [apiKey, setApiKey] = useState("");
  const [saved, setSaved] = useState(false);
  const [providers, setProviders] = useState<Array<{ id: string; label: string; defaultModel: string }>>([...LLM_PROVIDER_CHOICES]);

  useEffect(() => {
    api<{ providers: Array<{ id: string; label: string; defaultModel: string }> }>("llm")
      .then(({ providers: listed }) => listed.length > 0 && setProviders(listed))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    const session = readLlmSession();
    if (!session) return;
    setProvider(session.provider);
    setModel(session.model);
    setApiKey(session.apiKey);
    setSaved(true);
    onChange(session);
  }, [onChange]);

  const choice = providers.find((item) => item.id === provider) ?? providers[0];

  return (
    <section className="llm-panel" aria-labelledby="llm-title">
      <h2 id="llm-title">Your language model key</h2>
      <p>
        Agents decide with a real language model. Paste <strong>your own API key</strong>. ZapKit keeps it in this browser
        tab for this session only, sends it when an agent runs, and never stores it in the database or writes it to logs.
      </p>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          const session = {
            provider,
            model: model.trim() || choice.defaultModel,
            apiKey: provider === "ollama" ? apiKey.trim() || "ollama" : apiKey.trim(),
          };
          writeLlmSession(session);
          setSaved(true);
          onChange(session);
        }}
      >
        <div className="field-row">
          <label className="field">
            Provider
            <select
              value={provider}
              onChange={(event) => {
                const next = event.target.value;
                const spec = providers.find((item) => item.id === next) ?? providers[0];
                setProvider(next);
                setModel(spec.defaultModel);
              }}
            >
              {providers.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          <Field label="Model" name="model" value={model} onChange={(event) => setModel(event.target.value)} />
        </div>
        <Field
          label="Your API key"
          name="apiKey"
          type="password"
          autoComplete="off"
          required={provider !== "ollama"}
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          hint={
            provider === "ollama"
              ? "Ollama runs on this machine and does not use a cloud key. It is available only while developing locally."
              : "This key is yours. It is not a ZapKit key, and it is not committed to the project."
          }
        />
        <div className="actions">
          <button type="submit">{saved ? "Update session key" : "Use this key for this session"}</button>
          {saved && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                clearLlmSession();
                setApiKey("");
                setSaved(false);
                onChange(undefined);
              }}
            >
              Forget key
            </button>
          )}
        </div>
      </form>
      <p className="muted" role="status">
        {saved ? "A key is set for this browser tab. Closing the tab forgets it." : "No key is set. Agents cannot run until you add yours."}
      </p>
    </section>
  );
}
