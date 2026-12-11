import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DecisionTraceRecord, RoutingDecision, TokenUsageReport } from "./types.ts";

export class DecisionTracer {
  readonly filePath: string;
  private readonly records: DecisionTraceRecord[] = [];
  private seq = 0;

  constructor(options: { traceDir: string; sessionId: string }) {
    mkdirSync(options.traceDir, { recursive: true });
    const safeSession = options.sessionId.replace(/[^A-Za-z0-9._-]/g, "_");
    this.filePath = join(options.traceDir, `${safeSession}.jsonl`);
  }

  nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  appendDecision(record: DecisionTraceRecord): void {
    this.records.push(record);
    mkdirSync(dirname(this.filePath), { recursive: true });
    appendFileSync(this.filePath, JSON.stringify(record) + "\n", "utf8");
  }

  attachUsageToLatestCall(
    level: DecisionTraceRecord["level"],
    usage: TokenUsageReport,
  ): DecisionTraceRecord | null {
    for (let i = this.records.length - 1; i >= 0; i--) {
      const rec = this.records[i];
      if (rec.level === level && rec.reportedUsage === null) {
        rec.reportedUsage = usage;
        this.rewriteFile();
        return rec;
      }
    }
    return null;
  }

  finalizeOutcome(outcome: string): void {
    for (const rec of this.records) {
      if (!rec.taskOutcome) {
        rec.taskOutcome = outcome;
      }
    }
    if (this.records.length > 0) {
      this.rewriteFile();
    }
  }

  getRecords(): readonly DecisionTraceRecord[] {
    return this.records;
  }

  getLatestDecisionRecord(): DecisionTraceRecord | undefined {
    return this.records[this.records.length - 1];
  }

  private rewriteFile(): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const lines = this.records.map((r) => JSON.stringify(r)).join("\n") + "\n";
    writeFileSync(this.filePath, lines, "utf8");
  }
}

export function readTraceFile(filePath: string): DecisionTraceRecord[] {
  const raw = readFileSync(filePath, "utf8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DecisionTraceRecord);
}

export function resolveTraceDir(cwd: string, env: Record<string, string | undefined>): string {
  const configured = env.COPPERLINE_TRACE_DIR?.trim();
  if (configured) return configured;
  return join(cwd, "traces");
}

export function summarizeDecisionHeadline(d: RoutingDecision): string {
  const arrow = d.switched ? "SWITCH ->" : "STAY ON";
  const cacheLabel = d.isColdCache ? "cold cache" : "warm cache";
  const est = d.estimate;
  return `${arrow} ${d.provider}/${d.modelId} [${d.tier}, effort=${d.thinkingLevel}] (${cacheLabel}, rule=${d.policyRule}, stay=$${est.stayCostUsd.toFixed(5)}, switch=$${est.switchCostUsd.toFixed(5)})`;
}
