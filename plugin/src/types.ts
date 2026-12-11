export type Tier = "economy" | "standard" | "strong";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type RouteLevel = "call" | "subtask" | "compaction";

export type SubTaskKind = "search_summary" | "implement" | "review" | "security_review" | "architect";

export interface PriceSchedule {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface ModelEndpointSpec {
  provider: string;
  id: string;
  thinking_level: ThinkingLevel;
  context_window: number;
  max_tokens: number;
  cache_ttl_sec: number;
  min_cache_tokens: number;
  reference_prices_per_1m_usd: PriceSchedule;
  actual_prices_per_1m_usd: PriceSchedule;
  key_env_pool?: string[];
  fallback_routes?: FallbackEndpointSpec[];
}

export interface FallbackEndpointSpec {
  provider: string;
  id: string;
  thinking_level: ThinkingLevel;
  cache_ttl_sec: number;
  min_cache_tokens: number;
  reference_prices_per_1m_usd: PriceSchedule;
  actual_prices_per_1m_usd: PriceSchedule;
}

export interface RoutingPolicy {
  version: string;
  pricing_checked_at: string;
  pin: {
    pi_package: string;
    pi_version: string;
    harbor_version: string;
    harbor_agent: string;
  };
  tiers: Tier[];
  models: Record<Tier, ModelEndpointSpec>;
  budgets: {
    max_reference_cost_usd_per_task: number;
    warn_reference_cost_usd_per_task: number;
    cap_tier_when_over_budget: Tier;
  };
  latency: {
    target_p50_ms: number;
    slow_call_threshold_ms: number;
  };
  floors: {
    default_min_tier: Tier;
    fail_closed_tier: Tier;
    sensitive_path_globs: string[];
    sensitive_path_min_tier: Tier;
    subtask_min_tier: Record<SubTaskKind, Tier>;
  };
  step_up: {
    consecutive_command_failures_for_plus_one: number;
    consecutive_command_failures_for_strong: number;
    same_file_edits_for_plus_one: number;
    consecutive_model_errors_for_plus_one: number;
    turns_without_progress_for_plus_one: number;
  };
  step_down: {
    clean_tool_successes_required: number;
    compaction_summary_tier: Tier;
  };
  switching: {
    min_turns_between_non_error_switches: number;
    expected_remaining_calls_for_payback: number;
    assumed_output_tokens_per_call: number;
    require_positive_amortized_savings_on_downgrade: boolean;
  };
  failover: {
    backoff_base_ms: number;
    backoff_max_ms: number;
    max_retries_per_turn: number;
    on_413_action: string;
    on_429_action: string;
    on_503_retries_before_failover: number;
  };
}

export interface SessionSignals {
  turnIndex: number;
  callIndex: number;
  lastUserPrompt: string;
  touchedFiles: string[];
  fileEditCounts: Record<string, number>;
  maxSameFileEdits: number;
  consecutiveCommandFailures: number;
  totalCommandFailures: number;
  consecutiveCleanTools: number;
  consecutiveModelErrors: number;
  turnsWithoutProgress: number;
  lastTurnHadProgress: boolean;
  lastHttpStatus?: number;
  lastErrorText?: string;
  lastLatencyMs?: number;
  recentLatenciesMs: number[];
  compactionCount: number;
  lastCompactionAtMs?: number;
}

export interface EngineInput {
  level: RouteLevel;
  reason: "user" | "continuation" | "retry" | "direct" | "subtask";
  subtaskKind?: SubTaskKind;
  promptText: string;
  estimatedPrefixTokens: number;
  estimatedNewTokens: number;
  currentTier?: Tier;
  currentModelKey?: string;
  cacheWarm: boolean;
  cacheAgeMs: number | null;
  signals: SessionSignals;
  targetP50LatencyMs: number;
}

export interface EngineSuggestion {
  engineId: string;
  suggestedTier: Tier;
  suggestedEffort: ThinkingLevel;
  confidence: number;
  reason: string;
  expectedRemainingCalls: number;
  features?: Record<string, string | number | boolean>;
}

export interface ModelCacheEntry {
  modelKey: string;
  lastSuccessAtMs: number;
  cachedPrefixTokens: number;
  valid: boolean;
}

export interface StayVsSwitchEstimate {
  prefixTokens: number;
  newTokens: number;
  assumedOutputTokens: number;
  currentModelKey: string | null;
  targetModelKey: string;
  currentCacheWarm: boolean;
  currentCacheAgeMs: number | null;
  stayCostUsd: number;
  switchCostUsd: number;
  targetWarmCallCostUsd: number;
  expectedRemainingCalls: number;
  amortizedSavingsUsd: number;
  netBreakevenCalls: number | null;
  paybackPasses: boolean;
}

export interface TokenUsageReport {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  latencyMs: number | null;
  httpStatus: number | null;
  httpAttemptStatuses?: number[];
  actualCostUsd: number;
  referenceCostUsd: number;
  referenceBreakdownUsd: {
    uncachedInput: number;
    cachedInput: number;
    cacheWrite: number;
    output: number;
  };
  driftVsEstimateUsd?: number;
}

export interface RoutingDecision {
  tier: Tier;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  keyEnvName: string | null;
  policyRule: string;
  floorTier: Tier;
  floorReason: string | null;
  switched: boolean;
  switchVetoedBy: string | null;
  isColdCache: boolean;
  estimate: StayVsSwitchEstimate;
  backupFailoverUsed: boolean;
}

export interface DecisionTraceRecord {
  schemaVersion: string;
  seq: number;
  ts: string;
  sessionId: string;
  taskId: string;
  runConfig: string;
  policyVersion: string;
  level: RouteLevel;
  reason: EngineInput["reason"];
  turnIndex: number;
  callIndex: number;
  engineId: string;
  engineInput: EngineInput;
  engineOutput: EngineSuggestion;
  policyRule: string;
  floorTier: Tier;
  floorReason: string | null;
  previousModel: string | null;
  selectedModel: string;
  selectedEffort: ThinkingLevel;
  keyEnvName: string | null;
  switched: boolean;
  switchVetoedBy: string | null;
  isColdCache: boolean;
  stayVsSwitchEstimate: StayVsSwitchEstimate;
  reportedUsage: TokenUsageReport | null;
  taskOutcome?: string;
}

export interface ReceiptModelMixEntry {
  modelKey: string;
  calls: number;
  inputTokens: number;
  cachedReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  actualCostUsd: number;
  referenceCostUsd: number;
}

export interface TaskReceipt {
  sessionId: string;
  taskId: string;
  policyVersion: string;
  engineId: string;
  routingEnabled: boolean;
  totalCalls: number;
  subtaskCalls: number;
  switches: number;
  compactions: number;
  actualSpendUsd: number;
  referenceSpendUsd: number;
  referenceSplitUsd: {
    uncachedInput: number;
    cachedInput: number;
    cacheWrite: number;
    output: number;
  };
  estimatedPinnedACostUsd: number;
  estimatedPinnedALabel: string;
  cacheHitRate: number;
  medianLatencyMs: number | null;
  modelMix: ReceiptModelMixEntry[];
}
