import { describe, expect, it } from "vitest";
import { parseModel, parseProvider, readVisitorKey, redactSecrets } from "../lib/server/llm";

describe("language model keys", () => {
  it("accepts only known providers and simple model names", () => {
    expect(parseProvider("openai")).toBe("openai");
    expect(parseProvider("ollama")).toBe("ollama");
    expect(() => parseProvider("https://evil.example")).toThrow(/OpenAI/);
    expect(parseModel("openai", "")).toBe("gpt-4o-mini");
    expect(() => parseModel("openai", "gpt 4")).toThrow(/model/);
  });

  it("reads a visitor key from a header and never treats a missing key as success", () => {
    const request = new Request("https://zapkit.test/api/agents/1/run", {
      headers: { "x-zapkit-llm-key": "sk-test-visitor-key" },
    });
    expect(readVisitorKey(request)).toBe("sk-test-visitor-key");
    expect(() => readVisitorKey(new Request("https://zapkit.test/api/agents/1/run"))).toThrow(/API key/);
  });

  it("redacts a visitor key from error text", () => {
    expect(redactSecrets("provider said sk-test-visitor-key is invalid", "sk-test-visitor-key")).toBe(
      "provider said [redacted] is invalid",
    );
  });
});
