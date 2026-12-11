import type { EngineInput, EngineSuggestion, ThinkingLevel, Tier } from "../types.ts";
import type { RoutingEngine } from "./types.ts";

export interface ClassifierTransport {
  classify(prompt: string, signal?: AbortSignal): Promise<string>;
}

/**
 * Lightweight hosted classifier engine (replaces Jev when TYPESAFE_API_KEY is unavailable).
 * Sends a bounded prompt to a fast free/low-cost model and parses strict JSON advice.
 * Fails safely to "standard" if the endpoint errors or times out so routing never crashes Pi.
 */
export class LlmAdvisorEngine implements RoutingEngine {
  readonly id = "llm-advisor";
  readonly description = "Lightweight hosted classifier advisor (Gemini/Requesty/OpenRouter JSON)";
  private readonly transport?: ClassifierTransport;
  private readonly env: Record<string, string | undefined>;
  private readonly timeoutMs: number;

  constructor(options?: {
    transport?: ClassifierTransport;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  }) {
    this.transport = options?.transport;
    this.env = options?.env ?? process.env;
    this.timeoutMs = options?.timeoutMs ?? 4500;
  }

  async suggest(input: EngineInput, signal?: AbortSignal): Promise<EngineSuggestion> {
    if (input.reason === "direct") {
      return {
        engineId: this.id,
        suggestedTier: "economy",
        suggestedEffort: "medium",
        confidence: 0.95,
        reason: "Compaction summary uses isolated prompt",
        expectedRemainingCalls: 1,
      };
    }

    const classifierPrompt = [
      "Classify coding-agent step difficulty. Reply ONLY with valid JSON:",
      '{"tier":"economy|standard|strong","confidence":0.0-1.0,"expected_calls":1-8,"reason":"short"}',
      `level=${input.level} reason=${input.reason} subtask=${input.subtaskKind ?? "none"}`,
      `turn=${input.signals.turnIndex} cmd_failures=${input.signals.consecutiveCommandFailures} same_file_edits=${input.signals.maxSameFileEdits} model_errors=${input.signals.consecutiveModelErrors} prefix_tokens=${input.estimatedPrefixTokens}`,
      `snippet=${input.promptText.slice(0, 1200)}`,
    ].join("\n");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;

    try {
      const raw = this.transport
        ? await this.transport.classify(classifierPrompt, combinedSignal)
        : await this.callDefaultHostedClassifier(classifierPrompt, combinedSignal);
      const parsed = extractJsonBlock(raw);
      const tier = normalizeTier(parsed?.tier);
      const confidence = clamp01(typeof parsed?.confidence === "number" ? parsed.confidence : 0.7);
      const expectedCalls =
        typeof parsed?.expected_calls === "number" && parsed.expected_calls >= 1
          ? Math.min(10, Math.round(parsed.expected_calls))
          : 4;
      const effort: ThinkingLevel = tier === "strong" ? "high" : "medium";
      return {
        engineId: this.id,
        suggestedTier: tier,
        suggestedEffort: effort,
        confidence,
        reason: typeof parsed?.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : "LLM advisor classification",
        expectedRemainingCalls: expectedCalls,
      };
    } catch (error) {
      return {
        engineId: this.id,
        suggestedTier: "standard",
        suggestedEffort: "medium",
        confidence: 0.5,
        reason: `LLM advisor fallback to standard (${error instanceof Error ? error.message : String(error)})`,
        expectedRemainingCalls: 4,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async callDefaultHostedClassifier(prompt: string, signal: AbortSignal): Promise<string> {
    const geminiKey =
      this.env.GEMINI_API_KEY_1 ||
      this.env.GEMINI_API_KEY_2 ||
      this.env.GEMINI_API_KEY_3 ||
      this.env.GEMINI_API_KEY;
    if (geminiKey) {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0, maxOutputTokens: 96 },
          }),
          signal,
        },
      );
      if (resp.ok) {
        const json = (await resp.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
        if (text) return text;
      }
    }

    const requestyKey = this.env.REQUESTY_API_KEY;
    if (requestyKey) {
      const resp = await fetch("https://router.requesty.ai/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${requestyKey}`,
        },
        body: JSON.stringify({
          model: "nvidia/nemotron-3.5-lightning-30b-a3b",
          messages: [{ role: "user", content: prompt }],
          temperature: 0,
          max_tokens: 96,
        }),
        signal,
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const text = json.choices?.[0]?.message?.content ?? "";
        if (text) return text;
      }
    }

    throw new Error("No hosted classifier endpoint responded with 200");
  }
}

function extractJsonBlock(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function normalizeTier(value: unknown): Tier {
  if (value === "economy" || value === "standard" || value === "strong") return value;
  return "standard";
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}
