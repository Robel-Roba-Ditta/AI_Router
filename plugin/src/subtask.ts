import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RoutingEngine } from "./engines/types.ts";
import { buildUsageReport, CacheTracker, modelKeyOf } from "./estimator.ts";
import type { PolicyEnforcer } from "./policy.ts";
import { DecisionTracer } from "./trace.ts";
import type {
  EngineInput,
  RoutingDecision,
  RoutingPolicy,
  SessionSignals,
  SubTaskKind,
  TokenUsageReport,
} from "./types.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const PROVIDERS_EXT_PATH = join(THIS_DIR, "providers.ts");

export interface SubTaskParams {
  goal: string;
  kind: SubTaskKind;
  relevantFiles?: string[];
  constraints?: string;
  expectedOutput: string;
}

export interface SubTaskOutcome {
  outputText: string;
  isError: boolean;
  exitCode: number | null;
  decision: RoutingDecision;
  usageReport: TokenUsageReport;
}

export function buildSubTaskSpecPrompt(spec: SubTaskParams): string {
  const files =
    spec.relevantFiles && spec.relevantFiles.length > 0
      ? spec.relevantFiles.join(", ")
      : "(discover from workspace)";
  return [
    "# Delegated Sub-Task Specification",
    `- Kind: ${spec.kind}`,
    `- Goal: ${spec.goal}`,
    `- Relevant files: ${files}`,
    `- Constraints: ${spec.constraints ?? "Keep changes strictly scoped to the goal."}`,
    `- Expected output: ${spec.expectedOutput}`,
    "",
    "Complete ONLY this bounded sub-task in a clean context and return a concise structured result matching Expected output.",
  ].join("\n");
}

export function estimateApproxTokens(text: string): number {
  return Math.max(128, Math.ceil(text.length / 4));
}

export async function runIsolatedSubtask(params: {
  cwd: string;
  spec: SubTaskParams;
  policy: RoutingPolicy;
  failClosedReason: string | null;
  enforcer: PolicyEnforcer;
  engine: RoutingEngine;
  tracker: CacheTracker;
  tracer: DecisionTracer;
  signals: SessionSignals;
  cumulativeReferenceCostUsd: number;
  lastNonErrorSwitchTurn: number | null;
  googleKeyCursor: number;
  sessionId: string;
  taskId: string;
  runConfig: string;
  baseEnv?: Record<string, string | undefined>;
  signal?: AbortSignal;
  runner?: (
    cmd: string,
    args: string[],
    options: { cwd: string; env: Record<string, string | undefined>; signal?: AbortSignal },
  ) => Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
  }>;
}): Promise<{ outcome: SubTaskOutcome; nextGoogleKeyCursor: number }> {
  const {
    cwd,
    spec,
    policy,
    failClosedReason,
    enforcer,
    engine,
    tracker,
    tracer,
    signals,
    cumulativeReferenceCostUsd,
    lastNonErrorSwitchTurn,
    googleKeyCursor,
    sessionId,
    taskId,
    runConfig,
    baseEnv = process.env,
    signal,
    runner = spawnProcess,
  } = params;

  const specPrompt = buildSubTaskSpecPrompt(spec);
  const specTokens = estimateApproxTokens(specPrompt);

  const engineInput: EngineInput = {
    level: "subtask",
    reason: "subtask",
    subtaskKind: spec.kind,
    promptText: specPrompt,
    estimatedPrefixTokens: specTokens,
    estimatedNewTokens: specTokens,
    cacheWarm: false,
    cacheAgeMs: null,
    signals: { ...signals },
    targetP50LatencyMs: policy.latency.target_p50_ms,
  };

  const suggestion = await engine.suggest(engineInput, signal);
  const { decision, nextGoogleKeyCursor } = enforcer.decide({
    policy,
    failClosedReason,
    tracker,
    input: engineInput,
    suggestion,
    cumulativeReferenceCostUsd,
    lastNonErrorSwitchTurn,
    googleKeyCursor,
    retryAttemptInTurn: 0,
    env: baseEnv,
    relevantFiles: spec.relevantFiles ?? [],
  });

  const childEnv: Record<string, string | undefined> = {
    ...baseEnv,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  };
  if (decision.keyEnvName && baseEnv[decision.keyEnvName]) {
    if (decision.provider === "google") {
      childEnv.GEMINI_API_KEY = baseEnv[decision.keyEnvName];
    } else if (decision.provider === "openrouter") {
      childEnv.OPENROUTER_API_KEY = baseEnv[decision.keyEnvName];
    } else if (decision.provider === "requesty") {
      childEnv.REQUESTY_API_KEY = baseEnv[decision.keyEnvName];
    }
  }

  const tools =
    spec.kind === "implement" || spec.kind === "architect"
      ? "read,bash,edit,write"
      : "read,grep,find,ls,bash";

  const args = [
    "--print",
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    ...(decision.provider === "requesty" ? ["--extension", PROVIDERS_EXT_PATH] : []),
    "--no-skills",
    "--no-prompt-templates",
    "--tools",
    tools,
    "--provider",
    decision.provider,
    "--model",
    decision.modelId,
    "--thinking",
    decision.thinkingLevel,
    specPrompt,
  ];

  const t0 = Date.now();
  const inv = resolvePiInvocation(args);
  const res = await runner(inv.cmd, inv.fullArgs, { cwd, env: childEnv, signal });
  const latencyMs = Math.max(1, Date.now() - t0);

  const parsed = parseSubtaskJsonOutput(res.stdout);
  const modelSpec = policy.models[decision.tier];
  const refPrices =
    modelSpec.provider === decision.provider && modelSpec.id === decision.modelId
      ? modelSpec.reference_prices_per_1m_usd
      : (modelSpec.fallback_routes?.find(
          (f) => f.provider === decision.provider && f.id === decision.modelId,
        )?.reference_prices_per_1m_usd ?? modelSpec.reference_prices_per_1m_usd);
  const actPrices =
    modelSpec.provider === decision.provider && modelSpec.id === decision.modelId
      ? modelSpec.actual_prices_per_1m_usd
      : (modelSpec.fallback_routes?.find(
          (f) => f.provider === decision.provider && f.id === decision.modelId,
        )?.actual_prices_per_1m_usd ?? modelSpec.actual_prices_per_1m_usd);

  const usageReport = buildUsageReport({
    rawUsage: parsed.usage,
    refPrices,
    actualPrices: actPrices,
    latencyMs,
    httpStatus: res.exitCode === 0 ? 200 : 500,
    estimatedCallCostUsd: decision.estimate.switchCostUsd,
  });

  tracer.appendDecision({
    schemaVersion: "1.0.0",
    seq: tracer.nextSeq(),
    ts: new Date().toISOString(),
    sessionId,
    taskId,
    runConfig,
    policyVersion: policy.version,
    level: "subtask",
    reason: "subtask",
    turnIndex: signals.turnIndex,
    callIndex: signals.callIndex,
    engineId: engine.id,
    engineInput,
    engineOutput: suggestion,
    policyRule: decision.policyRule,
    floorTier: decision.floorTier,
    floorReason: decision.floorReason,
    previousModel: null,
    selectedModel: modelKeyOf(decision.provider, decision.modelId),
    selectedEffort: decision.thinkingLevel,
    keyEnvName: decision.keyEnvName,
    switched: true,
    switchVetoedBy: decision.switchVetoedBy,
    isColdCache: true,
    stayVsSwitchEstimate: decision.estimate,
    reportedUsage: usageReport,
  });

  const isError = res.exitCode !== 0 || parsed.hasError;
  const outputText = parsed.finalText.trim() || res.stderr.trim() || "(subtask produced empty output)";

  return {
    outcome: {
      outputText,
      isError,
      exitCode: res.exitCode,
      decision,
      usageReport,
    },
    nextGoogleKeyCursor,
  };
}

function parseSubtaskJsonOutput(stdout: string): {
  finalText: string;
  hasError: boolean;
  usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number;
    totalTokens: number;
  };
} {
  let finalText = "";
  let hasError = false;
  const usage = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 0,
  };

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    try {
      const ev = JSON.parse(line) as {
        type?: string;
        message?: {
          role?: string;
          stopReason?: string;
          errorMessage?: string;
          content?: Array<{ type?: string; text?: string }>;
          usage?: {
            input?: number;
            output?: number;
            cacheRead?: number;
            cacheWrite?: number;
            reasoning?: number;
            totalTokens?: number;
          };
        };
      };
      if (ev.type === "message_end" && ev.message?.role === "assistant") {
        if (ev.message.stopReason === "error") hasError = true;
        const text = (ev.message.content ?? [])
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text)
          .join("\n");
        if (text) finalText = text;
        if (ev.message.usage) {
          usage.input += ev.message.usage.input ?? 0;
          usage.output += ev.message.usage.output ?? 0;
          usage.cacheRead += ev.message.usage.cacheRead ?? 0;
          usage.cacheWrite += ev.message.usage.cacheWrite ?? 0;
          usage.reasoning += ev.message.usage.reasoning ?? 0;
          usage.totalTokens += ev.message.usage.totalTokens ?? 0;
        }
      }
    } catch {
      // Ignore plain diagnostic lines in subprocess output.
    }
  }
  return { finalText, hasError, usage };
}

function resolvePiInvocation(args: string[]): { cmd: string; fullArgs: string[] } {
  const entry = process.argv[1];
  if (entry && /\.(?:m|c)?js$/i.test(entry) && existsSync(entry)) {
    return { cmd: process.execPath, fullArgs: [entry, ...args] };
  }
  return {
    cmd: "pi",
    fullArgs: args,
  };
}

function spawnProcess(
  cmd: string,
  args: string[],
  options: { cwd: string; env: Record<string, string | undefined>; signal?: AbortSignal },
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    const child = spawn(cmd, args, {
      cwd: options.cwd,
      env: cleanEnv,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });

    const abortHandler = () => {
      child.kill("SIGTERM");
    };
    if (options.signal) {
      if (options.signal.aborted) child.kill("SIGTERM");
      else options.signal.addEventListener("abort", abortHandler, { once: true });
    }

    child.on("close", (code) => {
      options.signal?.removeEventListener("abort", abortHandler);
      resolve({ exitCode: code, stdout, stderr });
    });
    child.on("error", (err) => {
      options.signal?.removeEventListener("abort", abortHandler);
      resolve({ exitCode: 1, stdout, stderr: `${stderr}\n${err.message}` });
    });
  });
}
