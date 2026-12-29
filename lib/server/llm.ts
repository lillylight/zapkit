import { HttpError } from "./http";
import { publicFetch, readText } from "./network";

export const LLM_PROVIDERS = {
  openai: {
    label: "OpenAI",
    url: "https://api.openai.com/v1/chat/completions",
    defaultModel: "gpt-4o-mini",
    kind: "openai",
  },
  openrouter: {
    label: "OpenRouter",
    url: "https://openrouter.ai/api/v1/chat/completions",
    defaultModel: "openai/gpt-4o-mini",
    kind: "openai",
  },
  xai: {
    label: "xAI",
    url: "https://api.x.ai/v1/chat/completions",
    defaultModel: "grok-3-mini",
    kind: "openai",
  },
  anthropic: {
    label: "Anthropic",
    url: "https://api.anthropic.com/v1/messages",
    defaultModel: "claude-3-5-haiku-latest",
    kind: "anthropic",
  },
  ollama: {
    label: "Ollama on this machine",
    url: "http://127.0.0.1:11434/v1/chat/completions",
    defaultModel: "llama3.2",
    kind: "openai",
  },
} as const;

export function listProviders() {
  return Object.entries(LLM_PROVIDERS)
    .filter(([id]) => id !== "ollama" || localOllamaAllowed())
    .map(([id, spec]) => ({ id, label: spec.label, defaultModel: spec.defaultModel }));
}

function localOllamaAllowed(): boolean {
  return !process.env.CURSOR_APP_ID && process.env.NODE_ENV !== "production";
}

export type LlmProvider = keyof typeof LLM_PROVIDERS;

export type LlmTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

export type LlmToolCall = { id: string; name: string; arguments: Record<string, unknown> };

export type LlmTurn =
  | { type: "message"; text: string }
  | { type: "tools"; text: string; calls: LlmToolCall[] };

export type ChatMessage =
  | { role: "system" | "user" | "assistant"; content: string; toolCalls?: LlmToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

const KEY_PATTERN = /^[\x21-\x7e]{8,512}$/;
const MODEL_PATTERN = /^[A-Za-z0-9._:/-]{1,80}$/;

export function parseProvider(value: unknown): LlmProvider {
  if (typeof value !== "string" || !(value in LLM_PROVIDERS)) {
    throw new HttpError(400, "Choose OpenAI, OpenRouter, xAI, Anthropic, or local Ollama");
  }
  if (value === "ollama" && !localOllamaAllowed()) {
    throw new HttpError(400, "Local Ollama is only available while developing on this machine");
  }
  return value as LlmProvider;
}

export function parseModel(provider: LlmProvider, value: unknown): string {
  const model = typeof value === "string" && value.trim() !== "" ? value.trim() : LLM_PROVIDERS[provider].defaultModel;
  if (!MODEL_PATTERN.test(model)) throw new HttpError(400, "That model name is not valid");
  return model;
}

/** Reads a visitor key from a header. The key is never stored or logged. */
export function readVisitorKey(request: Request): string {
  const key = request.headers.get("x-zapkit-llm-key")?.trim() ?? "";
  if (key === "ollama" && localOllamaAllowed()) return key;
  if (!KEY_PATTERN.test(key)) throw new HttpError(400, "Add your own API key for this session before an agent can run");
  return key;
}

export function redactSecrets(text: string, key: string): string {
  if (!key) return text;
  return text.split(key).join("[redacted]");
}

export async function completeTurn(options: {
  provider: LlmProvider;
  model: string;
  apiKey: string;
  messages: ChatMessage[];
  tools: LlmTool[];
}): Promise<LlmTurn> {
  const spec = LLM_PROVIDERS[options.provider];
  try {
    if (spec.kind === "anthropic") return await completeAnthropic(options);
    return await completeOpenAi(options, spec.url);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const message = error instanceof Error ? error.message : "The language model request failed";
    throw new HttpError(502, redactSecrets(message, options.apiKey));
  }
}

async function completeOpenAi(
  options: { provider: LlmProvider; model: string; apiKey: string; messages: ChatMessage[]; tools: LlmTool[] },
  url: string,
): Promise<LlmTurn> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.apiKey}`,
    "Content-Type": "application/json",
  };
  if (options.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://zapkit.apps.grok.bot";
    headers["X-Title"] = "ZapKit";
  }
  const payload = {
    method: "POST" as const,
    headers,
    body: JSON.stringify({
      model: options.model,
      messages: toOpenAiMessages(options.messages),
      tools: options.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      })),
      tool_choice: "auto",
      temperature: 0.2,
    }),
    signal: AbortSignal.timeout(45_000),
  };
  const response =
    options.provider === "ollama"
      ? await fetch(url, payload)
      : await publicFetch(url, payload);
  const raw = await readText(response, 200_000);
  if (!response.ok) throw providerError(response.status, raw, options.apiKey);
  const data = JSON.parse(raw) as {
    choices?: Array<{
      message?: {
        content?: string | null;
        tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
      };
    }>;
  };
  const message = data.choices?.[0]?.message;
  if (!message) throw new HttpError(502, "The language model returned no message");
  const text = typeof message.content === "string" ? message.content : "";
  const calls = (message.tool_calls ?? [])
    .map((call, index) => parseToolCall(call.id ?? `call_${index}`, call.function?.name, call.function?.arguments))
    .filter((call): call is LlmToolCall => call !== undefined);
  if (calls.length > 0) return { type: "tools", text, calls };
  return { type: "message", text: text.trim() || "The model finished without a reply." };
}

async function completeAnthropic(options: {
  model: string;
  apiKey: string;
  messages: ChatMessage[];
  tools: LlmTool[];
}): Promise<LlmTurn> {
  const system = options.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n\n");
  const response = await publicFetch(LLM_PROVIDERS.anthropic.url, {
    method: "POST",
    headers: {
      "x-api-key": options.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: options.model,
      max_tokens: 1024,
      temperature: 0.2,
      system,
      tools: options.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      })),
      messages: toAnthropicMessages(options.messages),
    }),
    signal: AbortSignal.timeout(45_000),
  });
  const raw = await readText(response, 200_000);
  if (!response.ok) throw providerError(response.status, raw, options.apiKey);
  const data = JSON.parse(raw) as {
    content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
  };
  const blocks = data.content ?? [];
  const text = blocks.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n").trim();
  const calls = blocks
    .filter((block) => block.type === "tool_use")
    .map((block, index) => parseToolCall(block.id ?? `tool_${index}`, block.name, block.input))
    .filter((call): call is LlmToolCall => call !== undefined);
  if (calls.length > 0) return { type: "tools", text, calls };
  return { type: "message", text: text || "The model finished without a reply." };
}

function toOpenAiMessages(messages: ChatMessage[]) {
  return messages.map((message) => {
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      return {
        role: "assistant",
        content: message.content || null,
        tool_calls: message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      };
    }
    return { role: message.role, content: message.content };
  });
}

function toAnthropicMessages(messages: ChatMessage[]) {
  const converted: Array<{ role: "user" | "assistant"; content: unknown }> = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      converted.push({
        role: "user",
        content: [{ type: "tool_result", tool_use_id: message.toolCallId, content: message.content }],
      });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls?.length) {
      const content: unknown[] = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls) {
        content.push({ type: "tool_use", id: call.id, name: call.name, input: call.arguments });
      }
      converted.push({ role: "assistant", content });
      continue;
    }
    converted.push({ role: message.role === "assistant" ? "assistant" : "user", content: message.content });
  }
  return converted;
}

function parseToolCall(id: string, name: unknown, rawArgs: unknown): LlmToolCall | undefined {
  if (typeof name !== "string" || name.trim() === "") return undefined;
  let args: Record<string, unknown> = {};
  if (typeof rawArgs === "string" && rawArgs.trim() !== "") {
    try {
      const parsed = JSON.parse(rawArgs) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      args = {};
    }
  } else if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    args = rawArgs as Record<string, unknown>;
  }
  return { id, name, arguments: args };
}

function providerError(status: number, body: string, key: string): HttpError {
  let detail = body.slice(0, 300);
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string };
    detail = typeof parsed.error === "string" ? parsed.error : (parsed.error?.message ?? detail);
  } catch {
    // Keep the truncated body.
  }
  if (status === 401 || status === 403) return new HttpError(401, "The language model rejected this API key.");
  const safe = redactSecrets(detail, key);
  if (status === 429) return new HttpError(429, `The language model rate-limited this key. ${safe}`);
  return new HttpError(502, `The language model answered ${status}. ${safe}`);
}
