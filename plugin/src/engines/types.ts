import type { EngineInput, EngineSuggestion } from "../types.ts";

export interface RoutingEngine {
  readonly id: string;
  readonly description: string;
  suggest(input: EngineInput, signal?: AbortSignal): Promise<EngineSuggestion>;
}
