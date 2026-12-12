import Anthropic from "@anthropic-ai/sdk";

export interface LLMUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface LLMRequest {
  system: string;
  user: string;
  /** JSON schema the answer must follow. */
  schema: Record<string, unknown>;
  maxTokens: number;
}

export interface LLMResponse {
  /** The JSON text of the answer; null if the model declined. */
  text: string | null;
  refused: boolean;
  /** The model that actually answered (may differ after a fallback). */
  model: string;
  usage: LLMUsage;
}

/**
 * The only thing the recommender knows about a model provider. Any provider
 * that can return JSON for a schema fits behind it; tests use a scripted fake.
 */
export interface LLMClient {
  readonly model: string;
  generateJson(req: LLMRequest): Promise<LLMResponse>;
}

/** USD per million tokens, for the cost column in the eval report. */
export const PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

export function costUsd(model: string, u: LLMUsage): number | null {
  const p = PRICES[model];
  if (!p) return null;
  return (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite) / 1e6;
}

export const addUsage = (a: LLMUsage, b: LLMUsage): LLMUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

export const ZERO_USAGE: LLMUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export const DEFAULT_MODEL = "claude-opus-5-5";

/**
 * Claude via the Anthropic API, with structured outputs. Credentials come from
 * the environment (ANTHROPIC_API_KEY, or an `ant auth login` profile).
 * If the model declines on policy grounds, the API retries on a fallback model
 * within the same call ("default" fallbacks).
 */
export class AnthropicLLM implements LLMClient {
  private readonly client: Anthropic;

  constructor(
    readonly model: string = DEFAULT_MODEL,
    private readonly effort: "low" | "medium" | "high" = "medium",
    client?: Anthropic,
  ) {
    this.client = client ?? new Anthropic();
  }

  async generateJson(req: LLMRequest): Promise<LLMResponse> {
    const res = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: req.maxTokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // The system prompt is identical for every item: cache it.
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: req.user }],
      output_config: { effort: this.effort, format: { type: "json_schema", schema: req.schema } },
    });
    const usage: LLMUsage = {
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
      cacheReadTokens: res.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: res.usage.cache_creation_input_tokens ?? 0,
    };
    if (res.stop_reason === "refusal") return { text: null, refused: true, model: res.model, usage };
    const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    return { text, refused: false, model: res.model, usage };
  }
}
