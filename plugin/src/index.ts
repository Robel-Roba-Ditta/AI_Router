import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum } from "@earendil-works/pi-ai";
import {
  isToolCallEventType,
  type ExtensionAPI,
  type ExtensionContext,
  type ModelRoute,
  type ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createRoutingEngine } from "./engines/index.ts";
import type { RoutingEngine } from "./engines/types.ts";
import { buildUsageReport, CacheTracker, modelKeyOf } from "./estimator.ts";
import { classifyHttpFailure, KeyHealthTracker, loadRoutingPolicy, PolicyEnforcer } from "./policy.ts";
import { registerRequestyProvider } from "./providers.ts";
import { buildTaskReceipt, formatReceiptText, formatRouteStatusExplanation } from "./receipt.ts";
import {
  createInitialSignals,
  finalizeTurnSignals,
  recordCompactionSignal,
  recordModelResponseOutcome,
  recordProviderHttpResponse,
  recordToolCallSignal,
  recordToolResultSignal,
} from "./signals.ts";
import { runIsolatedSubtask } from "./subtask.ts";
import { DecisionTracer, resolveTraceDir, summarizeDecisionHeadline } from "./trace.ts";
import type { EngineInput, RoutingDecision, RoutingPolicy, SessionSignals, Tier } from "./types.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_DEFAULT_POLICY_PATH = resolve(THIS_DIR, "../../routing-policy.yaml");
const BUNDLE_DEFAULT_POLICY_PATH = resolve(THIS_DIR, "../routing-policy.yaml");

interface RouterBranchState {
  routingEnabled: boolean;
  engineId: string;
  currentTier?: Tier;
  currentModelKey?: string;
  lastNonErrorSwitchTurn: number | null;
  googleKeyCursor: number;
  cumulativeReferenceCostUsd: number;
}

function resolveDefaultPolicyPath(cwd: string, env: Record<string, string | undefined>): string {
  const fromEnv = env.COPPERLINE_POLICY_PATH?.trim();
  if (fromEnv) return fromEnv;
  const cwdPolicy = join(cwd, "routing-policy.yaml");
  if (existsSync(cwdPolicy)) return cwdPolicy;
  if (existsSync(BUNDLE_DEFAULT_POLICY_PATH)) return BUNDLE_DEFAULT_POLICY_PATH;
  return REPO_DEFAULT_POLICY_PATH;
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) =>
      part && typeof part === "object" && (part as { type?: string }).type === "text"
        ? [String((part as { text?: string }).text ?? "")]
        : [],
    )
    .join("\n");
}

function estimateConversationTokens(messages: readonly { content?: unknown }[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += extractMessageText(m.content).length + 64;
  }
  return Math.max(256, Math.ceil(chars / 4));
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise) => {
    if (signal?.aborted) {
      resolvePromise();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolvePromise();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export default function (pi: ExtensionAPI): void {
  // Preserve host keys before rotation mutates active env vars inside route().
  const initialEnvSnapshot: Record<string, string | undefined> = { ...process.env };
  if (!initialEnvSnapshot.GEMINI_API_KEY) {
    const initialGoogleKey =
      initialEnvSnapshot.GEMINI_API_KEY_2 ||
      initialEnvSnapshot.GEMINI_API_KEY_1 ||
      initialEnvSnapshot.GEMINI_API_KEY_3;
    if (initialGoogleKey) {
      process.env.GEMINI_API_KEY = initialGoogleKey;
    }
  }

  registerRequestyProvider(pi);

  pi.registerFlag("copperline-engine", {
    description: "Copperline router engine id (heuristic | llm-advisor)",
    type: "string",
    default: process.env.COPPERLINE_ROUTER_ENGINE ?? "heuristic",
  });
  pi.registerFlag("copperline-policy", {
    description: "Path to Copperline routing-policy.yaml",
    type: "string",
    default: "",
  });

  const enforcer = new PolicyEnforcer();
  let cacheTracker = new CacheTracker();
  let keyHealth = new KeyHealthTracker();
  let signals: SessionSignals = createInitialSignals();
  let loadedPolicy = loadRoutingPolicy(resolveDefaultPolicyPath(process.cwd(), process.env));
  let policy: RoutingPolicy = loadedPolicy.policy;
  let engine: RoutingEngine = createRoutingEngine(process.env.COPPERLINE_ROUTER_ENGINE, {
    env: initialEnvSnapshot,
  });
  let tracer: DecisionTracer | null = null;
  let activeSessionId = `session-${Date.now()}`;
  let activeTaskId = process.env.COPPERLINE_TASK_ID || basename(process.cwd()) || "local";
  let activeRunConfig = process.env.COPPERLINE_RUN_CONFIG || "Best";

  let branchState: RouterBranchState = {
    routingEnabled: true,
    engineId: engine.id,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    cumulativeReferenceCostUsd: 0,
  };

  let pendingDecision: RoutingDecision | null = null;
  let pendingRequestStartedAtMs = 0;
  let retryAttemptInTurn = 0;
  let lastHttpStatus: number | null = null;
  let httpAttemptStatuses: number[] = [];
  let receiptPrintedForRun = false;
  let lastProviderFailure: {
    status: number | null;
    errorText: string;
    failedModelKey: string | undefined;
    failedKeyEnv: string | null;
  } | null = null;
  let pendingRecoveryRetry: {
    status: number | null;
    errorText: string;
    failedModelKey: string | undefined;
    failedKeyEnv: string | null;
  } | null = null;
  let recoveryRetriesInRun = 0;

  const ensureTracer = (ctx: ExtensionContext): DecisionTracer => {
    if (!tracer) {
      activeSessionId = ctx.sessionManager.getSessionId() || activeSessionId;
      tracer = new DecisionTracer({
        traceDir: resolveTraceDir(ctx.cwd, process.env),
        sessionId: activeSessionId,
      });
    }
    return tracer;
  };

  const resetForSession = (ctx: ExtensionContext) => {
    const flagPolicy = pi.getFlag("copperline-policy");
    const policyPath =
      typeof flagPolicy === "string" && flagPolicy.trim()
        ? flagPolicy.trim()
        : resolveDefaultPolicyPath(ctx.cwd, process.env);
    loadedPolicy = loadRoutingPolicy(policyPath);
    policy = loadedPolicy.policy;

    const flagEngine = pi.getFlag("copperline-engine");
    const requestedEngine =
      (typeof flagEngine === "string" && flagEngine.trim()) ||
      process.env.COPPERLINE_ROUTER_ENGINE ||
      "heuristic";
    engine = createRoutingEngine(requestedEngine, { env: initialEnvSnapshot });

    cacheTracker = new CacheTracker();
    keyHealth = new KeyHealthTracker();
    signals = createInitialSignals();
    activeSessionId = ctx.sessionManager.getSessionId() || `session-${Date.now()}`;
    activeTaskId = process.env.COPPERLINE_TASK_ID || basename(ctx.cwd) || "local";
    activeRunConfig = process.env.COPPERLINE_RUN_CONFIG || "Best";
    tracer = new DecisionTracer({
      traceDir: resolveTraceDir(ctx.cwd, process.env),
      sessionId: activeSessionId,
    });
    branchState = {
      routingEnabled: true,
      engineId: engine.id,
      lastNonErrorSwitchTurn: null,
      googleKeyCursor: 0,
      cumulativeReferenceCostUsd: 0,
    };
    pendingDecision = null;
    retryAttemptInTurn = 0;
    lastHttpStatus = null;
    httpAttemptStatuses = [];
    receiptPrintedForRun = false;
    lastProviderFailure = null;
    pendingRecoveryRetry = null;
    recoveryRetriesInRun = 0;

    if (loadedPolicy.failClosedReason && ctx.hasUI) {
      ctx.ui.notify(loadedPolicy.failClosedReason, "warning");
    }
  };

  pi.on("session_start", async (_ev, ctx) => {
    resetForSession(ctx);
    const branch = ctx.sessionManager.getBranch();
    let seenKillSwitch = false;
    let seenEngine = false;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === "custom" && !seenKillSwitch && entry.customType === "copperline-kill-switch") {
        const data = entry.data as { routingEnabled?: boolean } | undefined;
        if (typeof data?.routingEnabled === "boolean") {
          branchState.routingEnabled = data.routingEnabled;
          seenKillSwitch = true;
        }
      } else if (entry.type === "custom" && !seenEngine && entry.customType === "copperline-engine") {
        const data = entry.data as { engineId?: string } | undefined;
        if (typeof data?.engineId === "string" && data.engineId.trim()) {
          engine = createRoutingEngine(data.engineId, { env: initialEnvSnapshot });
          branchState.engineId = engine.id;
          seenEngine = true;
        }
      }
      if (seenKillSwitch && seenEngine) break;
    }
    if (ctx.hasUI) {
      ctx.ui.setStatus(
        "copperline-router",
        `copperline: ${branchState.routingEnabled ? engine.id : "OFF"} (v${policy.version})`,
      );
    }
  });

  pi.on("before_agent_start", async (ev, ctx) => {
    ensureTracer(ctx);
    receiptPrintedForRun = false;
    retryAttemptInTurn = 0;
    lastProviderFailure = null;
    pendingRecoveryRetry = null;
    recoveryRetriesInRun = 0;
    if (ev.messageType === "user" && typeof ev.prompt === "string") {
      signals.lastUserPrompt = ev.prompt;
    }
  });

  pi.on("turn_start", async (ev) => {
    signals.turnIndex = ev.turnIndex;
  });

  pi.on("tool_call", async (ev) => {
    recordToolCallSignal(signals, ev.toolName, ev.input as Record<string, unknown>);
  });

  pi.on("tool_result", async (ev) => {
    const txt = extractMessageText(ev.content);
    recordToolResultSignal(signals, ev.toolName, ev.isError, txt);
  });

  pi.on("after_provider_response", async (ev) => {
    lastHttpStatus = ev.status;
    httpAttemptStatuses.push(ev.status);
    recordProviderHttpResponse(signals, ev.status);
  });

  // Preserve Gemini tool-calling history across cross-model/cross-provider switches:
  // pi-ai intentionally strips thoughtSignature whenever msg.model !== target.model, which
  // causes Gemini 3/4 APIs to return 400 INVALID_ARGUMENT unless migration sentinel is supplied.
  pi.on("before_provider_request", async (ev) => {
    const payload = ev.payload as {
      contents?: Array<{
        role?: string;
        parts?: Array<{ functionCall?: unknown; thoughtSignature?: string }>;
      }>;
    } | undefined;
    if (!payload || !Array.isArray(payload.contents)) return undefined;

    let modified = false;
    const contents = payload.contents.map((turn) => {
      if (turn?.role !== "model" || !Array.isArray(turn.parts)) return turn;
      let hasAnyFnCall = false;
      let hasFnSignature = false;
      for (const p of turn.parts) {
        if (p && p.functionCall) {
          hasAnyFnCall = true;
          if (p.thoughtSignature) {
            hasFnSignature = true;
            break;
          }
        }
      }
      if (!hasAnyFnCall || hasFnSignature) return turn;

      let injected = false;
      const parts = turn.parts.map((part) => {
        if (!injected && part && part.functionCall && !part.thoughtSignature) {
          injected = true;
          modified = true;
          return { ...part, thoughtSignature: "skip_thought_signature_validator" };
        }
        return part;
      });
      return injected ? { ...turn, parts } : turn;
    });

    return modified ? { ...payload, contents } : undefined;
  });

  pi.on("message_end", async (ev, ctx) => {
    const msg = ev.message as {
      role?: string;
      provider?: string;
      model?: string;
      stopReason?: string;
      errorMessage?: string;
      usage?: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
        reasoning?: number;
        totalTokens?: number;
      };
    };
    if (msg.role !== "assistant") return;

    const latencyMs = pendingRequestStartedAtMs > 0 ? Math.max(1, Date.now() - pendingRequestStartedAtMs) : null;
    const isErr = msg.stopReason === "error" || msg.stopReason === "aborted";
    recordModelResponseOutcome(signals, {
      isError: isErr,
      errorText: msg.errorMessage,
      latencyMs: latencyMs ?? undefined,
    });

    const activeTracer = ensureTracer(ctx);
    if (pendingDecision) {
      const parsedStatus =
        lastHttpStatus ??
        (isErr ? parseHttpStatusFromError(msg.errorMessage) : null);
      const effectiveStatus = isErr ? (parsedStatus ?? 500) : (parsedStatus ?? 200);

      const targetSpec = policy.models[pendingDecision.tier];
      const fallback = targetSpec.fallback_routes?.find(
        (f) => f.provider === pendingDecision!.provider && f.id === pendingDecision!.modelId,
      );
      const refPrices = fallback?.reference_prices_per_1m_usd ?? targetSpec.reference_prices_per_1m_usd;
      const actPrices = fallback?.actual_prices_per_1m_usd ?? targetSpec.actual_prices_per_1m_usd;

      const report = buildUsageReport({
        rawUsage: msg.usage ?? null,
        refPrices,
        actualPrices: actPrices,
        latencyMs,
        httpStatus: effectiveStatus,
        httpAttemptStatuses: [...httpAttemptStatuses],
        estimatedCallCostUsd: pendingDecision.estimate.switchCostUsd,
      });
      httpAttemptStatuses = [];

      const level = pendingDecision.policyRule === "compaction_direct_economy" ? "compaction" : "call";
      activeTracer.attachUsageToLatestCall(level, report);
      branchState.cumulativeReferenceCostUsd += report.referenceCostUsd;

      if (!isErr && msg.provider && msg.model) {
        const key = modelKeyOf(msg.provider, msg.model);
        const promptPrefix = (msg.usage?.input ?? 0) + (msg.usage?.cacheRead ?? 0) + (msg.usage?.cacheWrite ?? 0);
        cacheTracker.recordSuccess(key, promptPrefix);
        branchState.currentModelKey = key;
        branchState.currentTier = pendingDecision.tier;
        retryAttemptInTurn = 0;
        lastProviderFailure = null;
        recoveryRetriesInRun = 0;
      } else if (isErr) {
        const kind = classifyHttpFailure(parsedStatus, msg.errorMessage);
        const isSlowStall = (latencyMs ?? 0) >= policy.latency.slow_call_threshold_ms;
        if (pendingDecision.keyEnvName && (kind === "429" || kind === "503" || kind === "403")) {
          const cooldownMs = isSlowStall ? 10 * 60_000 : parseRetryDelayMs(msg.errorMessage, kind);
          if (isSlowStall && pendingDecision.provider === "google") {
            const pool = policy.models.strong.key_env_pool ?? [pendingDecision.keyEnvName];
            for (const k of pool) {
              if (initialEnvSnapshot[k]) keyHealth.markCooldown(k, pendingDecision.modelId, cooldownMs);
            }
          } else {
            keyHealth.markCooldown(pendingDecision.keyEnvName, pendingDecision.modelId, cooldownMs);
          }
        }
        lastProviderFailure = {
          status: parsedStatus,
          errorText: msg.errorMessage ?? "",
          failedModelKey: modelKeyOf(pendingDecision.provider, pendingDecision.modelId),
          failedKeyEnv: pendingDecision.keyEnvName,
        };
      }

      if (ctx.hasUI) {
        ctx.ui.setStatus(
          "copperline-router",
          `${pendingDecision.provider}/${pendingDecision.modelId} (${pendingDecision.tier}) ref=$${branchState.cumulativeReferenceCostUsd.toFixed(4)}`,
        );
      }
      pendingDecision = null;
    }
  });

  pi.on("turn_end", async () => {
    finalizeTurnSignals(signals);
  });

  pi.on("session_compact", async () => {
    cacheTracker.resetOnCompaction();
    recordCompactionSignal(signals);
    if (tracer) {
      tracer.appendDecision({
        schemaVersion: "1.0.0",
        seq: tracer.nextSeq(),
        ts: new Date().toISOString(),
        sessionId: activeSessionId,
        taskId: activeTaskId,
        runConfig: activeRunConfig,
        policyVersion: policy.version,
        level: "compaction",
        reason: "direct",
        turnIndex: signals.turnIndex,
        callIndex: signals.callIndex,
        engineId: engine.id,
        engineInput: {
          level: "compaction",
          reason: "direct",
          promptText: "[compaction event reset]",
          estimatedPrefixTokens: 0,
          estimatedNewTokens: 0,
          cacheWarm: false,
          cacheAgeMs: null,
          signals: { ...signals },
          targetP50LatencyMs: policy.latency.target_p50_ms,
        },
        engineOutput: {
          engineId: engine.id,
          suggestedTier: policy.step_down.compaction_summary_tier,
          suggestedEffort: "medium",
          confidence: 1,
          reason: "session_compact resets all provider prompt caches to cold",
          expectedRemainingCalls: 1,
        },
        policyRule: "cache_reset_on_compaction",
        floorTier: policy.floors.default_min_tier,
        floorReason: null,
        previousModel: branchState.currentModelKey ?? null,
        selectedModel: modelKeyOf(
          policy.models[policy.step_down.compaction_summary_tier].provider,
          policy.models[policy.step_down.compaction_summary_tier].id,
        ),
        selectedEffort: "medium",
        keyEnvName: null,
        switched: false,
        switchVetoedBy: null,
        isColdCache: true,
        stayVsSwitchEstimate: {
          prefixTokens: 0,
          newTokens: 0,
          assumedOutputTokens: 0,
          currentModelKey: branchState.currentModelKey ?? null,
          targetModelKey: modelKeyOf(
            policy.models[policy.step_down.compaction_summary_tier].provider,
            policy.models[policy.step_down.compaction_summary_tier].id,
          ),
          currentCacheWarm: false,
          currentCacheAgeMs: null,
          stayCostUsd: 0,
          switchCostUsd: 0,
          targetWarmCallCostUsd: 0,
          expectedRemainingCalls: 1,
          amortizedSavingsUsd: 0,
          netBreakevenCalls: null,
          paybackPasses: true,
        },
        reportedUsage: null,
      });
    }
  });

  // Recover when Pi marks a transient 429/503/413 non-retryable (e.g. Gemini FreeTier RPM wording "quota exceeded...billing").
  pi.on("agent_before_settle", async (ev, ctx) => {
    if (
      ev.outcome !== "error" ||
      !lastProviderFailure ||
      !branchState.routingEnabled ||
      recoveryRetriesInRun >= policy.failover.max_retries_per_turn
    ) {
      return;
    }
    const kind = classifyHttpFailure(lastProviderFailure.status, lastProviderFailure.errorText);
    if (kind !== "429" && kind !== "503" && kind !== "413" && kind !== "403") {
      return;
    }
    const branch = ctx.sessionManager.getBranch();
    let failedAssistantEntryId: string | null = null;
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (entry.type === "message") {
        const m = entry.message as { role?: string; stopReason?: string };
        if (m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted")) {
          failedAssistantEntryId = entry.id;
        }
        break;
      }
    }
    if (!failedAssistantEntryId) return;

    recoveryRetriesInRun += 1;
    pendingRecoveryRetry = lastProviderFailure;
    lastProviderFailure = null;
    return {
      entries: [
        ...ev.entries,
        { type: "context_edit", targetId: failedAssistantEntryId, replacement: null },
      ],
      continue: true,
    };
  });

  pi.on("agent_settled", async (ev, ctx) => {
    if (receiptPrintedForRun) return;
    receiptPrintedForRun = true;
    const activeTracer = ensureTracer(ctx);
    const outcome = ev.aborted ? "aborted" : "completed";
    activeTracer.finalizeOutcome(outcome);

    const receipt = buildTaskReceipt({
      sessionId: activeSessionId,
      taskId: activeTaskId,
      policy,
      engineId: engine.id,
      routingEnabled: branchState.routingEnabled,
      records: activeTracer.getRecords(),
    });
    pi.appendEntry("copperline-receipt", receipt);
    const formatted = formatReceiptText(receipt);
    if (ctx.hasUI) {
      ctx.ui.notify(formatted, "info");
    } else {
      console.error(formatted);
    }
  });

  // Register virtual model `copperline/auto` for Level-1 per-request routing.
  pi.registerVirtualModel<RouterBranchState>({
    provider: "copperline",
    id: "auto",
    name: "Copperline Auto Router",
    thinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 1_000_000,
    maxTokens: 65_536,
    async route(request: ModelRouteRequest<RouterBranchState>, ctx: ExtensionContext): Promise<ModelRoute<RouterBranchState>> {
      const activeTracer = ensureTracer(ctx);
      const state: RouterBranchState = request.state
        ? {
            ...request.state,
            routingEnabled: branchState.routingEnabled,
            engineId: branchState.engineId,
          }
        : { ...branchState };

      const recovery = pendingRecoveryRetry;
      pendingRecoveryRetry = null;
      const effectiveReason = recovery ? "retry" : request.reason;

      if (effectiveReason === "retry") {
        retryAttemptInTurn += 1;
        // Skip long sleep when immediately switching to another Google project key or backup provider.
        const backoff = recovery
          ? Math.min(250, policy.failover.backoff_base_ms)
          : Math.min(
              policy.failover.backoff_max_ms,
              policy.failover.backoff_base_ms * 2 ** Math.max(0, retryAttemptInTurn - 1),
            );
        if (retryAttemptInTurn > 0 && backoff > 0) {
          await sleepMs(backoff, request.signal);
        }
      } else {
        retryAttemptInTurn = 0;
      }

      signals.callIndex += 1;
      const totalEstTokens = estimateConversationTokens(request.messages);
      const lastUserText =
        request.messages
          .filter((m) => m.role === "user")
          .slice(-1)
          .map((m) => extractMessageText(m.content))
          .join("\n") || signals.lastUserPrompt;

      const prevPhysical =
        request.reason === "retry"
          ? (request.failed?.model ?? request.previous?.model)
          : (request.previous?.model ?? request.failed?.model);
      const currentModelKey =
        recovery?.failedModelKey ??
        (prevPhysical ? modelKeyOf(prevPhysical.provider, prevPhysical.id) : state.currentModelKey);

      const currentTier = findTierForModelKey(policy, currentModelKey) ?? state.currentTier;
      const currentSpec = currentTier ? policy.models[currentTier] : null;
      const warmth =
        currentModelKey && currentSpec
          ? cacheTracker.isWarm(currentModelKey, currentSpec, totalEstTokens)
          : { warm: false, ageMs: null };

      const engineInput: EngineInput = {
        level: effectiveReason === "direct" ? "compaction" : "call",
        reason: effectiveReason,
        promptText: lastUserText,
        estimatedPrefixTokens: totalEstTokens,
        estimatedNewTokens: Math.min(totalEstTokens, Math.max(256, estimateApproxLastTurnChars(request.messages))),
        currentTier,
        currentModelKey,
        cacheWarm: warmth.warm,
        cacheAgeMs: warmth.ageMs,
        signals: { ...signals },
        targetP50LatencyMs: policy.latency.target_p50_ms,
      };

      const activeEngine = state.engineId === engine.id ? engine : createRoutingEngine(state.engineId, { env: initialEnvSnapshot });
      const suggestion = state.routingEnabled
        ? await activeEngine.suggest(engineInput, request.signal)
        : {
            engineId: "kill-switch-pinned",
            suggestedTier: "strong" as Tier,
            suggestedEffort: policy.models.strong.thinking_level,
            confidence: 1,
            reason: "Kill switch active; staying on pinned strong model",
            expectedRemainingCalls: 1,
          };

      const { decision, nextGoogleKeyCursor } = enforcer.decide({
        policy,
        failClosedReason: loadedPolicy.failClosedReason,
        tracker: cacheTracker,
        keyHealth,
        input: engineInput,
        suggestion,
        cumulativeReferenceCostUsd: state.cumulativeReferenceCostUsd,
        lastNonErrorSwitchTurn: state.lastNonErrorSwitchTurn,
        googleKeyCursor: state.googleKeyCursor,
        failedErrorMessage: recovery?.errorText ?? request.failed?.message.errorMessage,
        failedHttpStatus: recovery?.status ?? lastHttpStatus,
        retryAttemptInTurn,
        env: initialEnvSnapshot,
        availableChecker: (prov, id) => {
          const m = ctx.modelRegistry.find(prov, id);
          return Boolean(m && ctx.modelRegistry.hasConfiguredAuth(m));
        },
      });

      // Apply selected Google project API key dynamically for this call.
      if (decision.provider === "google" && decision.keyEnvName && initialEnvSnapshot[decision.keyEnvName]) {
        process.env.GEMINI_API_KEY = initialEnvSnapshot[decision.keyEnvName];
        keyHealth.recordCall(decision.keyEnvName, decision.modelId);
      } else if (decision.provider === "openrouter" && initialEnvSnapshot.OPENROUTER_API_KEY) {
        process.env.OPENROUTER_API_KEY = initialEnvSnapshot.OPENROUTER_API_KEY;
      } else if (decision.provider === "requesty" && initialEnvSnapshot.REQUESTY_API_KEY) {
        process.env.REQUESTY_API_KEY = initialEnvSnapshot.REQUESTY_API_KEY;
      }

      const targetModel =
        ctx.modelRegistry.find(decision.provider, decision.modelId) ??
        ctx.modelRegistry.find(policy.models.standard.provider, policy.models.standard.id) ??
        ctx.modelRegistry.find(policy.models.strong.provider, policy.models.strong.id) ??
        ctx.modelRegistry.find(policy.models.economy.provider, policy.models.economy.id);

      if (!targetModel) {
        throw new Error(`No configured model available for ${decision.provider}/${decision.modelId}`);
      }

      if (decision.switched && effectiveReason !== "retry" && request.reason !== "direct") {
        state.lastNonErrorSwitchTurn = signals.turnIndex;
      }
      state.googleKeyCursor = nextGoogleKeyCursor;
      state.currentTier = decision.tier;
      state.currentModelKey = modelKeyOf(targetModel.provider, targetModel.id);

      if (request.reason !== "direct") {
        branchState = { ...state };
      }

      pendingDecision = decision;
      pendingRequestStartedAtMs = Date.now();
      lastHttpStatus = null;
      httpAttemptStatuses = [];

      activeTracer.appendDecision({
        schemaVersion: "1.0.0",
        seq: activeTracer.nextSeq(),
        ts: new Date().toISOString(),
        sessionId: activeSessionId,
        taskId: activeTaskId,
        runConfig: activeRunConfig,
        policyVersion: policy.version,
        level: request.reason === "direct" ? "compaction" : "call",
        reason: effectiveReason,
        turnIndex: signals.turnIndex,
        callIndex: signals.callIndex,
        engineId: suggestion.engineId,
        engineInput,
        engineOutput: suggestion,
        policyRule: decision.policyRule,
        floorTier: decision.floorTier,
        floorReason: decision.floorReason,
        previousModel: currentModelKey ?? null,
        selectedModel: modelKeyOf(targetModel.provider, targetModel.id),
        selectedEffort: decision.thinkingLevel,
        keyEnvName: decision.keyEnvName,
        switched: decision.switched,
        switchVetoedBy: decision.switchVetoedBy,
        isColdCache: decision.isColdCache,
        stayVsSwitchEstimate: decision.estimate,
        reportedUsage: null,
      });

      if (ctx.hasUI) {
        ctx.ui.setStatus("copperline-router", summarizeDecisionHeadline(decision));
      }

      return {
        model: targetModel,
        thinkingLevel: decision.thinkingLevel,
        state: request.reason === "direct" ? request.state : state,
      };
    },
  });

  // Level-2 fresh-context isolated sub-task tool.
  pi.registerTool({
    name: "route_subtask",
    label: "Route Sub-Task",
    description:
      "Delegate a focused sub-task (search/summary, bounded implementation, review, security review, or architecture) into a clean isolated context window using policy-enforced model routing.",
    promptSnippet:
      "route_subtask(goal, kind, relevantFiles?, constraints?, expectedOutput) — runs an isolated fresh-context worker on a concise written spec.",
    parameters: Type.Object({
      goal: Type.String({ description: "Clear objective for the sub-task." }),
      kind: StringEnum(["search_summary", "implement", "review", "security_review", "architect"] as const),
      relevantFiles: Type.Optional(
        Type.Array(Type.String({ description: "Relevant file path (relative to repo root)." })),
      ),
      constraints: Type.Optional(Type.String({ description: "Guardrails or constraints for the sub-task." })),
      expectedOutput: Type.String({ description: "What concise result the worker should return." }),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const activeTracer = ensureTracer(ctx);
      const { outcome, nextGoogleKeyCursor } = await runIsolatedSubtask({
        cwd: ctx.cwd,
        spec: params,
        policy,
        failClosedReason: loadedPolicy.failClosedReason,
        enforcer,
        engine,
        tracker: cacheTracker,
        tracer: activeTracer,
        signals,
        cumulativeReferenceCostUsd: branchState.cumulativeReferenceCostUsd,
        lastNonErrorSwitchTurn: branchState.lastNonErrorSwitchTurn,
        googleKeyCursor: branchState.googleKeyCursor,
        sessionId: activeSessionId,
        taskId: activeTaskId,
        runConfig: activeRunConfig,
        baseEnv: initialEnvSnapshot,
        signal,
      });

      branchState.googleKeyCursor = nextGoogleKeyCursor;
      branchState.cumulativeReferenceCostUsd += outcome.usageReport.referenceCostUsd;

      pi.appendUsage({
        kind: "subagent",
        provider: outcome.decision.provider,
        model: outcome.decision.modelId,
        note: `copperline subtask (${params.kind}, ref=$${outcome.usageReport.referenceCostUsd.toFixed(5)})`,
        usage: {
          input: outcome.usageReport.input,
          output: outcome.usageReport.output,
          cacheRead: outcome.usageReport.cacheRead,
          cacheWrite: outcome.usageReport.cacheWrite,
          totalTokens: outcome.usageReport.totalTokens,
          cost: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            total: outcome.usageReport.actualCostUsd,
          },
        },
      });

      return {
        content: [
          {
            type: "text",
            text: `[subtask ${params.kind} -> ${outcome.decision.provider}/${outcome.decision.modelId}, ref=$${outcome.usageReport.referenceCostUsd.toFixed(5)}]\n\n${outcome.outputText}`,
          },
        ],
        details: outcome,
        isError: outcome.isError,
      };
    },
  });

  // Engineer visibility + kill switch: `/route`
  pi.registerCommand("route", {
    description:
      "Inspect Copperline routing decisions, switch engines, print receipt, or toggle kill switch (/route off|on|engine|receipt)",
    async handler(args, ctx) {
      const activeTracer = ensureTracer(ctx);
      const trimmed = args.trim();
      const [sub, ...rest] = trimmed.split(/\s+/);
      const cmd = (sub || "status").toLowerCase();
      const pinnedDefault = `${policy.models.strong.provider}/${policy.models.strong.id}`;

      if (cmd === "off") {
        const targetRef = rest[0] || pinnedDefault;
        const [prov, ...modelParts] = targetRef.split("/");
        const modId = modelParts.join("/");
        const physical = prov && modId ? ctx.modelRegistry.find(prov, modId) : ctx.modelRegistry.find(policy.models.strong.provider, policy.models.strong.id);
        if (!physical) {
          ctx.ui.notify(`Could not find physical model ${targetRef}`, "error");
          return;
        }
        const ok = await pi.setModel(physical);
        if (!ok) {
          ctx.ui.notify(`No credentials configured for ${physical.provider}/${physical.id}`, "error");
          return;
        }
        branchState.routingEnabled = false;
        pi.appendEntry("copperline-kill-switch", {
          routingEnabled: false,
          pinnedModel: `${physical.provider}/${physical.id}`,
          ts: new Date().toISOString(),
        });
        activeTracer.appendDecision({
          schemaVersion: "1.0.0",
          seq: activeTracer.nextSeq(),
          ts: new Date().toISOString(),
          sessionId: activeSessionId,
          taskId: activeTaskId,
          runConfig: activeRunConfig,
          policyVersion: policy.version,
          level: "call",
          reason: "user",
          turnIndex: signals.turnIndex,
          callIndex: signals.callIndex,
          engineId: "kill-switch",
          engineInput: {
            level: "call",
            reason: "user",
            promptText: "/route off",
            estimatedPrefixTokens: 0,
            estimatedNewTokens: 0,
            cacheWarm: false,
            cacheAgeMs: null,
            signals: { ...signals },
            targetP50LatencyMs: policy.latency.target_p50_ms,
          },
          engineOutput: {
            engineId: "kill-switch",
            suggestedTier: "strong",
            suggestedEffort: "high",
            confidence: 1,
            reason: "Engineer invoked /route off kill switch",
            expectedRemainingCalls: 1,
          },
          policyRule: "kill_switch_off",
          floorTier: "strong",
          floorReason: "manual_kill_switch",
          previousModel: branchState.currentModelKey ?? null,
          selectedModel: `${physical.provider}/${physical.id}`,
          selectedEffort: physical.reasoning ? "high" : "off",
          keyEnvName: null,
          switched: true,
          switchVetoedBy: null,
          isColdCache: true,
          stayVsSwitchEstimate: {
            prefixTokens: 0,
            newTokens: 0,
            assumedOutputTokens: 0,
            currentModelKey: branchState.currentModelKey ?? null,
            targetModelKey: `${physical.provider}/${physical.id}`,
            currentCacheWarm: false,
            currentCacheAgeMs: null,
            stayCostUsd: 0,
            switchCostUsd: 0,
            targetWarmCallCostUsd: 0,
            expectedRemainingCalls: 1,
            amortizedSavingsUsd: 0,
            netBreakevenCalls: null,
            paybackPasses: true,
          },
          reportedUsage: null,
        });
        if (ctx.hasUI) {
          ctx.ui.setStatus("copperline-router", `OFF -> pinned ${physical.provider}/${physical.id}`);
          ctx.ui.notify(`Copperline router turned OFF. Session pinned to ${physical.provider}/${physical.id}.`, "info");
        }
        return;
      }

      if (cmd === "on") {
        const autoModel = ctx.modelRegistry.find("copperline", "auto");
        if (!autoModel) {
          ctx.ui.notify("Virtual model copperline/auto is not registered", "error");
          return;
        }
        await pi.setModel(autoModel);
        branchState.routingEnabled = true;
        pi.appendEntry("copperline-kill-switch", {
          routingEnabled: true,
          pinnedModel: "copperline/auto",
          ts: new Date().toISOString(),
        });
        if (ctx.hasUI) {
          ctx.ui.setStatus("copperline-router", `copperline: ${engine.id} (v${policy.version})`);
          ctx.ui.notify(`Copperline router turned ON (copperline/auto, engine=${engine.id}).`, "info");
        }
        return;
      }

      if (cmd === "engine") {
        const requested = rest[0] || "heuristic";
        engine = createRoutingEngine(requested, { env: initialEnvSnapshot });
        branchState.engineId = engine.id;
        pi.appendEntry("copperline-engine", {
          engineId: engine.id,
          ts: new Date().toISOString(),
        });
        ctx.ui.notify(`Swapped routing engine to "${engine.id}" (policy unchanged: v${policy.version}).`, "info");
        return;
      }

      if (cmd === "receipt") {
        const receipt = buildTaskReceipt({
          sessionId: activeSessionId,
          taskId: activeTaskId,
          policy,
          engineId: engine.id,
          routingEnabled: branchState.routingEnabled,
          records: activeTracer.getRecords(),
        });
        const text = formatReceiptText(receipt);
        if (ctx.hasUI) ctx.ui.notify(text, "info");
        else console.log(text);
        return;
      }

      const explanation = formatRouteStatusExplanation({
        policy,
        engineId: engine.id,
        routingEnabled: branchState.routingEnabled,
        records: activeTracer.getRecords(),
        pinnedFallbackModel: pinnedDefault,
      });
      if (ctx.hasUI) ctx.ui.notify(explanation, "info");
      else console.log(explanation);
    },
  });
}

function findTierForModelKey(policy: RoutingPolicy, modelKey?: string): Tier | undefined {
  if (!modelKey) return undefined;
  for (const tier of policy.tiers) {
    const spec = policy.models[tier];
    if (modelKeyOf(spec.provider, spec.id) === modelKey) return tier;
    if (spec.fallback_routes?.some((fb) => modelKeyOf(fb.provider, fb.id) === modelKey)) {
      return tier;
    }
  }
  return undefined;
}

function estimateApproxLastTurnChars(messages: readonly { content?: unknown }[]): number {
  const last = messages[messages.length - 1];
  if (!last) return 256;
  return Math.max(256, Math.ceil((extractMessageText(last.content).length + 64) / 4));
}

export { readFileSync };

function parseHttpStatusFromError(errorText?: string): number | null {
  if (!errorText) return null;
  const m = errorText.match(/\b(402|403|413|429|500|502|503|504)\b/);
  return m ? Number(m[1]) : null;
}

function parseRetryDelayMs(
  errorText: string | undefined,
  kind: "413" | "429" | "403" | "503" | "other",
): number {
  if (kind === "403") {
    return 60 * 60_000;
  }
  if (errorText && /PerDay|per-day|daily|free-models-per-day|limit exceeded/i.test(errorText)) {
    return 60 * 60_000;
  }
  if (errorText) {
    const match = errorText.match(/retryDelay["']?\s*[:=]\s*["']?(\d+)s/i) ?? errorText.match(/retry in (\d+(?:\.\d+)?)s/i);
    if (match) {
      const sec = Number(match[1]);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.min(120_000, Math.max(15_000, Math.ceil(sec * 1000) + 2_000));
      }
    }
  }
  return kind === "429" ? 65_000 : 25_000;
}
