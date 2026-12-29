export type LlmSession = {
  provider: string;
  model: string;
  apiKey: string;
};

const STORAGE_KEY = "zapkit.llm.session";

export const LLM_PROVIDER_CHOICES = [
  { id: "openai", label: "OpenAI", defaultModel: "gpt-4o-mini" },
  { id: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-4o-mini" },
  { id: "xai", label: "xAI", defaultModel: "grok-3-mini" },
  { id: "anthropic", label: "Anthropic", defaultModel: "claude-3-5-haiku-latest" },
  { id: "ollama", label: "Ollama on this machine", defaultModel: "llama3.2:3b" },
] as const;

export function readLlmSession(): LlmSession | undefined {
  if (typeof sessionStorage === "undefined") return undefined;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as LlmSession;
    if (!parsed.provider || !parsed.apiKey) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function writeLlmSession(session: LlmSession): void {
  sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export function clearLlmSession(): void {
  sessionStorage.removeItem(STORAGE_KEY);
}
