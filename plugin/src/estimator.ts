import type {
  ModelCacheEntry,
  ModelEndpointSpec,
  PriceSchedule,
  RoutingPolicy,
  StayVsSwitchEstimate,
  TokenUsageReport,
} from "./types.ts";

export function modelKeyOf(provider: string, id: string): string {
  return `${provider}/${id}`;
}

export function computePriceUsd(
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number },
  prices: PriceSchedule,
): {
  total: number;
  uncachedInput: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
} {
  const uncachedInput = (tokens.input * prices.input) / 1_000_000;
  const cachedInput = (tokens.cacheRead * prices.cache_read) / 1_000_000;
  const cacheWrite = (tokens.cacheWrite * prices.cache_write) / 1_000_000;
  const output = (tokens.output * prices.output) / 1_000_000;
  return {
    total: roundUsd(uncachedInput + cachedInput + cacheWrite + output),
    uncachedInput: roundUsd(uncachedInput),
    cachedInput: roundUsd(cachedInput),
    cacheWrite: roundUsd(cacheWrite),
    output: roundUsd(output),
  };
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export class CacheTracker {
  private readonly entries = new Map<string, ModelCacheEntry>();
  private lastCompactionAtMs = 0;

  get(modelKey: string): ModelCacheEntry | undefined {
    return this.entries.get(modelKey);
  }

  isWarm(
    modelKey: string,
    spec: { cache_ttl_sec: number; min_cache_tokens: number },
    prefixTokens: number,
    nowMs = Date.now(),
  ): { warm: boolean; ageMs: number | null } {
    const entry = this.entries.get(modelKey);
    if (!entry || !entry.valid) {
      return { warm: false, ageMs: null };
    }
    if (this.lastCompactionAtMs >= entry.lastSuccessAtMs) {
      return { warm: false, ageMs: null };
    }
    const ageMs = Math.max(0, nowMs - entry.lastSuccessAtMs);
    if (ageMs > spec.cache_ttl_sec * 1000) {
      return { warm: false, ageMs };
    }
    if (prefixTokens < spec.min_cache_tokens && entry.cachedPrefixTokens < spec.min_cache_tokens) {
      return { warm: false, ageMs };
    }
    return { warm: true, ageMs };
  }

  recordSuccess(modelKey: string, promptPrefixTokens: number, nowMs = Date.now()): void {
    this.entries.set(modelKey, {
      modelKey,
      lastSuccessAtMs: nowMs,
      cachedPrefixTokens: promptPrefixTokens,
      valid: true,
    });
  }

  resetOnCompaction(nowMs = Date.now()): void {
    this.lastCompactionAtMs = nowMs;
    for (const [k, entry] of this.entries.entries()) {
      this.entries.set(k, {
        ...entry,
        cachedPrefixTokens: 0,
        valid: false,
      });
    }
  }
}

export function estimateStayVsSwitch(params: {
  policy: RoutingPolicy;
  tracker: CacheTracker;
  currentSpec: ModelEndpointSpec | null;
  targetSpec: ModelEndpointSpec;
  prefixTokens: number;
  newTokens: number;
  expectedRemainingCalls: number;
  nowMs?: number;
}): StayVsSwitchEstimate {
  const {
    policy,
    tracker,
    currentSpec,
    targetSpec,
    prefixTokens,
    newTokens,
    expectedRemainingCalls,
    nowMs = Date.now(),
  } = params;

  const assumedOut = policy.switching.assumed_output_tokens_per_call;
  const nCalls = Math.max(1, expectedRemainingCalls);
  const targetKey = modelKeyOf(targetSpec.provider, targetSpec.id);
  const currentKey = currentSpec ? modelKeyOf(currentSpec.provider, currentSpec.id) : null;

  const targetWritePrice =
    targetSpec.reference_prices_per_1m_usd.cache_write > 0
      ? targetSpec.reference_prices_per_1m_usd.cache_write
      : targetSpec.reference_prices_per_1m_usd.input;

  const switchColdCallCost = computePriceUsd(
    {
      input: targetSpec.reference_prices_per_1m_usd.cache_write > 0 ? newTokens : prefixTokens + newTokens,
      cacheWrite: targetSpec.reference_prices_per_1m_usd.cache_write > 0 ? prefixTokens : 0,
      cacheRead: 0,
      output: assumedOut,
    },
    {
      ...targetSpec.reference_prices_per_1m_usd,
      cache_write: targetWritePrice,
    },
  ).total;

  const targetWarmCallCost = computePriceUsd(
    {
      input: newTokens,
      cacheRead: prefixTokens >= targetSpec.min_cache_tokens ? prefixTokens : 0,
      cacheWrite: 0,
      output: assumedOut,
    },
    targetSpec.reference_prices_per_1m_usd,
  ).total;

  if (!currentSpec || !currentKey || currentKey === targetKey) {
    const warmth = tracker.isWarm(targetKey, targetSpec, prefixTokens, nowMs);
    const sameCallCost = warmth.warm ? targetWarmCallCost : switchColdCallCost;
    return {
      prefixTokens,
      newTokens,
      assumedOutputTokens: assumedOut,
      currentModelKey: currentKey,
      targetModelKey: targetKey,
      currentCacheWarm: warmth.warm,
      currentCacheAgeMs: warmth.ageMs,
      stayCostUsd: sameCallCost,
      switchCostUsd: sameCallCost,
      targetWarmCallCostUsd: targetWarmCallCost,
      expectedRemainingCalls: nCalls,
      amortizedSavingsUsd: 0,
      netBreakevenCalls: null,
      paybackPasses: true,
    };
  }

  const curWarmth = tracker.isWarm(currentKey, currentSpec, prefixTokens, nowMs);
  const curCached = curWarmth.warm ? prefixTokens : 0;
  const curUncached = curWarmth.warm ? newTokens : prefixTokens + newTokens;

  const stayCallCost = computePriceUsd(
    {
      input: curUncached,
      cacheRead: curCached,
      cacheWrite: 0,
      output: assumedOut,
    },
    currentSpec.reference_prices_per_1m_usd,
  ).total;

  const stayWarmCallCost = computePriceUsd(
    {
      input: newTokens,
      cacheRead: prefixTokens >= currentSpec.min_cache_tokens ? prefixTokens : 0,
      cacheWrite: 0,
      output: assumedOut,
    },
    currentSpec.reference_prices_per_1m_usd,
  ).total;

  const stayTotalN = stayCallCost + (nCalls - 1) * stayWarmCallCost;
  const switchTotalN = switchColdCallCost + (nCalls - 1) * targetWarmCallCost;
  const amortizedSavingsUsd = roundUsd(stayTotalN - switchTotalN);

  const switchDeltaFirstCall = switchColdCallCost - stayCallCost;
  const savingsPerWarmFollowUp = stayWarmCallCost - targetWarmCallCost;
  let netBreakevenCalls: number | null = null;
  if (switchDeltaFirstCall <= 0) {
    netBreakevenCalls = 1;
  } else if (savingsPerWarmFollowUp > 0) {
    netBreakevenCalls = Math.ceil(1 + switchDeltaFirstCall / savingsPerWarmFollowUp);
  }

  return {
    prefixTokens,
    newTokens,
    assumedOutputTokens: assumedOut,
    currentModelKey: currentKey,
    targetModelKey: targetKey,
    currentCacheWarm: curWarmth.warm,
    currentCacheAgeMs: curWarmth.ageMs,
    stayCostUsd: stayCallCost,
    switchCostUsd: switchColdCallCost,
    targetWarmCallCostUsd: targetWarmCallCost,
    expectedRemainingCalls: nCalls,
    amortizedSavingsUsd,
    netBreakevenCalls,
    paybackPasses: !curWarmth.warm || amortizedSavingsUsd > 0,
  };
}

export function buildUsageReport(params: {
  rawUsage: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    totalTokens?: number;
  } | null;
  refPrices: PriceSchedule;
  actualPrices: PriceSchedule;
  latencyMs: number | null;
  httpStatus: number | null;
  httpAttemptStatuses?: number[];
  estimatedCallCostUsd?: number;
}): TokenUsageReport {
  const input = Math.max(0, Math.trunc(params.rawUsage?.input ?? 0));
  const output = Math.max(0, Math.trunc(params.rawUsage?.output ?? 0));
  const cacheRead = Math.max(0, Math.trunc(params.rawUsage?.cacheRead ?? 0));
  const cacheWrite = Math.max(0, Math.trunc(params.rawUsage?.cacheWrite ?? 0));
  const reasoning = Math.max(0, Math.trunc(params.rawUsage?.reasoning ?? 0));
  const totalTokens = Math.max(
    input + output + cacheRead + cacheWrite,
    Math.trunc(params.rawUsage?.totalTokens ?? 0),
  );

  const ref = computePriceUsd({ input, output, cacheRead, cacheWrite }, params.refPrices);
  const act = computePriceUsd({ input, output, cacheRead, cacheWrite }, params.actualPrices);

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    reasoning,
    totalTokens,
    latencyMs: params.latencyMs,
    httpStatus: params.httpStatus,
    ...(params.httpAttemptStatuses && params.httpAttemptStatuses.length > 0
      ? { httpAttemptStatuses: params.httpAttemptStatuses }
      : {}),
    actualCostUsd: act.total,
    referenceCostUsd: ref.total,
    referenceBreakdownUsd: {
      uncachedInput: ref.uncachedInput,
      cachedInput: ref.cachedInput,
      cacheWrite: ref.cacheWrite,
      output: ref.output,
    },
    ...(params.estimatedCallCostUsd !== undefined
      ? { driftVsEstimateUsd: roundUsd(ref.total - params.estimatedCallCostUsd) }
      : {}),
  };
}
