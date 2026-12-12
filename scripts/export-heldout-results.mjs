import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { computePriceUsd, modelKeyOf } from "../plugin/src/estimator.ts";
import { loadRoutingPolicy } from "../plugin/src/policy.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");
const HELDOUT_PATH = join(REPO_ROOT, "HELDOUT.md");
const POLICY_PATH = join(REPO_ROOT, "routing-policy.yaml");
const RUNS_DIR = join(REPO_ROOT, "runs");
const TRACES_DIR = join(REPO_ROOT, "traces");

const CONFIG_JOBS = {
  A: [
    "jobs/heldout-a-r2-fusesoc",
    "jobs/heldout-a-r2-copier",
    "jobs/heldout-a-r2-pyinfra",
    "jobs/heldout-a-r2-hermes",
    "jobs/heldout-a-r2-ytmusicapi",
  ],
  B: ["jobs/heldout-b-copier", "jobs/heldout-b-rest-r2"],
  Best: ["jobs/heldout-best-copier-r2", "jobs/heldout-best-rest"],
};

function parseHeldoutIds(mdText) {
  const ids = [];
  for (const line of mdText.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_.-]+):\s+https?:\/\//);
    if (m) ids.push(m[1]);
  }
  return ids;
}

function loadEnvSecrets() {
  const envFile = join(REPO_ROOT, ".env");
  if (!existsSync(envFile)) return [];
  const secrets = [];
  for (const line of readFileSync(envFile, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (val.length >= 8) secrets.push(val);
  }
  return secrets;
}

const SECRET_PATTERNS = [
  ["GOOGLE_AI_KEY_PATTERN", /AIza[0-9A-Za-z_-]{35}/g],
  ["GEMINI_AQ_KEY_PATTERN", /AQ\.[A-Za-z0-9_-]{25,}/g],
  ["OPENROUTER_KEY_PATTERN", /sk-or-v1-[0-9a-fA-F]{16,}/g],
  ["REQUESTY_KEY_PATTERN", /rqsty-sk-[A-Za-z0-9+/=_-]{16,}/g],
  ["GITHUB_TOKEN_PATTERN", /gh[pousr]_[A-Za-z0-9_]{20,}/g],
  ["OPENAI_KEY_PATTERN", /\bsk-(?:(?:proj|live|test)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})\b/g],
  ["BEARER_TOKEN_PATTERN", /\bBearer\s+[A-Za-z0-9._+/=-]{20,}/g],
];

function sanitizeAndAssertClean(text, label, secrets) {
  for (const secret of secrets) {
    if (text.includes(secret)) {
      throw new Error(`Real .env secret leak detected in ${label}`);
    }
  }
  let sanitized = text;
  for (const [name, rx] of SECRET_PATTERNS) {
    sanitized = sanitized.replace(rx, `[REDACTED_${name}]`);
  }
  for (const [name, rx] of SECRET_PATTERNS) {
    rx.lastIndex = 0;
    if (rx.test(sanitized)) {
      throw new Error(`Unredacted ${name} remained in ${label}`);
    }
  }
  return sanitized;
}

function buildPriceLookup(policyPath) {
  const { policy } = loadRoutingPolicy(policyPath);
  const map = new Map();
  for (const tier of policy.tiers) {
    const spec = policy.models[tier];
    map.set(modelKeyOf(spec.provider, spec.id), spec.reference_prices_per_1m_usd);
    for (const fb of spec.fallback_routes ?? []) {
      map.set(modelKeyOf(fb.provider, fb.id), fb.reference_prices_per_1m_usd);
    }
  }
  return map;
}

function findTrialDir(jobDirs, taskId) {
  for (const rel of jobDirs) {
    const base = join(REPO_ROOT, rel);
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const trialPath = join(base, entry.name);
      const resPath = join(trialPath, "result.json");
      if (!existsSync(resPath)) continue;
      const res = JSON.parse(readFileSync(resPath, "utf8"));
      if (res.task_id?.name === taskId) {
        return trialPath;
      }
    }
  }
  throw new Error(`Missing Harbor trial for task=${taskId} in ${jobDirs.join(", ")}`);
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function durationSec(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Number(((b - a) / 1000).toFixed(2));
}

function round6(n) {
  return Number(n.toFixed(6));
}

function addSplit(acc, add) {
  acc.uncachedInput = round6(acc.uncachedInput + add.uncachedInput);
  acc.cachedInput = round6(acc.cachedInput + add.cachedInput);
  acc.cacheWrite = round6(acc.cacheWrite + add.cacheWrite);
  acc.output = round6(acc.output + add.output);
}

function parsePiTxt(piTxt, priceLookup) {
  let calls = 0;
  let okCalls = 0;
  let errorCalls = 0;
  let uncachedInput = 0;
  let cachedRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let reasoning = 0;
  const allLatenciesMs = [];
  const okLatenciesMs = [];
  let referenceCostUsd = 0;
  const referenceSplitUsd = {
    uncachedInput: 0,
    cachedInput: 0,
    cacheWrite: 0,
    output: 0,
  };
  const errors = [];
  let receipt = null;
  let receiptText = null;

  const lines = piTxt.split(/\r?\n/);
  const receiptStartIdx = lines.findIndex((l) => l.startsWith("=== Copperline Router Receipt"));
  if (receiptStartIdx >= 0) {
    const receiptLines = [];
    for (let i = receiptStartIdx; i < lines.length; i++) {
      if (lines[i].startsWith("{")) break;
      receiptLines.push(lines[i]);
    }
    receiptText = receiptLines.join("\n").trim();
  }

  for (const line of lines) {
    if (!line.trim().startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === "message_end") {
      const m = ev.message;
      if (!m || m.role !== "assistant") continue;
      calls += 1;
      const isErr = m.stopReason === "error" || m.stopReason === "aborted";
      if (isErr) {
        errorCalls += 1;
        if (m.errorMessage) errors.push(`${m.provider}/${m.model}: ${m.errorMessage.slice(0, 180)}`);
      } else {
        okCalls += 1;
      }
      if (typeof m.durationMs === "number" && Number.isFinite(m.durationMs)) {
        allLatenciesMs.push(m.durationMs);
        if (!isErr) okLatenciesMs.push(m.durationMs);
      }
      const inTok = m.usage?.input ?? 0;
      const crTok = m.usage?.cacheRead ?? 0;
      const cwTok = m.usage?.cacheWrite ?? 0;
      const outTok = m.usage?.output ?? 0;
      const reasTok = m.usage?.reasoning ?? 0;

      uncachedInput += inTok;
      cachedRead += crTok;
      cacheWrite += cwTok;
      output += outTok;
      reasoning += reasTok;

      const key = m.provider && m.model ? modelKeyOf(m.provider, m.model) : "";
      const prices = priceLookup.get(key);
      if (prices) {
        const priced = computePriceUsd(
          {
            input: inTok,
            cacheRead: crTok,
            cacheWrite: cwTok,
            output: outTok,
          },
          prices,
        );
        referenceCostUsd = round6(referenceCostUsd + priced.total);
        addSplit(referenceSplitUsd, priced);
      }
    } else if (ev.type === "entry_appended") {
      const entry = ev.entry;
      if (entry?.customType === "copperline-receipt" && entry.data) {
        receipt = entry.data;
      }
    }
  }

  return {
    calls,
    okCalls,
    errorCalls,
    uncachedInput,
    cachedRead,
    cacheWrite,
    output,
    reasoning,
    allLatenciesMs,
    okLatenciesMs,
    referenceCostUsd,
    referenceSplitUsd,
    errors,
    receipt,
    receiptText,
  };
}

function parseBestTrace(traceRaw) {
  let records = 0;
  let callRecords = 0;
  let subtaskRecords = 0;
  let compactionRecords = 0;
  let switches = 0;
  let callSwitches = 0;
  let switchVetoes = 0;
  const httpStatusCounts = {};
  const allLatenciesMs = [];
  const okLatenciesMs = [];
  let referenceCostUsd = 0;
  const referenceSplitUsd = {
    uncachedInput: 0,
    cachedInput: 0,
    cacheWrite: 0,
    output: 0,
  };
  let uncachedInput = 0;
  let cachedRead = 0;
  let cacheWrite = 0;
  let output = 0;

  for (const line of traceRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    records += 1;
    if (rec.level === "call") callRecords += 1;
    else if (rec.level === "subtask") subtaskRecords += 1;
    else if (rec.level === "compaction") compactionRecords += 1;

    if (rec.switched) switches += 1;
    if (rec.level === "call" && rec.switched) callSwitches += 1;
    if (rec.switchVetoedBy) switchVetoes += 1;

    const u = rec.reportedUsage;
    if (u) {
      const code = String(u.httpStatus ?? "unknown");
      httpStatusCounts[code] = (httpStatusCounts[code] ?? 0) + 1;
      if (typeof u.latencyMs === "number" && Number.isFinite(u.latencyMs)) {
        allLatenciesMs.push(u.latencyMs);
        if ((u.httpStatus ?? 0) >= 200 && (u.httpStatus ?? 0) < 300) {
          okLatenciesMs.push(u.latencyMs);
        }
      }
      uncachedInput += u.input ?? 0;
      cachedRead += u.cacheRead ?? 0;
      cacheWrite += u.cacheWrite ?? 0;
      output += u.output ?? 0;
      referenceCostUsd = round6(referenceCostUsd + (u.referenceCostUsd ?? 0));
      if (u.referenceBreakdownUsd) {
        addSplit(referenceSplitUsd, u.referenceBreakdownUsd);
      }
    }
  }

  return {
    records,
    callRecords,
    subtaskRecords,
    compactionRecords,
    switches,
    callSwitches,
    switchVetoes,
    httpStatusCounts,
    allLatenciesMs,
    okLatenciesMs,
    referenceCostUsd,
    referenceSplitUsd,
    uncachedInput,
    cachedRead,
    cacheWrite,
    output,
  };
}

function main() {
  const heldoutIds = parseHeldoutIds(readFileSync(HELDOUT_PATH, "utf8"));
  if (heldoutIds.length !== 5) {
    throw new Error(`Expected 5 heldout task IDs in HELDOUT.md, found ${heldoutIds.length}`);
  }
  const secrets = loadEnvSecrets();
  const priceLookup = buildPriceLookup(POLICY_PATH);

  rmSync(RUNS_DIR, { recursive: true, force: true });
  rmSync(TRACES_DIR, { recursive: true, force: true });
  mkdirSync(RUNS_DIR, { recursive: true });
  mkdirSync(TRACES_DIR, { recursive: true });

  const perTrial = [];
  const aggregate = {
    A: {},
    B: {},
    Best: {},
  };

  for (const config of ["A", "B", "Best"]) {
    const configLatenciesAll = [];
    const configLatenciesOk = [];
    const configAgentWalls = [];
    const configTotalWalls = [];
    const configSplit = { uncachedInput: 0, cachedInput: 0, cacheWrite: 0, output: 0 };
    let passed = 0;
    let totalCalls = 0;
    let totalOkCalls = 0;
    let totalUncachedIn = 0;
    let totalCachedRead = 0;
    let totalCacheWrite = 0;
    let totalOutput = 0;
    let totalSwitches = 0;
    let totalCallSwitches = 0;
    let totalRefUsd = 0;
    let totalEstimatedPinnedAUsd = 0;

    for (const taskId of heldoutIds) {
      const srcTrial = findTrialDir(CONFIG_JOBS[config], taskId);
      const dstTrial = join(RUNS_DIR, config, taskId);
      mkdirSync(join(dstTrial, "agent"), { recursive: true });
      mkdirSync(join(dstTrial, "verifier"), { recursive: true });

      const resultRaw = sanitizeAndAssertClean(
        readFileSync(join(srcTrial, "result.json"), "utf8"),
        `${config}/${taskId}/result.json`,
        secrets,
      );
      writeFileSync(join(dstTrial, "result.json"), resultRaw, "utf8");
      const resultJson = JSON.parse(resultRaw);

      const piPath = join(srcTrial, "agent", "pi.txt");
      const piRaw = sanitizeAndAssertClean(
        readFileSync(piPath, "utf8"),
        `${config}/${taskId}/agent/pi.txt`,
        secrets,
      );
      writeFileSync(join(dstTrial, "agent", "pi.txt"), piRaw, "utf8");

      const verifierStdout = join(srcTrial, "verifier", "test-stdout.txt");
      if (existsSync(verifierStdout)) {
        const vRaw = sanitizeAndAssertClean(
          readFileSync(verifierStdout, "utf8"),
          `${config}/${taskId}/verifier/test-stdout.txt`,
          secrets,
        );
        writeFileSync(join(dstTrial, "verifier", "test-stdout.txt"), vRaw, "utf8");
      }

      const parsedPi = parsePiTxt(piRaw, priceLookup);
      let traceSummary = null;

      if (config === "Best") {
        const traceDir = join(srcTrial, "agent", "traces");
        const traceFiles = existsSync(traceDir) ? readdirSync(traceDir).filter((f) => f.endsWith(".jsonl")) : [];
        if (traceFiles.length !== 1) {
          throw new Error(`Expected 1 trace JSONL for Best/${taskId}, found ${traceFiles.length}`);
        }
        const traceRaw = sanitizeAndAssertClean(
          readFileSync(join(traceDir, traceFiles[0]), "utf8"),
          `traces/${taskId}.jsonl`,
          secrets,
        );
        writeFileSync(join(TRACES_DIR, `${taskId}.jsonl`), traceRaw, "utf8");
        traceSummary = parseBestTrace(traceRaw);

        if (parsedPi.receipt) {
          writeFileSync(
            join(dstTrial, "receipt.json"),
            `${JSON.stringify(parsedPi.receipt, null, 2)}\n`,
            "utf8",
          );
          const estA = Number(parsedPi.receipt.estimatedPinnedACostUsd ?? 0);
          totalEstimatedPinnedAUsd = round6(totalEstimatedPinnedAUsd + estA);
        }
        if (parsedPi.receiptText) {
          writeFileSync(join(dstTrial, "receipt.txt"), `${parsedPi.receiptText}\n`, "utf8");
        }
      }

      const reward = resultJson.verifier_result?.rewards?.reward ?? 0;
      const isPass = reward >= 1;
      if (isPass) passed += 1;

      const effectiveCalls = traceSummary ? traceSummary.records : parsedPi.calls;
      const effectiveUncached = traceSummary ? traceSummary.uncachedInput : parsedPi.uncachedInput;
      const effectiveCached = traceSummary ? traceSummary.cachedRead : parsedPi.cachedRead;
      const effectiveWrite = traceSummary ? traceSummary.cacheWrite : parsedPi.cacheWrite;
      const effectiveOutput = traceSummary ? traceSummary.output : parsedPi.output;
      const effectiveRefUsd = traceSummary ? traceSummary.referenceCostUsd : parsedPi.referenceCostUsd;
      const effectiveSplit = traceSummary ? traceSummary.referenceSplitUsd : parsedPi.referenceSplitUsd;
      const effectiveAllLat = traceSummary ? traceSummary.allLatenciesMs : parsedPi.allLatenciesMs;
      const effectiveOkLat = traceSummary ? traceSummary.okLatenciesMs : parsedPi.okLatenciesMs;
      const switches = traceSummary ? traceSummary.switches : 0;
      const callSwitches = traceSummary ? traceSummary.callSwitches : 0;

      const totalPromptTokens = effectiveUncached + effectiveCached + effectiveWrite;
      const cacheHitRate = totalPromptTokens > 0 ? Number((effectiveCached / totalPromptTokens).toFixed(4)) : 0;
      const agentWallSec = durationSec(resultJson.agent_execution?.started_at, resultJson.agent_execution?.finished_at);
      const totalWallSec = durationSec(resultJson.started_at, resultJson.finished_at);

      totalCalls += effectiveCalls;
      totalOkCalls += parsedPi.okCalls;
      totalUncachedIn += effectiveUncached;
      totalCachedRead += effectiveCached;
      totalCacheWrite += effectiveWrite;
      totalOutput += effectiveOutput;
      totalSwitches += switches;
      totalCallSwitches += callSwitches;
      totalRefUsd = round6(totalRefUsd + effectiveRefUsd);
      addSplit(configSplit, effectiveSplit);
      configLatenciesAll.push(...effectiveAllLat);
      configLatenciesOk.push(...effectiveOkLat);
      if (agentWallSec !== null) configAgentWalls.push(agentWallSec);
      if (totalWallSec !== null) configTotalWalls.push(totalWallSec);

      perTrial.push({
        config,
        taskId,
        trialName: srcTrial.split(/[/\\]/).pop(),
        reward,
        passed: isPass,
        exception: resultJson.exception_info ?? null,
        calls: effectiveCalls,
        okCalls: parsedPi.okCalls,
        errorCalls: parsedPi.errorCalls,
        switches,
        callSwitches,
        subtasks: traceSummary?.subtaskRecords ?? 0,
        compactions: traceSummary?.compactionRecords ?? 0,
        switchVetoes: traceSummary?.switchVetoes ?? 0,
        uncachedInputTokens: effectiveUncached,
        cachedReadTokens: effectiveCached,
        cacheWriteTokens: effectiveWrite,
        outputTokens: effectiveOutput,
        cacheHitRate,
        medianLatencyAllMs: median(effectiveAllLat),
        medianLatencyOkMs: median(effectiveOkLat),
        agentWallSec,
        totalWallSec,
        paidCostUsd: 0,
        referenceCostUsd: effectiveRefUsd,
        referenceSplitUsd: effectiveSplit,
        estimatedPinnedACostUsd: parsedPi.receipt?.estimatedPinnedACostUsd ?? null,
        httpStatusCounts: traceSummary?.httpStatusCounts ?? null,
        firstErrorSample: parsedPi.errors[0] ?? null,
      });
    }

    const totalPrompt = totalUncachedIn + totalCachedRead + totalCacheWrite;
    const avgAgentWall =
      configAgentWalls.length > 0
        ? Number((configAgentWalls.reduce((a, b) => a + b, 0) / configAgentWalls.length).toFixed(2))
        : null;
    const avgTotalWall =
      configTotalWalls.length > 0
        ? Number((configTotalWalls.reduce((a, b) => a + b, 0) / configTotalWalls.length).toFixed(2))
        : null;

    aggregate[config] = {
      tasksPassed: passed,
      totalTasks: heldoutIds.length,
      totalCalls,
      totalOkCalls,
      totalSwitches,
      totalCallSwitches,
      totalUncachedInputTokens: totalUncachedIn,
      totalCachedReadTokens: totalCachedRead,
      totalCacheWriteTokens: totalCacheWrite,
      totalOutputTokens: totalOutput,
      cacheHitRate: totalPrompt > 0 ? Number((totalCachedRead / totalPrompt).toFixed(4)) : 0,
      medianLatencyAllMs: median(configLatenciesAll),
      medianLatencyOkMs: median(configLatenciesOk),
      meanAgentWallSec: avgAgentWall,
      meanTotalWallSec: avgTotalWall,
      medianAgentWallSec: median(configAgentWalls),
      paidCostUsdTotal: 0,
      paidCostPerPassedTaskUsd: passed > 0 ? 0 : null,
      referenceCostUsdTotal: totalRefUsd,
      referenceCostPerPassedTaskUsd: passed > 0 ? round6(totalRefUsd / passed) : null,
      referenceSplitTotalUsd: configSplit,
      referenceSplitPerPassedTaskUsd:
        passed > 0
          ? {
              uncachedInput: round6(configSplit.uncachedInput / passed),
              cachedInput: round6(configSplit.cachedInput / passed),
              cacheWrite: round6(configSplit.cacheWrite / passed),
              output: round6(configSplit.output / passed),
            }
          : null,
      estimatedPinnedATotalUsd: config === "Best" ? totalEstimatedPinnedAUsd : null,
    };
  }

  const summary = {
    generatedAt: new Date().toISOString(),
    heldoutIds,
    aggregate,
    trials: perTrial,
  };
  writeFileSync(join(RUNS_DIR, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ aggregate, trialsCount: perTrial.length }, null, 2));
}

main();
