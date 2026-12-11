import { existsSync, readFileSync } from "node:fs";
import { CacheTracker, estimateStayVsSwitch, modelKeyOf } from "./estimator.ts";
import { extractFilePathsFromText } from "./signals.ts";
import type {
  EngineInput,
  EngineSuggestion,
  ModelEndpointSpec,
  PriceSchedule,
  RoutingDecision,
  RoutingPolicy,
  SubTaskKind,
  Tier,
} from "./types.ts";
import { parseSimpleYaml } from "./yaml.ts";

const TIER_RANK: Record<Tier, number> = {
  economy: 0,
  standard: 1,
  strong: 2,
};

export function maxTier(a: Tier, b: Tier): Tier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

export function stepUpTier(tier: Tier, delta = 1): Tier {
  if (delta >= 2 || tier === "strong") return "strong";
  return tier === "economy" ? "standard" : "strong";
}

export function stepDownTier(tier: Tier): Tier {
  if (tier === "strong") return "standard";
  return "economy";
}

export function globToRegex(glob: string): RegExp {
  const norm = glob.replaceAll("\\", "/").replace(/^\.\//, "");
  let out = "^";
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  out += "$";
  return new RegExp(out, "i");
}

export function matchesSensitiveGlob(filePath: string, globs: string[]): string | null {
  const norm = filePath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
  if (!norm) return null;
  for (const glob of globs) {
    if (globToRegex(glob).test(norm)) {
      return glob;
    }
  }
  return null;
}

function assertObject(v: unknown, name: string): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    throw new Error(`Invalid policy section: ${name}`);
  }
  return v as Record<string, unknown>;
}

function assertNumber(v: unknown, name: string): number {
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new Error(`Invalid numeric policy field: ${name}`);
  }
  return v;
}

function assertString(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) {
    throw new Error(`Invalid string policy field: ${name}`);
  }
  return v;
}

function assertTier(v: unknown, name: string): Tier {
  if (v !== "economy" && v !== "standard" && v !== "strong") {
    throw new Error(`Invalid tier in policy field ${name}: ${String(v)}`);
  }
  return v;
}

function parsePriceSchedule(raw: unknown, name: string): PriceSchedule {
  const obj = assertObject(raw, name);
  return {
    input: assertNumber(obj.input, `${name}.input`),
    output: assertNumber(obj.output, `${name}.output`),
    cache_read: assertNumber(obj.cache_read, `${name}.cache_read`),
    cache_write: assertNumber(obj.cache_write, `${name}.cache_write`),
  };
}

function parseModelSpec(raw: unknown, name: string): ModelEndpointSpec {
  const obj = assertObject(raw, name);
  const spec: ModelEndpointSpec = {
    provider: assertString(obj.provider, `${name}.provider`),
    id: assertString(obj.id, `${name}.id`),
    thinking_level: assertString(obj.thinking_level, `${name}.thinking_level`) as ModelEndpointSpec["thinking_level"],
    context_window: assertNumber(obj.context_window, `${name}.context_window`),
    max_tokens: assertNumber(obj.max_tokens, `${name}.max_tokens`),
    cache_ttl_sec: assertNumber(obj.cache_ttl_sec, `${name}.cache_ttl_sec`),
    min_cache_tokens: assertNumber(obj.min_cache_tokens, `${name}.min_cache_tokens`),
    reference_prices_per_1m_usd: parsePriceSchedule(obj.reference_prices_per_1m_usd, `${name}.reference_prices_per_1m_usd`),
    actual_prices_per_1m_usd: parsePriceSchedule(obj.actual_prices_per_1m_usd, `${name}.actual_prices_per_1m_usd`),
  };
  if (Array.isArray(obj.key_env_pool)) {
    spec.key_env_pool = obj.key_env_pool.map((item, i) => assertString(item, `${name}.key_env_pool[${i}]`));
  }
  if (Array.isArray(obj.fallback_routes)) {
    spec.fallback_routes = obj.fallback_routes.map((item, i) => {
      const f = assertObject(item, `${name}.fallback_routes[${i}]`);
      return {
        provider: assertString(f.provider, `${name}.fallback_routes[${i}].provider`),
        id: assertString(f.id, `${name}.fallback_routes[${i}].id`),
        thinking_level: assertString(
          f.thinking_level,
          `${name}.fallback_routes[${i}].thinking_level`,
        ) as ModelEndpointSpec["thinking_level"],
        cache_ttl_sec: assertNumber(f.cache_ttl_sec, `${name}.fallback_routes[${i}].cache_ttl_sec`),
        min_cache_tokens: assertNumber(f.min_cache_tokens, `${name}.fallback_routes[${i}].min_cache_tokens`),
        reference_prices_per_1m_usd: parsePriceSchedule(
          f.reference_prices_per_1m_usd,
          `${name}.fallback_routes[${i}].reference_prices_per_1m_usd`,
        ),
        actual_prices_per_1m_usd: parsePriceSchedule(
          f.actual_prices_per_1m_usd,
          `${name}.fallback_routes[${i}].actual_prices_per_1m_usd`,
        ),
      };
    });
  }
  return spec;
}

export function validatePolicyObject(raw: Record<string, unknown>): RoutingPolicy {
  const modelsRaw = assertObject(raw.models, "models");
  const pinRaw = assertObject(raw.pin, "pin");
  const budgetsRaw = assertObject(raw.budgets, "budgets");
  const latencyRaw = assertObject(raw.latency, "latency");
  const floorsRaw = assertObject(raw.floors, "floors");
  const stepUpRaw = assertObject(raw.step_up, "step_up");
  const stepDownRaw = assertObject(raw.step_down, "step_down");
  const switchingRaw = assertObject(raw.switching, "switching");
  const failoverRaw = assertObject(raw.failover, "failover");
  const subtaskRaw = assertObject(floorsRaw.subtask_min_tier, "floors.subtask_min_tier");

  if (!Array.isArray(floorsRaw.sensitive_path_globs)) {
    throw new Error("Invalid floors.sensitive_path_globs");
  }

  return {
    version: assertString(raw.version, "version"),
    pricing_checked_at: assertString(raw.pricing_checked_at, "pricing_checked_at"),
    pin: {
      pi_package: assertString(pinRaw.pi_package, "pin.pi_package"),
      pi_version: assertString(pinRaw.pi_version, "pin.pi_version"),
      harbor_version: assertString(pinRaw.harbor_version, "pin.harbor_version"),
      harbor_agent: assertString(pinRaw.harbor_agent, "pin.harbor_agent"),
    },
    tiers: ["economy", "standard", "strong"],
    models: {
      economy: parseModelSpec(modelsRaw.economy, "models.economy"),
      standard: parseModelSpec(modelsRaw.standard, "models.standard"),
      strong: parseModelSpec(modelsRaw.strong, "models.strong"),
    },
    budgets: {
      max_reference_cost_usd_per_task: assertNumber(
        budgetsRaw.max_reference_cost_usd_per_task,
        "budgets.max_reference_cost_usd_per_task",
      ),
      warn_reference_cost_usd_per_task: assertNumber(
        budgetsRaw.warn_reference_cost_usd_per_task,
        "budgets.warn_reference_cost_usd_per_task",
      ),
      cap_tier_when_over_budget: assertTier(
        budgetsRaw.cap_tier_when_over_budget,
        "budgets.cap_tier_when_over_budget",
      ),
    },
    latency: {
      target_p50_ms: assertNumber(latencyRaw.target_p50_ms, "latency.target_p50_ms"),
      slow_call_threshold_ms: assertNumber(
        latencyRaw.slow_call_threshold_ms,
        "latency.slow_call_threshold_ms",
      ),
    },
    floors: {
      default_min_tier: assertTier(floorsRaw.default_min_tier, "floors.default_min_tier"),
      fail_closed_tier: assertTier(floorsRaw.fail_closed_tier, "floors.fail_closed_tier"),
      sensitive_path_globs: floorsRaw.sensitive_path_globs.map((g, i) =>
        assertString(g, `floors.sensitive_path_globs[${i}]`),
      ),
      sensitive_path_min_tier: assertTier(
        floorsRaw.sensitive_path_min_tier,
        "floors.sensitive_path_min_tier",
      ),
      subtask_min_tier: {
        architect: assertTier(subtaskRaw.architect, "floors.subtask_min_tier.architect"),
        security_review: assertTier(
          subtaskRaw.security_review,
          "floors.subtask_min_tier.security_review",
        ),
        review: assertTier(subtaskRaw.review, "floors.subtask_min_tier.review"),
        implement: assertTier(subtaskRaw.implement, "floors.subtask_min_tier.implement"),
        search_summary: assertTier(
          subtaskRaw.search_summary,
          "floors.subtask_min_tier.search_summary",
        ),
      },
    },
    step_up: {
      consecutive_command_failures_for_plus_one: assertNumber(
        stepUpRaw.consecutive_command_failures_for_plus_one,
        "step_up.consecutive_command_failures_for_plus_one",
      ),
      consecutive_command_failures_for_strong: assertNumber(
        stepUpRaw.consecutive_command_failures_for_strong,
        "step_up.consecutive_command_failures_for_strong",
      ),
      same_file_edits_for_plus_one: assertNumber(
        stepUpRaw.same_file_edits_for_plus_one,
        "step_up.same_file_edits_for_plus_one",
      ),
      consecutive_model_errors_for_plus_one: assertNumber(
        stepUpRaw.consecutive_model_errors_for_plus_one,
        "step_up.consecutive_model_errors_for_plus_one",
      ),
      turns_without_progress_for_plus_one: assertNumber(
        stepUpRaw.turns_without_progress_for_plus_one,
        "step_up.turns_without_progress_for_plus_one",
      ),
    },
    step_down: {
      clean_tool_successes_required: assertNumber(
        stepDownRaw.clean_tool_successes_required,
        "step_down.clean_tool_successes_required",
      ),
      compaction_summary_tier: assertTier(
        stepDownRaw.compaction_summary_tier,
        "step_down.compaction_summary_tier",
      ),
    },
    switching: {
      min_turns_between_non_error_switches: assertNumber(
        switchingRaw.min_turns_between_non_error_switches,
        "switching.min_turns_between_non_error_switches",
      ),
      expected_remaining_calls_for_payback: assertNumber(
        switchingRaw.expected_remaining_calls_for_payback,
        "switching.expected_remaining_calls_for_payback",
      ),
      assumed_output_tokens_per_call: assertNumber(
        switchingRaw.assumed_output_tokens_per_call,
        "switching.assumed_output_tokens_per_call",
      ),
      require_positive_amortized_savings_on_downgrade: Boolean(
        switchingRaw.require_positive_amortized_savings_on_downgrade,
      ),
    },
    failover: {
      backoff_base_ms: assertNumber(failoverRaw.backoff_base_ms, "failover.backoff_base_ms"),
      backoff_max_ms: assertNumber(failoverRaw.backoff_max_ms, "failover.backoff_max_ms"),
      max_retries_per_turn: assertNumber(
        failoverRaw.max_retries_per_turn,
        "failover.max_retries_per_turn",
      ),
      on_413_action: assertString(failoverRaw.on_413_action, "failover.on_413_action"),
      on_429_action: assertString(failoverRaw.on_429_action, "failover.on_429_action"),
      on_503_retries_before_failover: assertNumber(
        failoverRaw.on_503_retries_before_failover,
        "failover.on_503_retries_before_failover",
      ),
    },
  };
}

export const FAIL_CLOSED_FALLBACK_POLICY: RoutingPolicy = {
  version: "1.0.0-failclosed",
  pricing_checked_at: "2026-12-11",
  pin: {
    pi_package: "@earendil-works/pi-coding-agent",
    pi_version: "1.8.0",
    harbor_version: "0.28.0",
    harbor_agent: "pi",
  },
  tiers: ["economy", "standard", "strong"],
  models: {
    economy: {
      provider: "openrouter",
      id: "nvidia/nemotron-3-ultra-550b-a55b:free",
      thinking_level: "medium",
      context_window: 1000000,
      max_tokens: 32768,
      cache_ttl_sec: 300,
      min_cache_tokens: 512,
      reference_prices_per_1m_usd: { input: 0.3, output: 1.2, cache_read: 0.06, cache_write: 0 },
      actual_prices_per_1m_usd: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    },
    standard: {
      provider: "google",
      id: "gemini-3-flash-preview",
      thinking_level: "medium",
      context_window: 1048576,
      max_tokens: 65536,
      cache_ttl_sec: 1800,
      min_cache_tokens: 1024,
      reference_prices_per_1m_usd: { input: 0.5, output: 3.0, cache_read: 0.05, cache_write: 0 },
      actual_prices_per_1m_usd: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      key_env_pool: ["GEMINI_API_KEY_2", "GEMINI_API_KEY_1", "GEMINI_API_KEY_3", "GEMINI_API_KEY"],
    },
    strong: {
      provider: "google",
      id: "gemini-4-hydrogen",
      thinking_level: "high",
      context_window: 1048576,
      max_tokens: 65536,
      cache_ttl_sec: 1800,
      min_cache_tokens: 1024,
      reference_prices_per_1m_usd: { input: 1.5, output: 7.5, cache_read: 0.075, cache_write: 0 },
      actual_prices_per_1m_usd: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      key_env_pool: ["GEMINI_API_KEY_2", "GEMINI_API_KEY_1", "GEMINI_API_KEY_3", "GEMINI_API_KEY"],
    },
  },
  budgets: {
    max_reference_cost_usd_per_task: 1.5,
    warn_reference_cost_usd_per_task: 0.75,
    cap_tier_when_over_budget: "economy",
  },
  latency: { target_p50_ms: 8000, slow_call_threshold_ms: 20000 },
  floors: {
    default_min_tier: "strong",
    fail_closed_tier: "strong",
    sensitive_path_globs: ["**/payments/**", "**/auth/**", "**/ledger/**"],
    sensitive_path_min_tier: "strong",
    subtask_min_tier: {
      architect: "strong",
      security_review: "strong",
      review: "strong",
      implement: "strong",
      search_summary: "strong",
    },
  },
  step_up: {
    consecutive_command_failures_for_plus_one: 2,
    consecutive_command_failures_for_strong: 3,
    same_file_edits_for_plus_one: 3,
    consecutive_model_errors_for_plus_one: 2,
    turns_without_progress_for_plus_one: 4,
  },
  step_down: { clean_tool_successes_required: 3, compaction_summary_tier: "economy" },
  switching: {
    min_turns_between_non_error_switches: 2,
    expected_remaining_calls_for_payback: 3,
    assumed_output_tokens_per_call: 500,
    require_positive_amortized_savings_on_downgrade: true,
  },
  failover: {
    backoff_base_ms: 750,
    backoff_max_ms: 4000,
    max_retries_per_turn: 4,
    on_413_action: "switch_provider_to_higher_context",
    on_429_action: "rotate_key_then_failover_provider",
    on_503_retries_before_failover: 1,
  },
};

export interface LoadedPolicy {
  policy: RoutingPolicy;
  failClosedReason: string | null;
  sourcePath: string;
}

export function loadRoutingPolicy(policyPath: string): LoadedPolicy {
  if (!existsSync(policyPath)) {
    return {
      policy: FAIL_CLOSED_FALLBACK_POLICY,
      failClosedReason: `Policy file missing at ${policyPath}; failing closed to strong tier.`,
      sourcePath: policyPath,
    };
  }
  try {
    const raw = parseSimpleYaml(readFileSync(policyPath, "utf-8"));
    return {
      policy: validatePolicyObject(raw),
      failClosedReason: null,
      sourcePath: policyPath,
    };
  } catch (error) {
    return {
      policy: FAIL_CLOSED_FALLBACK_POLICY,
      failClosedReason: `Policy validation error (${error instanceof Error ? error.message : String(error)}); failing closed to strong tier.`,
      sourcePath: policyPath,
    };
  }
}

export interface PolicyEvaluationContext {
  policy: RoutingPolicy;
  failClosedReason: string | null;
  tracker: CacheTracker;
  keyHealth?: KeyHealthTracker;
  input: EngineInput;
  suggestion: EngineSuggestion;
  cumulativeReferenceCostUsd: number;
  lastNonErrorSwitchTurn: number | null;
  googleKeyCursor: number;
  failedErrorMessage?: string;
  failedHttpStatus?: number | null;
  retryAttemptInTurn: number;
  env: Record<string, string | undefined>;
  availableChecker?: (provider: string, id: string) => boolean;
  relevantFiles?: string[];
  nowMs?: number;
}

export class KeyHealthTracker {
  private readonly recentCalls = new Map<string, number[]>();
  private readonly cooldownUntil = new Map<string, number>();

  private bucketKey(keyEnvName: string, modelId: string): string {
    return `${keyEnvName}::${modelId}`;
  }

  private pruneAndCount(bucket: string, nowMs: number, windowMs = 62_000): number {
    const arr = this.recentCalls.get(bucket);
    if (!arr || arr.length === 0) return 0;
    const cutoff = nowMs - windowMs;
    const fresh = arr.filter((t) => t > cutoff);
    if (fresh.length !== arr.length) {
      this.recentCalls.set(bucket, fresh);
    }
    return fresh.length;
  }

  recordCall(keyEnvName: string, modelId: string, nowMs = Date.now()): void {
    const b = this.bucketKey(keyEnvName, modelId);
    this.pruneAndCount(b, nowMs);
    const arr = this.recentCalls.get(b) ?? [];
    arr.push(nowMs);
    this.recentCalls.set(b, arr);
  }

  markCooldown(keyEnvName: string, modelId: string, cooldownMs: number, nowMs = Date.now()): void {
    const b = this.bucketKey(keyEnvName, modelId);
    const until = nowMs + Math.max(1_000, cooldownMs);
    const prev = this.cooldownUntil.get(b) ?? 0;
    if (until > prev) {
      this.cooldownUntil.set(b, until);
    }
  }

  isCoolingDown(keyEnvName: string, modelId: string, nowMs = Date.now()): boolean {
    const b = this.bucketKey(keyEnvName, modelId);
    return nowMs < (this.cooldownUntil.get(b) ?? 0);
  }

  getCooldownUntil(keyEnvName: string, modelId: string): number {
    return this.cooldownUntil.get(this.bucketKey(keyEnvName, modelId)) ?? 0;
  }

  pickHealthyKey(
    pool: readonly string[],
    modelId: string,
    cursor: number,
    maxRpmSoft = 4,
    nowMs = Date.now(),
  ): { keyEnvName: string | null; keyIndex: number; allCooling: boolean; allHotOrCooling: boolean } {
    if (pool.length === 0) {
      return { keyEnvName: null, keyIndex: cursor, allCooling: true, allHotOrCooling: true };
    }
    const startIdx = ((cursor % pool.length) + pool.length) % pool.length;

    // 1. Prefer keeping current key while uncooled and under soft RPM threshold (preserves implicit prefix cache).
    // 2. Otherwise rotate to first uncooled key under soft RPM threshold.
    for (let off = 0; off < pool.length; off++) {
      const idx = (startIdx + off) % pool.length;
      const candidate = pool[idx];
      const cooling = this.isCoolingDown(candidate, modelId, nowMs);
      const count = this.pruneAndCount(this.bucketKey(candidate, modelId), nowMs);
      if (!cooling && count < maxRpmSoft) {
        return { keyEnvName: candidate, keyIndex: idx, allCooling: false, allHotOrCooling: false };
      }
    }

    // 3. No key is under soft RPM limit; pick uncooled key with lowest recent count.
    let bestUncooledIdx = -1;
    let bestCount = Infinity;
    for (let off = 0; off < pool.length; off++) {
      const idx = (startIdx + off) % pool.length;
      const candidate = pool[idx];
      if (this.isCoolingDown(candidate, modelId, nowMs)) continue;
      const count = this.pruneAndCount(this.bucketKey(candidate, modelId), nowMs);
      if (count < bestCount) {
        bestCount = count;
        bestUncooledIdx = idx;
      }
    }
    if (bestUncooledIdx >= 0) {
      return {
        keyEnvName: pool[bestUncooledIdx],
        keyIndex: bestUncooledIdx,
        allCooling: false,
        allHotOrCooling: true,
      };
    }

    // 4. All keys are in hard cooldown; pick the one whose cooldown expires soonest.
    let soonestIdx = startIdx;
    let soonestUntil = Infinity;
    for (let off = 0; off < pool.length; off++) {
      const idx = (startIdx + off) % pool.length;
      const until = this.cooldownUntil.get(this.bucketKey(pool[idx], modelId)) ?? 0;
      if (until < soonestUntil) {
        soonestUntil = until;
        soonestIdx = idx;
      }
    }
    return {
      keyEnvName: pool[soonestIdx],
      keyIndex: soonestIdx,
      allCooling: true,
      allHotOrCooling: true,
    };
  }
}

export function classifyHttpFailure(
  status?: number | null,
  errorText?: string,
): "413" | "429" | "403" | "503" | "other" | null {
  if (status === 413 || (errorText && /\b413\b|payload too large|entity too large/i.test(errorText))) {
    return "413";
  }
  if (
    status === 429 ||
    (errorText && /\b429\b|rate limit|quota|too many requests|resource_exhausted/i.test(errorText))
  ) {
    return "429";
  }
  if (
    status === 402 ||
    status === 403 ||
    (errorText &&
      /^\s*(?:HTTP\s*)?40[23]\b|\b40[23]:\s*\{|"message"\s*:\s*"Forbidden"|payment required|insufficient.*credit/i.test(
        errorText,
      ))
  ) {
    return "403";
  }
  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (errorText &&
      /\b50[0234]\b|high demand|overloaded|temporarily unavailable|headers timeout|UND_ERR_|fetch failed|timed out|timeout|ECONNRESET|socket hang up/i.test(
        errorText,
      ))
  ) {
    return "503";
  }
  if (status && status >= 400) return "other";
  if (errorText) return "other";
  return null;
}

export class PolicyEnforcer {
  computeFloor(
    policy: RoutingPolicy,
    input: EngineInput,
    relevantFiles: string[] = [],
  ): { floorTier: Tier; floorReason: string | null } {
    let floorTier: Tier = policy.floors.default_min_tier;
    let floorReason: string | null = null;

    if (input.level === "subtask" && input.subtaskKind) {
      const subFloor = policy.floors.subtask_min_tier[input.subtaskKind as SubTaskKind];
      if (subFloor && TIER_RANK[subFloor] > TIER_RANK[floorTier]) {
        floorTier = subFloor;
        floorReason = `subtask_floor:${input.subtaskKind}->${subFloor}`;
      }
    }

    const candidates = new Set<string>([
      ...input.signals.touchedFiles,
      ...relevantFiles,
      ...extractFilePathsFromText(input.promptText),
    ]);
    for (const filePath of candidates) {
      const matched = matchesSensitiveGlob(filePath, policy.floors.sensitive_path_globs);
      if (matched) {
        floorTier = maxTier(floorTier, policy.floors.sensitive_path_min_tier);
        floorReason = `sensitive_path:${filePath}(${matched})`;
        break;
      }
    }

    return { floorTier, floorReason };
  }

  decide(ctx: PolicyEvaluationContext): { decision: RoutingDecision; nextGoogleKeyCursor: number } {
    const {
      policy,
      failClosedReason,
      tracker,
      keyHealth,
      input,
      suggestion,
      cumulativeReferenceCostUsd,
      lastNonErrorSwitchTurn,
      googleKeyCursor,
      failedErrorMessage,
      failedHttpStatus,
      retryAttemptInTurn,
      env,
      availableChecker,
      relevantFiles = [],
      nowMs = Date.now(),
    } = ctx;

    const isAuthAvailable = (provider: string, id: string): boolean => {
      if (availableChecker) return availableChecker(provider, id);
      if (provider === "openrouter") return Boolean(env.OPENROUTER_API_KEY);
      if (provider === "requesty") return Boolean(env.REQUESTY_API_KEY);
      if (provider === "google") {
        const pool = policy.models.strong.key_env_pool ?? ["GEMINI_API_KEY"];
        return pool.some((k) => Boolean(env[k])) || Boolean(env.GEMINI_API_KEY);
      }
      return true;
    };

    const dedupePool = (names: readonly string[] | undefined): string[] => {
      const seenValues = new Set<string>();
      const out: string[] = [];
      for (const name of names ?? ["GEMINI_API_KEY"]) {
        const val = env[name]?.trim();
        if (!val || seenValues.has(val)) continue;
        seenValues.add(val);
        out.push(name);
      }
      return out;
    };

    const isAvailable = (provider: string, id: string): boolean => {
      if (!isAuthAvailable(provider, id)) return false;
      if (!keyHealth) return true;
      if (provider === "openrouter") {
        return !keyHealth.isCoolingDown("OPENROUTER_API_KEY", id, nowMs);
      }
      if (provider === "requesty") {
        return !keyHealth.isCoolingDown("REQUESTY_API_KEY", id, nowMs);
      }
      if (provider === "google") {
        const spec = this.findSpecByModelKey(policy, modelKeyOf(provider, id));
        const pool = dedupePool(spec?.key_env_pool ?? policy.models.strong.key_env_pool);
        return pool.some((k) => !keyHealth.isCoolingDown(k, id, nowMs));
      }
      return true;
    };

    const resolveKeyForProvider = (
      spec: ModelEndpointSpec,
      cursor: number,
    ): { keyEnvName: string | null; selectedCursor: number; allCooling: boolean; poolSize: number } => {
      if (spec.provider !== "google") {
        return {
          keyEnvName: spec.provider === "openrouter" ? "OPENROUTER_API_KEY" : "REQUESTY_API_KEY",
          selectedCursor: cursor,
          allCooling: false,
          poolSize: 1,
        };
      }
      const pool = dedupePool(
        spec.key_env_pool ?? (spec.provider === "google" ? policy.models.strong.key_env_pool : undefined),
      );
      if (pool.length === 0) return { keyEnvName: null, selectedCursor: cursor, allCooling: true, poolSize: 0 };
      if (keyHealth) {
        const picked = keyHealth.pickHealthyKey(pool, spec.id, cursor, 4, nowMs);
        return {
          keyEnvName: picked.keyEnvName,
          selectedCursor: picked.keyIndex,
          allCooling: picked.allCooling,
          poolSize: pool.length,
        };
      }
      const normIdx = ((cursor % pool.length) + pool.length) % pool.length;
      return { keyEnvName: pool[normIdx], selectedCursor: normIdx, allCooling: false, poolSize: pool.length };
    };

    const { floorTier, floorReason: computedFloorReason } = this.computeFloor(
      policy,
      input,
      relevantFiles,
    );
    const activeFloorTier = failClosedReason ? maxTier(floorTier, policy.floors.fail_closed_tier) : floorTier;
    const floorReason = failClosedReason ?? computedFloorReason;

    // 1. Direct compaction summaries route to cheapest viable model outside conversation cache.
    if (input.reason === "direct") {
      const tier = policy.step_down.compaction_summary_tier;
      const spec = policy.models[tier];
      const chosen = this.pickAvailableSpecOrFallback(policy, tier, isAvailable);
      const { keyEnvName } = resolveKeyForProvider(chosen.spec, googleKeyCursor);
      const est = estimateStayVsSwitch({
        policy,
        tracker,
        currentSpec: null,
        targetSpec: chosen.spec,
        prefixTokens: input.estimatedPrefixTokens,
        newTokens: input.estimatedNewTokens,
        expectedRemainingCalls: 1,
        nowMs,
      });
      return {
        decision: {
          tier: chosen.tier,
          provider: chosen.spec.provider,
          modelId: chosen.spec.id,
          thinkingLevel: chosen.spec.thinking_level,
          keyEnvName,
          policyRule: "compaction_direct_economy",
          floorTier: activeFloorTier,
          floorReason,
          switched: Boolean(input.currentModelKey && input.currentModelKey !== modelKeyOf(chosen.spec.provider, chosen.spec.id)),
          switchVetoedBy: null,
          isColdCache: true,
          estimate: est,
          backupFailoverUsed: chosen.usedBackup,
        },
        nextGoogleKeyCursor: googleKeyCursor,
      };
    }

    // 2. Retry / HTTP error handling (`413`, `429`, `403`/`402`, `503`) bypasses normal hysteresis.
    const failureKind =
      input.reason === "retry"
        ? classifyHttpFailure(failedHttpStatus ?? input.signals.lastHttpStatus, failedErrorMessage ?? input.signals.lastErrorText)
        : null;

    let nextCursor = googleKeyCursor;

    if (input.reason === "retry" && failureKind !== null) {
      const baseTier = maxTier(input.currentTier ?? suggestion.suggestedTier, activeFloorTier);
      if (failureKind === "429" || failureKind === "403") {
        const tag = failureKind;
        if ((input.currentModelKey ?? "").startsWith("google/")) {
          const spec = policy.models[baseTier];
          const rotated = resolveKeyForProvider(spec, googleKeyCursor + 1);
          const canRotateKey =
            rotated.poolSize > 1 &&
            retryAttemptInTurn < rotated.poolSize &&
            (!keyHealth || !rotated.allCooling);
          if (canRotateKey && rotated.keyEnvName) {
            nextCursor = rotated.selectedCursor;
            const est = estimateStayVsSwitch({
              policy,
              tracker,
              currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
              targetSpec: spec,
              prefixTokens: input.estimatedPrefixTokens,
              newTokens: input.estimatedNewTokens,
              expectedRemainingCalls: suggestion.expectedRemainingCalls,
              nowMs,
            });
            return {
              decision: {
                tier: baseTier,
                provider: spec.provider,
                modelId: spec.id,
                thinkingLevel: spec.thinking_level,
                keyEnvName: rotated.keyEnvName,
                policyRule: `failover_${tag}_rotate_project_key`,
                floorTier: activeFloorTier,
                floorReason,
                switched: false,
                switchVetoedBy: null,
                isColdCache: true,
                estimate: est,
                backupFailoverUsed: true,
              },
              nextGoogleKeyCursor: nextCursor,
            };
          }
          // All Google project keys exhausted/cooling -> step across model/provider.
          const altTier: Tier = baseTier === "strong" ? "standard" : maxTier("economy", activeFloorTier);
          const alt = this.pickAlternateProviderSpec(policy, altTier, input.currentModelKey, isAvailable, activeFloorTier);
          const resolvedAlt = resolveKeyForProvider(alt.spec, nextCursor);
          return {
            decision: {
              tier: alt.tier,
              provider: alt.spec.provider,
              modelId: alt.spec.id,
              thinkingLevel: alt.spec.thinking_level,
              keyEnvName: resolvedAlt.keyEnvName,
              policyRule: `failover_${tag}_cross_model_or_provider`,
              floorTier: activeFloorTier,
              floorReason,
              switched: true,
              switchVetoedBy: null,
              isColdCache: true,
              estimate: estimateStayVsSwitch({
                policy,
                tracker,
                currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
                targetSpec: alt.spec,
                prefixTokens: input.estimatedPrefixTokens,
                newTokens: input.estimatedNewTokens,
                expectedRemainingCalls: suggestion.expectedRemainingCalls,
                nowMs,
              }),
              backupFailoverUsed: true,
            },
            nextGoogleKeyCursor: alt.spec.provider === "google" ? resolvedAlt.selectedCursor : nextCursor,
          };
        }

        // OpenRouter or Requesty 429/403/402 -> fail over to alternate provider or promote.
        const alt = this.pickAlternateProviderSpec(policy, baseTier, input.currentModelKey, isAvailable, activeFloorTier);
        const resolvedAlt = resolveKeyForProvider(alt.spec, nextCursor);
        return {
          decision: {
            tier: alt.tier,
            provider: alt.spec.provider,
            modelId: alt.spec.id,
            thinkingLevel: alt.spec.thinking_level,
            keyEnvName: resolvedAlt.keyEnvName,
            policyRule: tag === "429" ? "failover_429_economy_provider_switch" : "failover_403_provider_switch",
            floorTier: activeFloorTier,
            floorReason,
            switched: modelKeyOf(alt.spec.provider, alt.spec.id) !== input.currentModelKey,
            switchVetoedBy: null,
            isColdCache: true,
            estimate: estimateStayVsSwitch({
              policy,
              tracker,
              currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
              targetSpec: alt.spec,
              prefixTokens: input.estimatedPrefixTokens,
              newTokens: input.estimatedNewTokens,
              expectedRemainingCalls: suggestion.expectedRemainingCalls,
              nowMs,
            }),
            backupFailoverUsed: true,
          },
          nextGoogleKeyCursor: alt.spec.provider === "google" ? resolvedAlt.selectedCursor : nextCursor,
        };
      }

      if (failureKind === "503") {
        const isSlowOutage = (input.signals.lastLatencyMs ?? 0) >= policy.latency.slow_call_threshold_ms;
        if ((input.currentModelKey ?? "").startsWith("google/")) {
          const spec = this.findSpecByModelKey(policy, input.currentModelKey) ?? policy.models[baseTier];
          const rotated = resolveKeyForProvider(spec, googleKeyCursor + 1);
          const canRotateKey =
            !isSlowOutage &&
            rotated.poolSize > 0 &&
            retryAttemptInTurn <= policy.failover.on_503_retries_before_failover &&
            (!keyHealth || !rotated.allCooling);
          if (canRotateKey && rotated.keyEnvName) {
            nextCursor = rotated.selectedCursor;
            return {
              decision: {
                tier: baseTier,
                provider: spec.provider,
                modelId: spec.id,
                thinkingLevel: spec.thinking_level,
                keyEnvName: rotated.keyEnvName,
                policyRule: "failover_503_rotate_key_retry",
                floorTier: activeFloorTier,
                floorReason,
                switched: false,
                switchVetoedBy: null,
                isColdCache: true,
                estimate: estimateStayVsSwitch({
                  policy,
                  tracker,
                  currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
                  targetSpec: spec,
                  prefixTokens: input.estimatedPrefixTokens,
                  newTokens: input.estimatedNewTokens,
                  expectedRemainingCalls: suggestion.expectedRemainingCalls,
                  nowMs,
                }),
                backupFailoverUsed: true,
              },
              nextGoogleKeyCursor: nextCursor,
            };
          }
          // Repeated 503 or slow/hung stall -> switch immediately to backup model/tier.
          const fallbackTier: Tier =
            baseTier === "strong" ? "standard" : maxTier("standard", activeFloorTier);
          const alt =
            modelKeyOf(policy.models[fallbackTier].provider, policy.models[fallbackTier].id) !==
            input.currentModelKey &&
            isAvailable(policy.models[fallbackTier].provider, policy.models[fallbackTier].id)
              ? { tier: fallbackTier, spec: policy.models[fallbackTier], usedBackup: true }
              : this.pickAlternateProviderSpec(policy, fallbackTier, input.currentModelKey, isAvailable, activeFloorTier);
          const resolvedAlt = resolveKeyForProvider(alt.spec, nextCursor);
          return {
            decision: {
              tier: alt.tier,
              provider: alt.spec.provider,
              modelId: alt.spec.id,
              thinkingLevel: alt.spec.thinking_level,
              keyEnvName: resolvedAlt.keyEnvName,
              policyRule: "failover_503_fallback_model",
              floorTier: activeFloorTier,
              floorReason,
              switched: modelKeyOf(alt.spec.provider, alt.spec.id) !== input.currentModelKey,
              switchVetoedBy: null,
              isColdCache: true,
              estimate: estimateStayVsSwitch({
                policy,
                tracker,
                currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
                targetSpec: alt.spec,
                prefixTokens: input.estimatedPrefixTokens,
                newTokens: input.estimatedNewTokens,
                expectedRemainingCalls: suggestion.expectedRemainingCalls,
                nowMs,
              }),
              backupFailoverUsed: true,
            },
            nextGoogleKeyCursor: alt.spec.provider === "google" ? resolvedAlt.selectedCursor : nextCursor,
          };
        }
        const alt = this.pickAlternateProviderSpec(policy, baseTier, input.currentModelKey, isAvailable, activeFloorTier);
        const resolvedAlt = resolveKeyForProvider(alt.spec, nextCursor);
        return {
          decision: {
            tier: alt.tier,
            provider: alt.spec.provider,
            modelId: alt.spec.id,
            thinkingLevel: alt.spec.thinking_level,
            keyEnvName: resolvedAlt.keyEnvName,
            policyRule: "failover_503_fallback_model",
            floorTier: activeFloorTier,
            floorReason,
            switched: modelKeyOf(alt.spec.provider, alt.spec.id) !== input.currentModelKey,
            switchVetoedBy: null,
            isColdCache: true,
            estimate: estimateStayVsSwitch({
              policy,
              tracker,
              currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
              targetSpec: alt.spec,
              prefixTokens: input.estimatedPrefixTokens,
              newTokens: input.estimatedNewTokens,
              expectedRemainingCalls: suggestion.expectedRemainingCalls,
              nowMs,
            }),
            backupFailoverUsed: true,
          },
          nextGoogleKeyCursor: alt.spec.provider === "google" ? resolvedAlt.selectedCursor : nextCursor,
        };
      }

      if (failureKind === "413") {
        const targetTier = maxTier("standard", activeFloorTier);
        const alt = this.pickAlternateProviderSpec(policy, targetTier, input.currentModelKey, isAvailable, activeFloorTier);
        const { keyEnvName } = resolveKeyForProvider(alt.spec, nextCursor);
        return {
          decision: {
            tier: alt.tier,
            provider: alt.spec.provider,
            modelId: alt.spec.id,
            thinkingLevel: alt.spec.thinking_level,
            keyEnvName,
            policyRule: "failover_413_switch_provider",
            floorTier: activeFloorTier,
            floorReason,
            switched: modelKeyOf(alt.spec.provider, alt.spec.id) !== input.currentModelKey,
            switchVetoedBy: null,
            isColdCache: true,
            estimate: estimateStayVsSwitch({
              policy,
              tracker,
              currentSpec: this.findSpecByModelKey(policy, input.currentModelKey),
              targetSpec: alt.spec,
              prefixTokens: input.estimatedPrefixTokens,
              newTokens: input.estimatedNewTokens,
              expectedRemainingCalls: suggestion.expectedRemainingCalls,
              nowMs,
            }),
            backupFailoverUsed: true,
          },
          nextGoogleKeyCursor: nextCursor,
        };
      }
    }

    // 3. Normal decision: start from engine suggestion, enforce floor, step-up signals, budget, step-down, and stay-vs-switch!
    let chosenTier: Tier = maxTier(suggestion.suggestedTier, activeFloorTier);
    let policyRule =
      TIER_RANK[chosenTier] > TIER_RANK[suggestion.suggestedTier]
        ? `floor_enforced:${floorReason ?? activeFloorTier}`
        : `engine_advice:${suggestion.engineId}`;

    const curTier = input.currentTier;
    const s = input.signals;
    const stepUpActive =
      s.consecutiveCommandFailures >= policy.step_up.consecutive_command_failures_for_plus_one ||
      s.maxSameFileEdits >= policy.step_up.same_file_edits_for_plus_one ||
      s.consecutiveModelErrors >= policy.step_up.consecutive_model_errors_for_plus_one ||
      s.turnsWithoutProgress >= policy.step_up.turns_without_progress_for_plus_one;

    if (s.consecutiveCommandFailures >= policy.step_up.consecutive_command_failures_for_strong) {
      if (chosenTier !== "strong") {
        chosenTier = "strong";
        policyRule = "step_up_command_failures_strong";
      }
    } else if (stepUpActive) {
      const base = curTier ?? chosenTier;
      const stepped = stepUpTier(base, 1);
      if (TIER_RANK[stepped] > TIER_RANK[chosenTier]) {
        chosenTier = stepped;
        if (s.consecutiveCommandFailures >= policy.step_up.consecutive_command_failures_for_plus_one) {
          policyRule = "step_up_command_failures";
        } else if (s.maxSameFileEdits >= policy.step_up.same_file_edits_for_plus_one) {
          policyRule = "step_up_same_file_edits";
        } else if (s.consecutiveModelErrors >= policy.step_up.consecutive_model_errors_for_plus_one) {
          policyRule = "step_up_model_errors";
        } else {
          policyRule = "step_up_no_progress";
        }
      }
    }

    // Budget ceiling (never violates sensitive floor).
    if (
      cumulativeReferenceCostUsd >= policy.budgets.max_reference_cost_usd_per_task &&
      TIER_RANK[chosenTier] > TIER_RANK[maxTier(policy.budgets.cap_tier_when_over_budget, activeFloorTier)]
    ) {
      chosenTier = maxTier(policy.budgets.cap_tier_when_over_budget, activeFloorTier);
      policyRule = "budget_ceiling_cap";
    }

    // Explicit step-down gate: cannot step down unless clean successes met AND no active step-up.
    if (curTier && TIER_RANK[chosenTier] < TIER_RANK[curTier]) {
      if (stepUpActive || s.consecutiveCleanTools < policy.step_down.clean_tool_successes_required) {
        chosenTier = curTier;
        policyRule = "hold_step_down_clean_threshold_unmet";
      }
    }

    const soonestCooldownUntil = (provider: string, id: string): number => {
      if (!keyHealth) return 0;
      if (provider === "openrouter") return keyHealth.getCooldownUntil("OPENROUTER_API_KEY", id);
      if (provider === "requesty") return keyHealth.getCooldownUntil("REQUESTY_API_KEY", id);
      if (provider === "google") {
        const spec = this.findSpecByModelKey(policy, modelKeyOf(provider, id));
        const pool = dedupePool(spec?.key_env_pool ?? policy.models.strong.key_env_pool);
        return pool.length > 0 ? Math.min(...pool.map((k) => keyHealth.getCooldownUntil(k, id))) : Infinity;
      }
      return 0;
    };

    const currentSpec = this.findSpecByModelKey(policy, input.currentModelKey);
    let resolvedTarget = this.pickAvailableSpecOrFallback(policy, chosenTier, isAvailable);
    if (!isAvailable(resolvedTarget.spec.provider, resolvedTarget.spec.id)) {
      let bestUntil = Infinity;
      for (const t of [chosenTier, "standard", "strong", "economy"] as Tier[]) {
        const cand = this.pickAvailableSpecOrFallback(policy, t, (p, id) => {
          if (!isAuthAvailable(p, id)) return false;
          return soonestCooldownUntil(p, id) < bestUntil;
        });
        const until = soonestCooldownUntil(cand.spec.provider, cand.spec.id);
        if (isAuthAvailable(cand.spec.provider, cand.spec.id) && until < bestUntil) {
          bestUntil = until;
          resolvedTarget = cand;
        }
      }
      if (!isAuthAvailable(resolvedTarget.spec.provider, resolvedTarget.spec.id)) {
        resolvedTarget = this.pickAvailableSpecOrFallback(policy, chosenTier, isAuthAvailable);
      }
    }
    chosenTier = resolvedTarget.tier;
    let targetSpec = resolvedTarget.spec;
    let switchVetoedBy: string | null = null;

    const targetKey = modelKeyOf(targetSpec.provider, targetSpec.id);
    const isSwitching = Boolean(input.currentModelKey && targetKey !== input.currentModelKey);

    let estimate = estimateStayVsSwitch({
      policy,
      tracker,
      currentSpec,
      targetSpec,
      prefixTokens: input.estimatedPrefixTokens,
      newTokens: input.estimatedNewTokens,
      expectedRemainingCalls: suggestion.expectedRemainingCalls,
      nowMs,
    });

    // Switch hysteresis & warm-cache stay-vs-switch protection on non-error switches.
    if (isSwitching && currentSpec && curTier && input.level !== "subtask") {
      const turnsSinceSwitch =
        lastNonErrorSwitchTurn === null ? Infinity : input.signals.turnIndex - lastNonErrorSwitchTurn;
      const isDowngrade = TIER_RANK[chosenTier] < TIER_RANK[curTier];

      if (
        !stepUpActive &&
        turnsSinceSwitch < policy.switching.min_turns_between_non_error_switches
      ) {
        chosenTier = curTier;
        targetSpec = currentSpec;
        switchVetoedBy = "cooldown_min_turns";
        policyRule = "veto_switch_cooldown";
      } else if (
        isDowngrade &&
        policy.switching.require_positive_amortized_savings_on_downgrade &&
        !estimate.paybackPasses
      ) {
        chosenTier = curTier;
        targetSpec = currentSpec;
        switchVetoedBy = "negative_cache_payback";
        policyRule = "veto_negative_payback";
      }

      if (switchVetoedBy) {
        estimate = estimateStayVsSwitch({
          policy,
          tracker,
          currentSpec,
          targetSpec,
          prefixTokens: input.estimatedPrefixTokens,
          newTokens: input.estimatedNewTokens,
          expectedRemainingCalls: suggestion.expectedRemainingCalls,
          nowMs,
        });
      }
    }

    const finalKey = modelKeyOf(targetSpec.provider, targetSpec.id);
    const switched = Boolean(input.currentModelKey && finalKey !== input.currentModelKey);
    const targetWarm = tracker.isWarm(finalKey, targetSpec, input.estimatedPrefixTokens, nowMs);
    const resolvedKey = resolveKeyForProvider(targetSpec, nextCursor);
    if (targetSpec.provider === "google") {
      nextCursor = resolvedKey.selectedCursor;
    }

    return {
      decision: {
        tier: chosenTier,
        provider: targetSpec.provider,
        modelId: targetSpec.id,
        thinkingLevel:
          TIER_RANK[chosenTier] > TIER_RANK[suggestion.suggestedTier]
            ? targetSpec.thinking_level
            : suggestion.suggestedEffort || targetSpec.thinking_level,
        keyEnvName: resolvedKey.keyEnvName,
        policyRule,
        floorTier: activeFloorTier,
        floorReason,
        switched,
        switchVetoedBy,
        isColdCache: !targetWarm.warm,
        estimate,
        backupFailoverUsed: resolvedTarget.usedBackup,
      },
      nextGoogleKeyCursor: nextCursor,
    };
  }

  private findSpecByModelKey(policy: RoutingPolicy, modelKey?: string): ModelEndpointSpec | null {
    if (!modelKey) return null;
    for (const tier of policy.tiers) {
      const m = policy.models[tier];
      if (modelKeyOf(m.provider, m.id) === modelKey) return m;
      for (const fb of m.fallback_routes ?? []) {
        if (modelKeyOf(fb.provider, fb.id) === modelKey) {
          return {
            ...m,
            provider: fb.provider,
            id: fb.id,
            thinking_level: fb.thinking_level,
            cache_ttl_sec: fb.cache_ttl_sec,
            min_cache_tokens: fb.min_cache_tokens,
            reference_prices_per_1m_usd: fb.reference_prices_per_1m_usd,
            actual_prices_per_1m_usd: fb.actual_prices_per_1m_usd,
          };
        }
      }
    }
    return null;
  }

  private pickAvailableSpecOrFallback(
    policy: RoutingPolicy,
    tier: Tier,
    isAvailable: (provider: string, id: string) => boolean,
  ): { tier: Tier; spec: ModelEndpointSpec; usedBackup: boolean } {
    const primary = policy.models[tier];
    if (isAvailable(primary.provider, primary.id)) {
      return { tier, spec: primary, usedBackup: false };
    }
    for (const fb of primary.fallback_routes ?? []) {
      if (isAvailable(fb.provider, fb.id)) {
        return {
          tier,
          spec: {
            ...primary,
            provider: fb.provider,
            id: fb.id,
            thinking_level: fb.thinking_level,
            cache_ttl_sec: fb.cache_ttl_sec,
            min_cache_tokens: fb.min_cache_tokens,
            reference_prices_per_1m_usd: fb.reference_prices_per_1m_usd,
            actual_prices_per_1m_usd: fb.actual_prices_per_1m_usd,
          },
          usedBackup: true,
        };
      }
    }
    const fallbackOrder: Tier[] =
      tier === "economy"
        ? ["standard", "strong"]
        : tier === "standard"
          ? ["strong", "economy"]
          : ["standard", "economy"];
    for (const t of fallbackOrder) {
      const candidate = policy.models[t];
      if (isAvailable(candidate.provider, candidate.id)) {
        return { tier: t, spec: candidate, usedBackup: true };
      }
      for (const fb of candidate.fallback_routes ?? []) {
        if (isAvailable(fb.provider, fb.id)) {
          return {
            tier: t,
            spec: {
              ...candidate,
              provider: fb.provider,
              id: fb.id,
              thinking_level: fb.thinking_level,
              cache_ttl_sec: fb.cache_ttl_sec,
              min_cache_tokens: fb.min_cache_tokens,
              reference_prices_per_1m_usd: fb.reference_prices_per_1m_usd,
              actual_prices_per_1m_usd: fb.actual_prices_per_1m_usd,
            },
            usedBackup: true,
          };
        }
      }
    }
    return { tier, spec: primary, usedBackup: false };
  }

  private pickAlternateProviderSpec(
    policy: RoutingPolicy,
    preferredTier: Tier,
    currentModelKey: string | undefined,
    isAvailable: (provider: string, id: string) => boolean,
    minTier: Tier = "economy",
  ): { tier: Tier; spec: ModelEndpointSpec; usedBackup: boolean } {
    const base = policy.models[preferredTier];
    if (modelKeyOf(base.provider, base.id) !== currentModelKey && isAvailable(base.provider, base.id)) {
      return { tier: preferredTier, spec: base, usedBackup: true };
    }
    for (const fb of base.fallback_routes ?? []) {
      if (modelKeyOf(fb.provider, fb.id) !== currentModelKey && isAvailable(fb.provider, fb.id)) {
        return {
          tier: preferredTier,
          spec: {
            ...base,
            provider: fb.provider,
            id: fb.id,
            thinking_level: fb.thinking_level,
            cache_ttl_sec: fb.cache_ttl_sec,
            min_cache_tokens: fb.min_cache_tokens,
            reference_prices_per_1m_usd: fb.reference_prices_per_1m_usd,
            actual_prices_per_1m_usd: fb.actual_prices_per_1m_usd,
          },
          usedBackup: true,
        };
      }
    }
    const baseOrder: Tier[] =
      preferredTier === "economy"
        ? ["standard", "strong", "economy"]
        : preferredTier === "standard"
          ? ["strong", "economy", "standard"]
          : ["standard", "economy", "strong"];
    const prioritized = [
      ...baseOrder.filter((t) => TIER_RANK[t] >= TIER_RANK[minTier]),
      ...baseOrder.filter((t) => TIER_RANK[t] < TIER_RANK[minTier]),
    ];
    for (const t of prioritized) {
      const m = policy.models[t];
      if (modelKeyOf(m.provider, m.id) !== currentModelKey && isAvailable(m.provider, m.id)) {
        return { tier: t, spec: m, usedBackup: true };
      }
      for (const fb of m.fallback_routes ?? []) {
        if (modelKeyOf(fb.provider, fb.id) !== currentModelKey && isAvailable(fb.provider, fb.id)) {
          return {
            tier: t,
            spec: {
              ...m,
              provider: fb.provider,
              id: fb.id,
              thinking_level: fb.thinking_level,
              cache_ttl_sec: fb.cache_ttl_sec,
              min_cache_tokens: fb.min_cache_tokens,
              reference_prices_per_1m_usd: fb.reference_prices_per_1m_usd,
              actual_prices_per_1m_usd: fb.actual_prices_per_1m_usd,
            },
            usedBackup: true,
          };
        }
      }
    }
    return this.pickAvailableSpecOrFallback(policy, preferredTier, isAvailable);
  }
}
