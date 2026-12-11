import type { SessionSignals } from "./types.ts";

export function createInitialSignals(): SessionSignals {
  return {
    turnIndex: 0,
    callIndex: 0,
    lastUserPrompt: "",
    touchedFiles: [],
    fileEditCounts: {},
    maxSameFileEdits: 0,
    consecutiveCommandFailures: 0,
    totalCommandFailures: 0,
    consecutiveCleanTools: 0,
    consecutiveModelErrors: 0,
    turnsWithoutProgress: 0,
    lastTurnHadProgress: false,
    recentLatenciesMs: [],
    compactionCount: 0,
  };
}

const FILE_PATH_REGEX =
  /(?:^|[\s"'`(])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?:\.[A-Za-z0-9_-]+)?|\.env[A-Za-z0-9._-]*)/g;

export function extractFilePathsFromText(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(FILE_PATH_REGEX)) {
    const candidate = match[1]?.replace(/^[./]+/, "") ?? "";
    if (candidate && !candidate.startsWith("http") && !candidate.includes("://")) {
      found.add(candidate);
    }
  }
  return [...found];
}

export function recordTouchedFile(signals: SessionSignals, rawPath: unknown): void {
  if (typeof rawPath !== "string" || !rawPath.trim()) return;
  const norm = rawPath.trim().replaceAll("\\", "/").replace(/^\.\//, "");
  if (!signals.touchedFiles.includes(norm)) {
    signals.touchedFiles.push(norm);
  }
}

export function recordToolCallSignal(
  signals: SessionSignals,
  toolName: string,
  input: Record<string, unknown> | undefined,
): void {
  if (!input) return;
  if (toolName === "read" || toolName === "edit" || toolName === "write") {
    recordTouchedFile(signals, input.path ?? input.file_path);
  }
  if (toolName === "edit" || toolName === "write") {
    const raw = (input.path ?? input.file_path) as string | undefined;
    if (typeof raw === "string" && raw.trim()) {
      const norm = raw.trim().replaceAll("\\", "/").replace(/^\.\//, "");
      const next = (signals.fileEditCounts[norm] ?? 0) + 1;
      signals.fileEditCounts[norm] = next;
      if (next > signals.maxSameFileEdits) {
        signals.maxSameFileEdits = next;
      }
      signals.lastTurnHadProgress = true;
    }
  }
  if (toolName === "bash" || toolName === "powershell") {
    const cmd = typeof input.command === "string" ? input.command : "";
    for (const p of extractFilePathsFromText(cmd)) {
      recordTouchedFile(signals, p);
    }
  }
}

export function recordToolResultSignal(
  signals: SessionSignals,
  toolName: string,
  isError: boolean,
  contentText: string,
): void {
  if (toolName === "bash" || toolName === "powershell") {
    const looksLikeTestFail =
      isError ||
      /(?:^|\s)(?:FAILED|AssertionError|Traceback|SyntaxError|ImportError|exit code [1-9])/m.test(
        contentText,
      );
    if (looksLikeTestFail) {
      signals.consecutiveCommandFailures += 1;
      signals.totalCommandFailures += 1;
      signals.consecutiveCleanTools = 0;
    } else {
      signals.consecutiveCommandFailures = 0;
      signals.consecutiveCleanTools += 1;
      signals.lastTurnHadProgress = true;
    }
    return;
  }

  if (isError) {
    signals.consecutiveCleanTools = 0;
  } else {
    signals.consecutiveCleanTools += 1;
  }
}

export function recordProviderHttpResponse(signals: SessionSignals, status: number): void {
  signals.lastHttpStatus = status;
}

export function recordModelResponseOutcome(
  signals: SessionSignals,
  params: { isError: boolean; errorText?: string; latencyMs?: number },
): void {
  if (params.latencyMs !== undefined && Number.isFinite(params.latencyMs)) {
    signals.lastLatencyMs = params.latencyMs;
    signals.recentLatenciesMs.push(params.latencyMs);
  }
  if (params.isError) {
    signals.consecutiveModelErrors += 1;
    signals.lastErrorText = params.errorText;
  } else {
    signals.consecutiveModelErrors = 0;
    signals.lastErrorText = undefined;
    if (signals.lastHttpStatus === undefined || signals.lastHttpStatus >= 400) {
      signals.lastHttpStatus = 200;
    }
  }
}

export function finalizeTurnSignals(signals: SessionSignals): void {
  if (signals.lastTurnHadProgress) {
    signals.turnsWithoutProgress = 0;
  } else {
    signals.turnsWithoutProgress += 1;
  }
  signals.lastTurnHadProgress = false;
  signals.turnIndex += 1;
}

export function recordCompactionSignal(signals: SessionSignals, nowMs = Date.now()): void {
  signals.compactionCount += 1;
  signals.lastCompactionAtMs = nowMs;
}
