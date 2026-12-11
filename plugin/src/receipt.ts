import { computePriceUsd, roundUsd } from "./estimator.ts";
import type {
  DecisionTraceRecord,
  ReceiptModelMixEntry,
  RoutingPolicy,
  TaskReceipt,
} from "./types.ts";

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function buildTaskReceipt(params: {
  sessionId: string;
  taskId: string;
  policy: RoutingPolicy;
  engineId: string;
  routingEnabled: boolean;
  records: readonly DecisionTraceRecord[];
}): TaskReceipt {
  const { sessionId, taskId, policy, engineId, routingEnabled, records } = params;
  const strongPrices = policy.models.strong.reference_prices_per_1m_usd;

  const mixMap = new Map<string, ReceiptModelMixEntry>();
  const latencies: number[] = [];

  let totalCalls = 0;
  let subtaskCalls = 0;
  let switches = 0;
  let compactions = 0;
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let actualSpend = 0;
  let refSpend = 0;
  let uncachedUsd = 0;
  let cachedUsd = 0;
  let writeUsd = 0;
  let outputUsd = 0;

  let estPinnedACostUsd = 0;
  let prevPinnedPromptTokens = 0;

  for (const rec of records) {
    if (rec.policyRule === "cache_reset_on_compaction" || rec.level === "compaction") {
      prevPinnedPromptTokens = 0;
    }
    if (rec.switched) switches += 1;
    if (rec.level === "compaction" || rec.reason === "direct") compactions += 1;

    const u = rec.reportedUsage;
    if (!u) continue;
    totalCalls += 1;
    if (rec.level === "subtask") subtaskCalls += 1;
    if (u.latencyMs !== null && Number.isFinite(u.latencyMs)) latencies.push(u.latencyMs);

    totalInput += u.input;
    totalCacheRead += u.cacheRead;
    totalCacheWrite += u.cacheWrite;
    totalOutput += u.output;
    actualSpend += u.actualCostUsd;
    refSpend += u.referenceCostUsd;
    uncachedUsd += u.referenceBreakdownUsd.uncachedInput;
    cachedUsd += u.referenceBreakdownUsd.cachedInput;
    writeUsd += u.referenceBreakdownUsd.cacheWrite;
    outputUsd += u.referenceBreakdownUsd.output;

    const cur = mixMap.get(rec.selectedModel) ?? {
      modelKey: rec.selectedModel,
      calls: 0,
      inputTokens: 0,
      cachedReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      actualCostUsd: 0,
      referenceCostUsd: 0,
    };
    cur.calls += 1;
    cur.inputTokens += u.input;
    cur.cachedReadTokens += u.cacheRead;
    cur.cacheWriteTokens += u.cacheWrite;
    cur.outputTokens += u.output;
    cur.actualCostUsd = roundUsd(cur.actualCostUsd + u.actualCostUsd);
    cur.referenceCostUsd = roundUsd(cur.referenceCostUsd + u.referenceCostUsd);
    mixMap.set(rec.selectedModel, cur);

    // Estimate what staying pinned to configuration A (policy.models.strong) would have cost:
    // Call 1 (or cold/subtask) pays uncached input; sequential calls cache previous prefix up to observed prior prompt.
    const callTotalPrompt = u.input + u.cacheRead + u.cacheWrite;
    const pinnedCached =
      rec.level === "call" && prevPinnedPromptTokens >= policy.models.strong.min_cache_tokens
        ? Math.min(callTotalPrompt, prevPinnedPromptTokens)
        : 0;
    const pinnedUncached = Math.max(0, callTotalPrompt - pinnedCached);
    if (rec.level === "call") {
      prevPinnedPromptTokens = callTotalPrompt;
    }
    estPinnedACostUsd += computePriceUsd(
      { input: pinnedUncached, cacheRead: pinnedCached, cacheWrite: 0, output: u.output },
      strongPrices,
    ).total;
  }

  const denom = totalInput + totalCacheRead + totalCacheWrite;
  const cacheHitRate = denom > 0 ? Math.round((totalCacheRead / denom) * 10000) / 10000 : 0;

  return {
    sessionId,
    taskId,
    policyVersion: policy.version,
    engineId,
    routingEnabled,
    totalCalls,
    subtaskCalls,
    switches,
    compactions,
    actualSpendUsd: roundUsd(actualSpend),
    referenceSpendUsd: roundUsd(refSpend),
    referenceSplitUsd: {
      uncachedInput: roundUsd(uncachedUsd),
      cachedInput: roundUsd(cachedUsd),
      cacheWrite: roundUsd(writeUsd),
      output: roundUsd(outputUsd),
    },
    estimatedPinnedACostUsd: roundUsd(estPinnedACostUsd),
    estimatedPinnedALabel: `ESTIMATE (staying pinned to ${policy.models.strong.provider}/${policy.models.strong.id})`,
    cacheHitRate,
    medianLatencyMs: median(latencies),
    modelMix: [...mixMap.values()],
  };
}

export function formatReceiptText(receipt: TaskReceipt): string {
  const lines: string[] = [
    `=== Copperline Router Receipt (${receipt.routingEnabled ? "ACTIVE" : "DISABLED / KILLED"}) ===`,
    `Session: ${receipt.sessionId} | Task: ${receipt.taskId} | Engine: ${receipt.engineId} | Policy: v${receipt.policyVersion}`,
    `Calls: ${receipt.totalCalls} (subtasks: ${receipt.subtaskCalls}) | Switches: ${receipt.switches} | Cache hit rate: ${(receipt.cacheHitRate * 100).toFixed(1)}% | Median latency: ${receipt.medianLatencyMs ?? "n/a"} ms`,
    `Actual spend (free-tier keys): $${receipt.actualSpendUsd.toFixed(6)}`,
    `Reference spend (published rates): $${receipt.referenceSpendUsd.toFixed(6)} [uncached=$${receipt.referenceSplitUsd.uncachedInput.toFixed(6)}, cached=$${receipt.referenceSplitUsd.cachedInput.toFixed(6)}, output=$${receipt.referenceSplitUsd.output.toFixed(6)}]`,
    `${receipt.estimatedPinnedALabel}: $${receipt.estimatedPinnedACostUsd.toFixed(6)} [ESTIMATE]`,
    "Model mix:",
  ];

  for (const m of receipt.modelMix) {
    lines.push(
      `  - ${m.modelKey}: calls=${m.calls}, in=${m.inputTokens}, cacheRead=${m.cachedReadTokens}, out=${m.outputTokens}, ref=$${m.referenceCostUsd.toFixed(6)}, actual=$${m.actualCostUsd.toFixed(6)}`,
    );
  }
  return lines.join("\n");
}

export function formatRouteStatusExplanation(params: {
  policy: RoutingPolicy;
  engineId: string;
  routingEnabled: boolean;
  records: readonly DecisionTraceRecord[];
  pinnedFallbackModel: string;
}): string {
  const { policy, engineId, routingEnabled, records, pinnedFallbackModel } = params;
  const recent = records.slice(-5);
  const lines: string[] = [
    `Copperline Router v${policy.version} | State: ${routingEnabled ? "ON (copperline/auto)" : `OFF (pinned to ${pinnedFallbackModel})`} | Engine: ${engineId}`,
    `Decisions recorded: ${records.length}`,
  ];
  if (recent.length === 0) {
    lines.push("No model decisions have fired yet in this session.");
    lines.push("Commands: /route status | /route off [provider/model] | /route on | /route engine <heuristic|llm-advisor> | /route receipt");
    return lines.join("\n");
  }
  lines.push("Latest decisions:");
  for (const rec of recent) {
    const est = rec.stayVsSwitchEstimate;
    const usage = rec.reportedUsage
      ? `actual_in=${rec.reportedUsage.input} cache=${rec.reportedUsage.cacheRead} out=${rec.reportedUsage.output} ref=$${rec.reportedUsage.referenceCostUsd.toFixed(5)} http=${rec.reportedUsage.httpStatus ?? "?"}`
      : "pending response";
    lines.push(
      `  #${rec.seq} [${rec.level}/${rec.reason}] ${rec.selectedModel} (${rec.selectedEffort}) <- engine=${rec.engineOutput.suggestedTier}(${rec.engineOutput.confidence.toFixed(2)}), rule=${rec.policyRule}, floor=${rec.floorTier}${rec.switchVetoedBy ? `, veto=${rec.switchVetoedBy}` : ""} | stay=$${est.stayCostUsd.toFixed(5)} switch=$${est.switchCostUsd.toFixed(5)} | ${usage}`,
    );
  }
  lines.push("Commands: /route off [provider/model] | /route on | /route engine <heuristic|llm-advisor> | /route receipt");
  return lines.join("\n");
}
