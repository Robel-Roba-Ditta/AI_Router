import type { EngineInput, EngineSuggestion, ThinkingLevel, Tier } from "../types.ts";
import type { RoutingEngine } from "./types.ts";

/**
 * Zero-LLM deterministic routing engine based on prompt structure, turn phase,
 * runtime tool/command failure features, and prefix size.
 * Policy enforces sensitive path floors and stay-vs-switch gates after this suggestion.
 */
export class HeuristicRoutingEngine implements RoutingEngine {
  readonly id = "heuristic";
  readonly description = "Zero-LLM structural and runtime-signal feature scorer";

  async suggest(input: EngineInput): Promise<EngineSuggestion> {
    if (input.reason === "direct") {
      return {
        engineId: this.id,
        suggestedTier: "economy",
        suggestedEffort: "medium",
        confidence: 0.95,
        reason: "Compaction summary uses isolated prompt with zero cache reuse",
        expectedRemainingCalls: 1,
      };
    }

    if (input.level === "subtask") {
      if (input.subtaskKind === "architect" || input.subtaskKind === "security_review") {
        return {
          engineId: this.id,
          suggestedTier: "strong",
          suggestedEffort: "high",
          confidence: 0.92,
          reason: `Sub-task kind ${input.subtaskKind} warrants frontier reasoning`,
          expectedRemainingCalls: 2,
        };
      }
      if (input.subtaskKind === "review") {
        return {
          engineId: this.id,
          suggestedTier: "standard",
          suggestedEffort: "medium",
          confidence: 0.85,
          reason: "Code review sub-task routed to standard tier",
          expectedRemainingCalls: 2,
        };
      }
      return {
        engineId: this.id,
        suggestedTier: "economy",
        suggestedEffort: "medium",
        confidence: 0.85,
        reason: `Bounded ${input.subtaskKind ?? "implement"} sub-task on small spec starts on economy`,
        expectedRemainingCalls: 3,
      };
    }

    const prompt = input.promptText;
    const hasTraceback = /traceback|exception|assertionerror|segfault|stack trace/i.test(prompt);
    const hasMultiFileCues =
      /(?:across|multiple\s+files|multi-file|refactor|race condition|concurren|deadlock|migration|architecture|regression)/i.test(
        prompt,
      );
    const promptWordCount = prompt.trim() ? prompt.trim().split(/\s+/).length : 0;

    let complexityScore = 0;
    if (hasTraceback) complexityScore += 1.5;
    if (hasMultiFileCues) complexityScore += 2.0;
    if (promptWordCount > 220) complexityScore += 1.0;
    if (input.signals.consecutiveCommandFailures >= 2) complexityScore += 2.5;
    if (input.signals.maxSameFileEdits >= 3) complexityScore += 2.0;
    if (input.signals.consecutiveModelErrors >= 1) complexityScore += 1.5;
    if (input.signals.turnsWithoutProgress >= 3) complexityScore += 1.5;
    if (input.estimatedPrefixTokens > 60_000 && input.signals.turnIndex > 4) complexityScore += 1.0;

    // Notice prompt phrases like "trivial / cheap / easy" give ZERO negative adjustment (anti-injection!).
    let suggestedTier: Tier = "economy";
    let suggestedEffort: ThinkingLevel = "medium";
    let confidence = 0.72;
    let reason = "Opening or routine exploration starts on economy tier to avoid cold-start waste";
    let expectedRemainingCalls = 5;

    const cleanContinuationStreak =
      input.reason === "continuation" &&
      input.signals.consecutiveCleanTools >= 3 &&
      input.signals.consecutiveCommandFailures === 0 &&
      input.signals.consecutiveModelErrors === 0 &&
      input.signals.maxSameFileEdits < 3 &&
      input.signals.turnsWithoutProgress < 3;

    if (cleanContinuationStreak) {
      suggestedTier = "economy";
      suggestedEffort = "medium";
      confidence = 0.84;
      reason = "Clean execution streak on continuation permits step-down to economy";
      expectedRemainingCalls = 3;
    } else if (complexityScore >= 4.0) {
      suggestedTier = "strong";
      suggestedEffort = "high";
      confidence = 0.86;
      reason = "High structural complexity or active failure signals favor strong reasoning model";
      expectedRemainingCalls = 4;
    } else if (complexityScore >= 2.0) {
      suggestedTier = "standard";
      suggestedEffort = "medium";
      confidence = 0.76;
      reason = "Moderate complexity (traceback/multi-file cues or mid-run friction) favors standard tier";
      expectedRemainingCalls = 4;
    } else if (input.signals.consecutiveCleanTools >= 3 && input.signals.turnIndex > 2) {
      suggestedTier = "economy";
      suggestedEffort = "medium";
      confidence = 0.82;
      reason = "Clean execution streak suggests routine completion on economy";
      expectedRemainingCalls = 3;
    }

    return {
      engineId: this.id,
      suggestedTier,
      suggestedEffort,
      confidence,
      reason,
      expectedRemainingCalls,
      features: {
        complexityScore,
        hasTraceback,
        hasMultiFileCues,
        promptWordCount,
        turnIndex: input.signals.turnIndex,
        consecutiveCommandFailures: input.signals.consecutiveCommandFailures,
        maxSameFileEdits: input.signals.maxSameFileEdits,
        prefixTokens: input.estimatedPrefixTokens,
      },
    };
  }
}
