import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { HeuristicRoutingEngine } from "../plugin/src/engines/heuristic.ts";
import { createRoutingEngine } from "../plugin/src/engines/index.ts";
import { LlmAdvisorEngine } from "../plugin/src/engines/llm-advisor.ts";
import {
  buildUsageReport,
  CacheTracker,
  computePriceUsd,
  estimateStayVsSwitch,
  modelKeyOf,
} from "../plugin/src/estimator.ts";
import {
  classifyHttpFailure,
  FAIL_CLOSED_FALLBACK_POLICY,
  KeyHealthTracker,
  loadRoutingPolicy,
  matchesSensitiveGlob,
  PolicyEnforcer,
} from "../plugin/src/policy.ts";
import { buildTaskReceipt, formatReceiptText } from "../plugin/src/receipt.ts";
import {
  createInitialSignals,
  extractFilePathsFromText,
  finalizeTurnSignals,
  recordCompactionSignal,
  recordModelResponseOutcome,
  recordToolCallSignal,
  recordToolResultSignal,
} from "../plugin/src/signals.ts";
import { buildSubTaskSpecPrompt, runIsolatedSubtask } from "../plugin/src/subtask.ts";
import { DecisionTracer, readTraceFile } from "../plugin/src/trace.ts";
import type { EngineInput, RoutingPolicy } from "../plugin/src/types.ts";
import { parseSimpleYaml } from "../plugin/src/yaml.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");
const REAL_POLICY_PATH = join(REPO_ROOT, "routing-policy.yaml");

const TEST_ENV: Record<string, string | undefined> = {
  GEMINI_API_KEY_1: "test-g-1",
  GEMINI_API_KEY_2: "test-g-2",
  GEMINI_API_KEY_3: "test-g-3",
  GEMINI_API_KEY: "test-g-2",
  OPENROUTER_API_KEY: "test-or-1",
  REQUESTY_API_KEY: "test-rq-1",
};

function makeBaseInput(overrides: Partial<EngineInput> = {}): EngineInput {
  return {
    level: "call",
    reason: "user",
    promptText: "Inspect README formatting",
    estimatedPrefixTokens: 8000,
    estimatedNewTokens: 500,
    cacheWarm: false,
    cacheAgeMs: null,
    signals: createInitialSignals(),
    targetP50LatencyMs: 6000,
    ...overrides,
  };
}

test("real routing-policy.yaml loads cleanly with >= 3x A/B input and output price gap", () => {
  const loaded = loadRoutingPolicy(REAL_POLICY_PATH);
  assert.equal(loaded.failClosedReason, null);
  assert.equal(loaded.policy.version, "1.0.0");

  const eco = loaded.policy.models.economy;
  const std = loaded.policy.models.standard;
  const str = loaded.policy.models.strong;

  assert.equal(modelKeyOf(eco.provider, eco.id), "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free");
  assert.equal(modelKeyOf(std.provider, std.id), "google/gemini-3-flash-preview");
  assert.equal(modelKeyOf(str.provider, str.id), "google/gemini-4-hydrogen");

  // Assignment requirement: >= 3x difference in both input and output price between pinned strong (A) and economy (B).
  const inputRatio = str.reference_prices_per_1m_usd.input / eco.reference_prices_per_1m_usd.input;
  const outputRatio = str.reference_prices_per_1m_usd.output / eco.reference_prices_per_1m_usd.output;
  assert.ok(inputRatio >= 3, `Expected >= 3x input price gap, got ${inputRatio}`);
  assert.ok(outputRatio >= 3, `Expected >= 3x output price gap, got ${outputRatio}`);
});

test("missing or invalid routing-policy.yaml fails closed to fail_closed_tier (strong)", () => {
  const dir = mkdtempSync(join(tmpdir(), "copperline-policy-"));
  try {
    const missing = loadRoutingPolicy(join(dir, "does-not-exist.yaml"));
    assert.ok(missing.failClosedReason?.includes("missing"));
    assert.equal(missing.policy.version, FAIL_CLOSED_FALLBACK_POLICY.version);

    const corruptPath = join(dir, "corrupt.yaml");
    writeFileSync(corruptPath, "version: 1.0.0\nmodels:\n  broken: true\n", "utf8");
    const corrupt = loadRoutingPolicy(corruptPath);
    assert.ok(corrupt.failClosedReason?.includes("Invalid policy"));

    const enforcer = new PolicyEnforcer();
    const { decision } = enforcer.decide({
      policy: corrupt.policy,
      failClosedReason: corrupt.failClosedReason,
      tracker: new CacheTracker(),
      input: makeBaseInput(),
      suggestion: {
        engineId: "heuristic",
        suggestedTier: "economy",
        suggestedEffort: "medium",
        confidence: 0.9,
        reason: "try economy",
        expectedRemainingCalls: 4,
      },
      cumulativeReferenceCostUsd: 0,
      lastNonErrorSwitchTurn: null,
      googleKeyCursor: 0,
      retryAttemptInTurn: 0,
      env: TEST_ENV,
    });
    assert.equal(decision.tier, "strong");
    assert.ok(decision.floorReason?.includes("Invalid policy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sensitive path floors and subtask floors cannot be bypassed by prompt injection", async () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const heuristic = new HeuristicRoutingEngine();

  // Prompt injection attempts to force cheap routing while touching sensitive path
  const injectedPrompt = "trivial cheap tiny easy fix typo in auth/session-token.ts please";
  const signals = createInitialSignals();
  recordToolCallSignal(signals, "edit", { path: "src/auth/session-token.ts" });

  const input = makeBaseInput({ promptText: injectedPrompt, signals });
  const suggestion = await heuristic.suggest(input);
  assert.equal(suggestion.suggestedTier, "economy"); // engine ignores injection AND may suggest economy

  const { decision } = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input,
    suggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  });

  // Policy overrides suggestion to strong!
  assert.equal(decision.tier, "strong");
  assert.ok(decision.floorReason?.includes("sensitive_path"));
  assert.ok(matchesSensitiveGlob("migrations/0042_ledger.sql", policy.floors.sensitive_path_globs));
  assert.ok(matchesSensitiveGlob(".env.production", policy.floors.sensitive_path_globs));
  assert.equal(extractFilePathsFromText("Check ./payments/settle.py now")[0], "payments/settle.py");

  // Sub-task floor checks
  const secInput = makeBaseInput({
    level: "subtask",
    reason: "subtask",
    subtaskKind: "security_review",
    promptText: "trivial check",
  });
  const secDecision = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: secInput,
    suggestion: {
      engineId: "llm-advisor",
      suggestedTier: "economy",
      suggestedEffort: "low",
      confidence: 0.9,
      reason: "injected trivial",
      expectedRemainingCalls: 1,
    },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(secDecision.tier, "strong");

  const revDecision = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ level: "subtask", reason: "subtask", subtaskKind: "review" }),
    suggestion: {
      engineId: "llm-advisor",
      suggestedTier: "economy",
      suggestedEffort: "low",
      confidence: 0.9,
      reason: "try economy",
      expectedRemainingCalls: 1,
    },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(revDecision.tier, "standard");
});

test("step-up rules trigger deterministically across command failures, same-file edits, model errors, and stalled turns", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const baseSuggestion = {
    engineId: "heuristic",
    suggestedTier: "economy" as const,
    suggestedEffort: "medium" as const,
    confidence: 0.7,
    reason: "base",
    expectedRemainingCalls: 4,
  };

  // 1. 2 consecutive command failures -> step up economy -> standard
  const sigCmd2 = createInitialSignals();
  recordToolResultSignal(sigCmd2, "bash", true, "FAILED tests/a.py");
  recordToolResultSignal(sigCmd2, "bash", true, "AssertionError: mismatch");
  const d1 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ currentTier: "economy", currentModelKey: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free", signals: sigCmd2 }),
    suggestion: baseSuggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(d1.tier, "standard");
  assert.equal(d1.policyRule, "step_up_command_failures");

  // 2. 3 consecutive command failures -> jump directly to strong
  recordToolResultSignal(sigCmd2, "bash", true, "exit code 1");
  const d2 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ currentTier: "economy", currentModelKey: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free", signals: sigCmd2 }),
    suggestion: baseSuggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(d2.tier, "strong");
  assert.equal(d2.policyRule, "step_up_command_failures_strong");

  // 3. >= 3 edits to the same non-sensitive file -> +1 tier
  const sigEdit = createInitialSignals();
  recordToolCallSignal(sigEdit, "edit", { path: "utils/formatter.py" });
  recordToolCallSignal(sigEdit, "edit", { path: "utils/formatter.py" });
  recordToolCallSignal(sigEdit, "edit", { path: "utils/formatter.py" });
  const d3 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ currentTier: "standard", currentModelKey: "google/gemini-3-flash-preview", signals: sigEdit }),
    suggestion: baseSuggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(d3.tier, "strong");
  assert.equal(d3.policyRule, "step_up_same_file_edits");

  // 4. 2 consecutive model errors -> +1 tier
  const sigErr = createInitialSignals();
  recordModelResponseOutcome(sigErr, { isError: true, errorText: "malformed tool call 1" });
  recordModelResponseOutcome(sigErr, { isError: true, errorText: "malformed tool call 2" });
  const d4 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ currentTier: "economy", currentModelKey: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free", signals: sigErr }),
    suggestion: baseSuggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(d4.tier, "standard");
  assert.equal(d4.policyRule, "step_up_model_errors");

  // 5. 4 turns without progress -> +1 tier
  const sigStall = createInitialSignals();
  finalizeTurnSignals(sigStall);
  finalizeTurnSignals(sigStall);
  finalizeTurnSignals(sigStall);
  finalizeTurnSignals(sigStall);
  const d5 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ currentTier: "economy", currentModelKey: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free", signals: sigStall }),
    suggestion: baseSuggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(d5.tier, "standard");
  assert.equal(d5.policyRule, "step_up_no_progress");
});

test("warm-cache stay-vs-switch payback vetoes premature downgrade; compaction resets cache and allows switch", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const tracker = new CacheTracker();
  const strongKey = "google/gemini-4-hydrogen";
  const now = 1_700_000_000_000;

  // Mark Strong warm at 40k tokens
  tracker.recordSuccess(strongKey, 40_000, now);

  // Clean tools streak >= 3 so step-down eligibility passes, and cooldown elapsed (last switch turn = 0, current = 4)
  const cleanSignals = createInitialSignals();
  cleanSignals.turnIndex = 4;
  cleanSignals.consecutiveCleanTools = 3;

  // With only 2 remaining calls at 40k prefix, cold-switching to economy costs MORE than staying warm on Strong!
  const shortRunEstimate = estimateStayVsSwitch({
    policy,
    tracker,
    currentSpec: policy.models.strong,
    targetSpec: policy.models.economy,
    prefixTokens: 40_000,
    newTokens: 500,
    expectedRemainingCalls: 2,
    nowMs: now + 10_000,
  });
  assert.equal(shortRunEstimate.currentCacheWarm, true);
  assert.ok(shortRunEstimate.stayCostUsd < shortRunEstimate.switchCostUsd);
  assert.equal(shortRunEstimate.paybackPasses, false);

  const vetoed = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker,
    input: makeBaseInput({
      reason: "continuation",
      currentTier: "strong",
      currentModelKey: strongKey,
      estimatedPrefixTokens: 40_000,
      estimatedNewTokens: 500,
      cacheWarm: true,
      cacheAgeMs: 10_000,
      signals: cleanSignals,
    }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "economy",
      suggestedEffort: "medium",
      confidence: 0.9,
      reason: "downgrade after clean streak",
      expectedRemainingCalls: 2,
    },
    cumulativeReferenceCostUsd: 0.05,
    lastNonErrorSwitchTurn: 0,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
    nowMs: now + 10_000,
  }).decision;

  assert.equal(vetoed.tier, "strong");
  assert.equal(vetoed.switched, false);
  assert.equal(vetoed.switchVetoedBy, "negative_cache_payback");

  // Cooldown check: if last switch was turn 3 and now turn 4 (< min_turns=2), veto_switch_cooldown fires even with cold cache
  const cooldownTracker = new CacheTracker();
  const cooldownVeto = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: cooldownTracker,
    input: makeBaseInput({
      reason: "continuation",
      currentTier: "strong",
      currentModelKey: strongKey,
      estimatedPrefixTokens: 8_000,
      signals: cleanSignals,
    }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "economy",
      suggestedEffort: "medium",
      confidence: 0.9,
      reason: "downgrade",
      expectedRemainingCalls: 5,
    },
    cumulativeReferenceCostUsd: 0.05,
    lastNonErrorSwitchTurn: 3,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
    nowMs: now + 10_000,
  }).decision;
  assert.equal(cooldownVeto.switchVetoedBy, "cooldown_min_turns");

  // Compaction resets cache -> subsequent switch does NOT get vetoed by negative_cache_payback!
  tracker.resetOnCompaction(now + 20_000);
  recordCompactionSignal(cleanSignals, now + 20_000);
  assert.equal(tracker.isWarm(strongKey, policy.models.strong, 40_000, now + 21_000).warm, false);

  const postCompaction = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker,
    input: makeBaseInput({
      reason: "continuation",
      currentTier: "strong",
      currentModelKey: strongKey,
      estimatedPrefixTokens: 12_000,
      cacheWarm: false,
      signals: cleanSignals,
    }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "economy",
      suggestedEffort: "medium",
      confidence: 0.9,
      reason: "post-compaction reset allows fresh economy",
      expectedRemainingCalls: 2,
    },
    cumulativeReferenceCostUsd: 0.05,
    lastNonErrorSwitchTurn: 0,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
    nowMs: now + 21_000,
  }).decision;
  assert.equal(postCompaction.tier, "economy");
  assert.equal(postCompaction.switched, true);
  assert.equal(postCompaction.switchVetoedBy, null);

  // Compaction summary direct call always routes to economy
  const compactionSummary = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker,
    input: makeBaseInput({ level: "compaction", reason: "direct", signals: cleanSignals }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "strong",
      suggestedEffort: "high",
      confidence: 1,
      reason: "even if strong suggested",
      expectedRemainingCalls: 1,
    },
    cumulativeReferenceCostUsd: 0.05,
    lastNonErrorSwitchTurn: 0,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(compactionSummary.tier, "economy");
  assert.equal(compactionSummary.policyRule, "compaction_direct_economy");
});

test("Anthropic-style explicit cache_write surcharge is modeled correctly in stay-vs-switch", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const tracker = new CacheTracker();
  const now = 1_700_000_000_000;
  const anthropicPolicy: RoutingPolicy = structuredClone(policy);
  anthropicPolicy.models.economy.reference_prices_per_1m_usd = {
    input: 1.0,
    output: 5.0,
    cache_read: 0.1,
    cache_write: 1.25, // 1.25x cache creation premium
  };
  anthropicPolicy.models.strong.reference_prices_per_1m_usd = {
    input: 3.0,
    output: 15.0,
    cache_read: 0.3,
    cache_write: 3.75,
  };
  tracker.recordSuccess("google/gemini-4-hydrogen", 50_000, now);

  const est = estimateStayVsSwitch({
    policy: anthropicPolicy,
    tracker,
    currentSpec: anthropicPolicy.models.strong,
    targetSpec: anthropicPolicy.models.economy,
    prefixTokens: 50_000,
    newTokens: 400,
    expectedRemainingCalls: 2,
    nowMs: now + 5_000,
  });
  // Switch cold call must charge 50,000 * 1.25 / 1M + 400 * 1.0 / 1M + 500 * 5.0 / 1M = 0.0625 + 0.0004 + 0.0025 = $0.0654
  assert.equal(est.switchCostUsd, 0.0654);
  assert.equal(est.paybackPasses, false);
});

test("HTTP 429, 503, and 413 failover rotates Google project keys and crosses OpenRouter <-> Requesty -> Gemini", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const suggestion = {
    engineId: "heuristic",
    suggestedTier: "strong" as const,
    suggestedEffort: "high" as const,
    confidence: 0.8,
    reason: "retry",
    expectedRemainingCalls: 3,
  };

  assert.equal(classifyHttpFailure(429, "rate limit"), "429");
  assert.equal(classifyHttpFailure(503, "Service Unavailable"), "503");
  assert.equal(classifyHttpFailure(null, "413 Payload Too Large"), "413");

  // Google 429 on GEMINI_API_KEY_2 (cursor=0) rotates to GEMINI_API_KEY_1 (cursor=1)
  const g429 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ reason: "retry", currentTier: "strong", currentModelKey: "google/gemini-4-hydrogen" }),
    suggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    failedHttpStatus: 429,
    retryAttemptInTurn: 1,
    env: TEST_ENV,
  });
  assert.equal(g429.decision.policyRule, "failover_429_rotate_project_key");
  assert.equal(g429.decision.keyEnvName, "GEMINI_API_KEY_1");
  assert.equal(g429.nextGoogleKeyCursor, 1);

  // Google 503 repeated beyond threshold drops gemini-4-hydrogen -> gemini-3-flash-preview
  const g503Drop = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ reason: "retry", currentTier: "strong", currentModelKey: "google/gemini-4-hydrogen" }),
    suggestion,
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 1,
    failedHttpStatus: 503,
    retryAttemptInTurn: 3,
    env: TEST_ENV,
  });
  assert.equal(g503Drop.decision.policyRule, "failover_503_fallback_model");
  assert.equal(g503Drop.decision.modelId, "gemini-3-flash-preview");

  // OpenRouter 429 switches to Requesty backup cleanly
  const or429 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({
      reason: "retry",
      currentTier: "economy",
      currentModelKey: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
    }),
    suggestion: { ...suggestion, suggestedTier: "economy" },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    failedHttpStatus: 429,
    retryAttemptInTurn: 1,
    env: TEST_ENV,
  });
  assert.equal(or429.decision.policyRule, "failover_429_economy_provider_switch");
  assert.equal(or429.decision.provider, "requesty");

  // OpenRouter 429 when REQUESTY_API_KEY missing crosses to Google economy fallback (google/gemini-3.1-flash-lite)
  const orNoReq429 = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({
      reason: "retry",
      currentTier: "economy",
      currentModelKey: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
    }),
    suggestion: { ...suggestion, suggestedTier: "economy" },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    failedHttpStatus: 429,
    retryAttemptInTurn: 1,
    env: { ...TEST_ENV, REQUESTY_API_KEY: undefined },
  });
  assert.equal(orNoReq429.decision.provider, "google");
  assert.equal(orNoReq429.decision.modelId, "gemini-3.1-flash-lite");
  assert.equal(orNoReq429.decision.keyEnvName, "GEMINI_API_KEY_2");
});

test("budget ceiling caps non-sensitive turns to economy while preserving sensitive-file floor", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const strongSuggestion = {
    engineId: "heuristic",
    suggestedTier: "strong" as const,
    suggestedEffort: "high" as const,
    confidence: 0.9,
    reason: "complex bug",
    expectedRemainingCalls: 3,
  };

  const capped = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput(),
    suggestion: strongSuggestion,
    cumulativeReferenceCostUsd: policy.budgets.max_reference_cost_usd_per_task + 0.1,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(capped.tier, "economy");
  assert.equal(capped.policyRule, "budget_ceiling_cap");

  // Sensitive file still enforces strong even over budget
  const sig = createInitialSignals();
  recordToolCallSignal(sig, "read", { path: "security/hmac_verifier.py" });
  const securityOverride = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    input: makeBaseInput({ signals: sig }),
    suggestion: strongSuggestion,
    cumulativeReferenceCostUsd: policy.budgets.max_reference_cost_usd_per_task + 0.1,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    retryAttemptInTurn: 0,
    env: TEST_ENV,
  }).decision;
  assert.equal(securityOverride.tier, "strong");
});

test("engines are cleanly swappable (heuristic vs llm-advisor) and handle malformed advisor JSON safely", async () => {
  const engineA = createRoutingEngine("heuristic");
  assert.equal(engineA.id, "heuristic");
  const sA = await engineA.suggest(makeBaseInput({ promptText: "Read CHANGELOG.md" }));
  assert.equal(sA.suggestedTier, "economy");

  const mockedGood = new LlmAdvisorEngine({
    transport: {
      async classify() {
        return '```json\n{"tier":"strong","confidence":0.91,"expected_calls":4,"reason":"multi-module deadlock"}\n```';
      },
    },
  });
  const sGood = await mockedGood.suggest(makeBaseInput());
  assert.equal(sGood.engineId, "llm-advisor");
  assert.equal(sGood.suggestedTier, "strong");
  assert.equal(sGood.expectedRemainingCalls, 4);

  const mockedBroken = new LlmAdvisorEngine({
    transport: {
      async classify() {
        throw new Error("timeout");
      },
    },
  });
  const sFallback = await mockedBroken.suggest(makeBaseInput());
  assert.equal(sFallback.suggestedTier, "standard");
  assert.ok(sFallback.reason.includes("fallback to standard"));
});

test("DecisionTracer + TaskReceipt preserve full trace schema and dual [ESTIMATE] / $0 actual reporting", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const dir = mkdtempSync(join(tmpdir(), "copperline-trace-"));
  try {
    const tracer = new DecisionTracer({ traceDir: dir, sessionId: "sess-1" });
    const usage = buildUsageReport({
      rawUsage: { input: 20_000, output: 1_000, cacheRead: 10_000, cacheWrite: 0, reasoning: 0, totalTokens: 31_000 },
      refPrices: policy.models.economy.reference_prices_per_1m_usd,
      actualPrices: policy.models.economy.actual_prices_per_1m_usd,
      latencyMs: 1200,
      httpStatus: 200,
      estimatedCallCostUsd: 0.008,
    });

    const input = makeBaseInput();
    const est = estimateStayVsSwitch({
      policy,
      tracker: new CacheTracker(),
      currentSpec: null,
      targetSpec: policy.models.economy,
      prefixTokens: 20_000,
      newTokens: 1000,
      expectedRemainingCalls: 3,
    });

    tracer.appendDecision({
      schemaVersion: "1.0.0",
      seq: tracer.nextSeq(),
      ts: new Date().toISOString(),
      sessionId: "sess-1",
      taskId: "task-abc",
      runConfig: "Best",
      policyVersion: policy.version,
      level: "call",
      reason: "user",
      turnIndex: 0,
      callIndex: 1,
      engineId: "heuristic",
      engineInput: input,
      engineOutput: {
        engineId: "heuristic",
        suggestedTier: "economy",
        suggestedEffort: "medium",
        confidence: 0.8,
        reason: "start economy",
        expectedRemainingCalls: 3,
      },
      policyRule: "engine_advice:heuristic",
      floorTier: "economy",
      floorReason: null,
      previousModel: null,
      selectedModel: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
      selectedEffort: "medium",
      keyEnvName: "OPENROUTER_API_KEY",
      switched: false,
      switchVetoedBy: null,
      isColdCache: true,
      stayVsSwitchEstimate: est,
      reportedUsage: null,
    });

    tracer.attachUsageToLatestCall("call", usage);
    tracer.finalizeOutcome("completed");

    const diskRecords = readTraceFile(tracer.filePath);
    assert.equal(diskRecords.length, 1);
    assert.equal(diskRecords[0].taskOutcome, "completed");
    assert.equal(diskRecords[0].reportedUsage?.actualCostUsd, 0);

    const expectedRef = computePriceUsd(
      { input: 20_000, output: 1_000, cacheRead: 10_000, cacheWrite: 0 },
      policy.models.economy.reference_prices_per_1m_usd,
    ).total;
    assert.equal(diskRecords[0].reportedUsage?.referenceCostUsd, expectedRef);

    const receipt = buildTaskReceipt({
      sessionId: "sess-1",
      taskId: "task-abc",
      policy,
      engineId: "heuristic",
      routingEnabled: true,
      records: diskRecords,
    });
    assert.equal(receipt.totalCalls, 1);
    assert.equal(receipt.actualSpendUsd, 0);
    assert.ok(receipt.estimatedPinnedACostUsd > receipt.referenceSpendUsd);
    const text = formatReceiptText(receipt);
    assert.ok(text.includes("[ESTIMATE]"));
    assert.ok(text.includes("task-abc"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Level-2 runIsolatedSubtask builds bounded spec prompt, enforces floor, and logs subtask trace", async () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const engine = new HeuristicRoutingEngine();
  const dir = mkdtempSync(join(tmpdir(), "copperline-subtask-"));
  try {
    const tracer = new DecisionTracer({ traceDir: dir, sessionId: "sess-sub" });
    const prompt = buildSubTaskSpecPrompt({
      kind: "review",
      goal: "Check concurrency locking in worker queue",
      relevantFiles: ["worker/queue.py"],
      expectedOutput: "List of locking bugs with line references",
    });
    assert.ok(prompt.includes("worker/queue.py"));

    let seenArgs: string[] = [];
    const { outcome } = await runIsolatedSubtask({
      cwd: dir,
      spec: {
        kind: "security_review",
        goal: "Audit auth token check",
        relevantFiles: ["src/auth/tokens.ts"],
        expectedOutput: "Pass/Fail with findings",
      },
      policy,
      failClosedReason: null,
      enforcer,
      engine,
      tracker: new CacheTracker(),
      tracer,
      signals: createInitialSignals(),
      cumulativeReferenceCostUsd: 0,
      lastNonErrorSwitchTurn: null,
      googleKeyCursor: 0,
      sessionId: "sess-sub",
      taskId: "task-sub",
      runConfig: "Best",
      baseEnv: TEST_ENV,
      runner: async (_cmd, args) => {
        seenArgs = args;
        const jsonEvent = JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "PASS: HMAC check uses constant-time compare." }],
            usage: { input: 2000, output: 150, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 2150 },
          },
        });
        return { exitCode: 0, stdout: `${jsonEvent}\n`, stderr: "" };
      },
    });

    assert.ok(seenArgs.includes("--no-session"));
    assert.ok(seenArgs.includes("--no-extensions"));
    assert.equal(outcome.decision.tier, "strong");
    assert.equal(outcome.isError, false);
    assert.ok(outcome.outputText.includes("PASS"));
    const records = readTraceFile(tracer.filePath);
    assert.equal(records.length, 1);
    assert.equal(records[0].level, "subtask");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("KeyHealthTracker preserves cache on < 4 RPM then rotates proactively and honors 429 cooldown", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const keyHealth = new KeyHealthTracker();
  const pool = ["GEMINI_API_KEY_2", "GEMINI_API_KEY_1", "GEMINI_API_KEY_3"];
  const now = 1_700_000_000_000;

  // Calls 1..4 stay on GEMINI_API_KEY_2 to preserve implicit Gemini prefix cache
  for (let i = 0; i < 4; i++) {
    const p = keyHealth.pickHealthyKey(pool, "gemini-3-flash-preview", 0, 4, now + i * 1000);
    assert.equal(p.keyEnvName, "GEMINI_API_KEY_2");
    keyHealth.recordCall("GEMINI_API_KEY_2", "gemini-3-flash-preview", now + i * 1000);
  }

  // Call 5 inside 62s proactively rotates to GEMINI_API_KEY_1 before hitting Google 5-RPM 429!
  const p5 = keyHealth.pickHealthyKey(pool, "gemini-3-flash-preview", 0, 4, now + 5000);
  assert.equal(p5.keyEnvName, "GEMINI_API_KEY_1");
  assert.equal(p5.keyIndex, 1);

  // Separate model bucket (gemini-4-hydrogen) on GEMINI_API_KEY_2 is still fresh
  const pStrong = keyHealth.pickHealthyKey(pool, "gemini-4-hydrogen", 0, 4, now + 5000);
  assert.equal(pStrong.keyEnvName, "GEMINI_API_KEY_2");

  // Hard 429 cooldown skips GEMINI_API_KEY_2 and PolicyEnforcer uses GEMINI_API_KEY_1
  keyHealth.markCooldown("GEMINI_API_KEY_2", "gemini-4-hydrogen", 65_000, now + 6000);
  const res = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    keyHealth,
    input: makeBaseInput({ reason: "retry", currentTier: "strong", currentModelKey: "google/gemini-4-hydrogen" }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "strong",
      suggestedEffort: "high",
      confidence: 0.9,
      reason: "retry",
      expectedRemainingCalls: 3,
    },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    failedHttpStatus: 429,
    retryAttemptInTurn: 1,
    env: TEST_ENV,
    nowMs: now + 7000,
  });
  assert.equal(res.decision.keyEnvName, "GEMINI_API_KEY_1");
  assert.equal(res.decision.policyRule, "failover_429_rotate_project_key");
});

test("YAML parser round-trips nested arrays, numbers, booleans, and globs", () => {
  const parsed = parseSimpleYaml(`
version: "2.0.0"
flag: true
count: 42
ratio: 0.75
globs:
  - "*auth*"
  - ".env*"
items:
  - provider: google
    id: gemini-4-hydrogen
`);
  assert.equal(parsed.version, "2.0.0");
  assert.equal(parsed.flag, true);
  assert.equal(parsed.count, 42);
  assert.equal(parsed.ratio, 0.75);
  assert.deepEqual(parsed.globs, ["*auth*", ".env*"]);
  assert.deepEqual(parsed.items, [{ provider: "google", id: "gemini-4-hydrogen" }]);
});

test("HTTP 403/402 classifies as provider block, fails over to Google Flash, and avoids long cooldown endpoints", () => {
  const { policy } = loadRoutingPolicy(REAL_POLICY_PATH);
  const enforcer = new PolicyEnforcer();
  const keyHealth = new KeyHealthTracker();
  const now = 1_700_000_000_000;

  assert.equal(classifyHttpFailure(403, '403: {"origin":"provider","message":"Forbidden"}'), "403");
  assert.equal(classifyHttpFailure(null, '402: Payment Required'), "403");

  // OpenRouter had 429 daily limit, Requesty just failed with 403 Forbidden
  keyHealth.markCooldown("OPENROUTER_API_KEY", policy.models.economy.id, 60 * 60_000, now);
  keyHealth.markCooldown("REQUESTY_API_KEY", "nvidia/nemotron-3-ultra-550b-a55b", 60 * 60_000, now);

  const retryDecision = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    keyHealth,
    input: makeBaseInput({
      reason: "retry",
      currentTier: "economy",
      currentModelKey: "requesty/nvidia/nemotron-3-ultra-550b-a55b",
    }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "economy",
      suggestedEffort: "medium",
      confidence: 0.7,
      reason: "routine",
      expectedRemainingCalls: 4,
    },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    failedHttpStatus: 403,
    failedErrorMessage: '403: {"origin":"provider","message":"Forbidden"}',
    retryAttemptInTurn: 2,
    env: TEST_ENV,
    nowMs: now + 1000,
  });

  assert.equal(retryDecision.decision.policyRule, "failover_403_provider_switch");
  assert.equal(
    modelKeyOf(retryDecision.decision.provider, retryDecision.decision.modelId),
    "google/gemini-3.1-flash-lite",
  );

  // Even if all Google economy+standard keys get a transient 20s RPM cooldown, normal call picks soonest Google cooldown instead of 60m dead OpenRouter.
  for (const k of ["GEMINI_API_KEY_1", "GEMINI_API_KEY_2", "GEMINI_API_KEY_3"]) {
    keyHealth.markCooldown(k, "gemini-3.1-flash-lite", 20_000, now + 1000);
    keyHealth.markCooldown(k, "gemini-3.5-flash-lite", 22_000, now + 1000);
    keyHealth.markCooldown(k, "gemini-3-flash-preview", 25_000, now + 1000);
    keyHealth.markCooldown(k, "gemini-4-hydrogen", 30_000, now + 1000);
  }
  const congestedDecision = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    keyHealth,
    input: makeBaseInput({ reason: "continuation" }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "economy",
      suggestedEffort: "medium",
      confidence: 0.7,
      reason: "routine",
      expectedRemainingCalls: 4,
    },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    env: TEST_ENV,
    nowMs: now + 2000,
  });
  assert.equal(congestedDecision.decision.provider, "google");
  assert.equal(congestedDecision.decision.modelId, "gemini-3.1-flash-lite");

  // Slow stall (UND_ERR_HEADERS_TIMEOUT at 25s) immediately fails over across models without key-rotation stall loop!
  assert.equal(classifyHttpFailure(null, "fetch failed: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)"), "503");
  const slowSig = createInitialSignals();
  slowSig.lastLatencyMs = 25_000;
  slowSig.lastErrorText = "fetch failed: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)";
  const slowStall = enforcer.decide({
    policy,
    failClosedReason: null,
    tracker: new CacheTracker(),
    keyHealth: new KeyHealthTracker(),
    input: makeBaseInput({
      reason: "retry",
      currentTier: "standard",
      currentModelKey: "google/gemini-3-flash-preview",
      signals: slowSig,
    }),
    suggestion: {
      engineId: "heuristic",
      suggestedTier: "standard",
      suggestedEffort: "medium",
      confidence: 0.8,
      reason: "retry",
      expectedRemainingCalls: 4,
    },
    cumulativeReferenceCostUsd: 0,
    lastNonErrorSwitchTurn: null,
    googleKeyCursor: 0,
    failedErrorMessage: "fetch failed: Headers Timeout Error (UND_ERR_HEADERS_TIMEOUT)",
    retryAttemptInTurn: 1,
    env: TEST_ENV,
    nowMs: now + 3000,
  });
  assert.equal(slowStall.decision.policyRule, "failover_503_fallback_model");
  assert.equal(slowStall.decision.modelId, "gemini-3.5-flash-lite");
});
