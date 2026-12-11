import { HeuristicRoutingEngine } from "./heuristic.ts";
import { LlmAdvisorEngine } from "./llm-advisor.ts";
import type { RoutingEngine } from "./types.ts";

export type { RoutingEngine } from "./types.ts";

export function createRoutingEngine(
  engineName: string | undefined,
  options?: { env?: Record<string, string | undefined> },
): RoutingEngine {
  const normalized = (engineName ?? "heuristic").trim().toLowerCase();
  if (normalized === "llm-advisor" || normalized === "llm") {
    return new LlmAdvisorEngine({ env: options?.env });
  }
  return new HeuristicRoutingEngine();
}
