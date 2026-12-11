import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readTraceFile } from "../plugin/src/trace.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");
const PI_NODE_MODULES = "C:/Users/robel/.pi/agent/install/releases/1.8.0/node_modules";

const piAiMod = await import(pathToFileURL(join(PI_NODE_MODULES, "@earendil-works/pi-ai/dist/index.js")).href);
const piCodingMod = await import(
  pathToFileURL(join(PI_NODE_MODULES, "@earendil-works/pi-coding-agent/dist/index.js")).href,
);
const { AuthStorage } = await import(
  pathToFileURL(join(PI_NODE_MODULES, "@earendil-works/pi-coding-agent/dist/core/auth-storage.js")).href,
);

const {
  createAssistantMessageEventStream,
  fauxAssistantMessage,
  fauxToolCall,
  fauxText,
} = piAiMod;
const {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} = piCodingMod;

function setupIsolatedEnv(traceDir: string): () => void {
  const backup: Record<string, string | undefined> = {
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_API_KEY_1: process.env.GEMINI_API_KEY_1,
    GEMINI_API_KEY_2: process.env.GEMINI_API_KEY_2,
    GEMINI_API_KEY_3: process.env.GEMINI_API_KEY_3,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    REQUESTY_API_KEY: process.env.REQUESTY_API_KEY,
    COPPERLINE_POLICY_PATH: process.env.COPPERLINE_POLICY_PATH,
    COPPERLINE_TRACE_DIR: process.env.COPPERLINE_TRACE_DIR,
    COPPERLINE_TASK_ID: process.env.COPPERLINE_TASK_ID,
    COPPERLINE_RUN_CONFIG: process.env.COPPERLINE_RUN_CONFIG,
  };

  process.env.GEMINI_API_KEY_1 = "test-gemini-key-1";
  process.env.GEMINI_API_KEY_2 = "test-gemini-key-2";
  process.env.GEMINI_API_KEY_3 = "test-gemini-key-3";
  process.env.GEMINI_API_KEY = "test-gemini-key-2";
  process.env.OPENROUTER_API_KEY = "test-openrouter-key";
  process.env.REQUESTY_API_KEY = "test-requesty-key";
  process.env.COPPERLINE_POLICY_PATH = join(REPO_ROOT, "routing-policy.yaml");
  process.env.COPPERLINE_TRACE_DIR = traceDir;
  process.env.COPPERLINE_TASK_ID = "pi-runtime-smoke";
  process.env.COPPERLINE_RUN_CONFIG = "Best";

  return () => {
    for (const [k, v] of Object.entries(backup)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

function makeAssistantResult(model: { api: string; provider: string; id: string }, content: unknown, opts: {
  stopReason?: string;
  errorMessage?: string;
  input?: number;
  output?: number;
  cacheRead?: number;
} = {}) {
  const msg = fauxAssistantMessage(content, {
    stopReason: opts.stopReason ?? "stop",
    errorMessage: opts.errorMessage,
  });
  msg.api = model.api;
  msg.provider = model.provider;
  msg.model = model.id;
  msg.usage = {
    input: opts.input ?? 1500,
    output: opts.output ?? 80,
    cacheRead: opts.cacheRead ?? 0,
    cacheWrite: 0,
    totalTokens: (opts.input ?? 1500) + (opts.output ?? 80) + (opts.cacheRead ?? 0),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  return msg;
}

test("Pi 1.8.0 loads copperline-router, switches mid-session on sensitive tool call, rotates keys on 429, and logs JSONL + receipt", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "copperline-pi-runtime-"));
  const traceDir = join(tempRoot, "traces");
  const agentDir = join(tempRoot, "agent");
  mkdirSync(join(tempRoot, "payments"), { recursive: true });
  writeFileSync(join(tempRoot, "payments", "ledger.py"), "def settle(amount): return amount\n", "utf8");
  const restoreEnv = setupIsolatedEnv(traceDir);
  const origFetch = globalThis.fetch;

  // Stub fetch so LlmAdvisorEngine test never touches network
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"tier":"standard","confidence":0.82,"expected_calls":3,"reason":"mocked advisor"}' }] } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )) as typeof fetch;

  try {
    const authStorage = AuthStorage.inMemory({
      google: { type: "api_key", key: "test-gemini-key-2" },
      openrouter: { type: "api_key", key: "test-openrouter-key" },
      requesty: { type: "api_key", key: "test-requesty-key" },
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: authStorage,
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });

    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50 },
    });
    const sessionManager = SessionManager.inMemory(tempRoot);
    const resourceLoader = new DefaultResourceLoader({
      cwd: tempRoot,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [join(REPO_ROOT, "plugin/src/index.ts")],
    });
    await resourceLoader.reload();

    const extLoad = resourceLoader.getExtensions();
    assert.equal(extLoad.errors.length, 0, `Extension load errors: ${JSON.stringify(extLoad.errors)}`);

    const seenCalls: Array<{ provider: string; modelId: string; apiKey: string | undefined }> = [];
    let callStep = 0;

    modelRuntime.streamSimple = (model: { api: string; provider: string; id: string }, _context: unknown, options: {
      onResponse?: (res: { status: number; headers: Record<string, string> }) => Promise<void> | void;
    }) => {
      callStep += 1;
      seenCalls.push({
        provider: model.provider,
        modelId: model.id,
        apiKey: model.provider === "google" ? process.env.GEMINI_API_KEY : process.env.OPENROUTER_API_KEY,
      });

      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        if (callStep === 1) {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const msg = makeAssistantResult(model, [
            fauxToolCall("read", { path: "payments/ledger.py" }),
          ], { stopReason: "toolUse", input: 4200, output: 45 });
          stream.push({ type: "done", reason: "toolUse", message: msg });
        } else if (callStep === 2) {
          if (options?.onResponse) await options.onResponse({ status: 429, headers: {} });
          const errMsg = makeAssistantResult(model, [fauxText("")], {
            stopReason: "error",
            errorMessage: "429 Too Many Requests: RESOURCE_EXHAUSTED",
            input: 0,
            output: 0,
          });
          stream.push({ type: "error", reason: "error", error: errMsg });
        } else {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const okMsg = makeAssistantResult(model, [fauxText("Completed safely.")], {
            stopReason: "stop",
            input: 4500,
            output: 90,
          });
          stream.push({ type: "done", reason: "stop", message: okMsg });
        }
      });
      return stream;
    };

    const { session } = await createAgentSession({
      cwd: tempRoot,
      agentDir,
      modelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: ["read"],
    });

    await session.bindExtensions({ mode: "print" });

    // Verify registered models, command, and custom tool via modelRuntime & resourceLoader
    const autoModel = session.modelRuntime.getModel("copperline", "auto");
    assert.ok(autoModel, "Expected copperline/auto virtual model to be registered");
    const requestyModel = session.modelRuntime.getModel("requesty", "nvidia/nemotron-3-ultra-550b-a55b");
    assert.ok(requestyModel, "Expected requesty backup model to be registered");

    const loadedExts = resourceLoader.getExtensions().extensions;
    const loadedTools = loadedExts.flatMap((e: { tools: Map<string, unknown> }) => [...e.tools.keys()]);
    const loadedCommands = loadedExts.flatMap((e: { commands: Map<string, unknown> }) => [...e.commands.keys()]);
    assert.ok(loadedTools.includes("route_subtask"), "Expected route_subtask tool registered");
    assert.ok(loadedCommands.includes("route"), "Expected /route command registered");

    await session.setModel(autoModel);
    await session.prompt("Check README status", { expandPromptTemplates: false });
    await session.waitForIdle();

    // Call 1: openrouter nemotron; Call 2: google/gemini-4-hydrogen w/ KEY_2 -> 429; Call 3: google/gemini-4-hydrogen w/ KEY_1 -> 200!
    const traceFilesPre = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    const recordsPre = traceFilesPre.length ? readTraceFile(join(traceDir, traceFilesPre[0])) : [];
    const diag = JSON.stringify({
      seenCalls,
      records: recordsPre.map((r) => ({
        seq: r.seq,
        reason: r.reason,
        rule: r.policyRule,
        floor: r.floorTier,
        floorReason: r.floorReason,
        prev: r.previousModel,
        selected: r.selectedModel,
        key: r.keyEnvName,
        status: r.reportedUsage?.httpStatus,
      })),
    });
    assert.equal(seenCalls.length, 3, `Expected 3 model calls, got ${diag}`);
    assert.equal(seenCalls[0].provider, "openrouter", diag);
    assert.equal(seenCalls[1].provider, "google", diag);
    assert.equal(seenCalls[1].modelId, "gemini-4-hydrogen", diag);
    assert.equal(seenCalls[1].apiKey, "test-gemini-key-2", diag);
    assert.equal(seenCalls[2].provider, "google", diag);
    assert.equal(seenCalls[2].modelId, "gemini-4-hydrogen", diag);
    assert.equal(seenCalls[2].apiKey, "test-gemini-key-1", diag);

    // Verify JSONL decision trace written cleanly
    const traceFiles = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(traceFiles.length, 1);
    const records = readTraceFile(join(traceDir, traceFiles[0]));
    assert.equal(records.length, 3);
    assert.equal(records[0].selectedModel, "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free");
    assert.equal(records[1].switched, true);
    assert.ok(records[1].floorReason?.includes("sensitive_path"));
    assert.equal(records[1].reportedUsage?.httpStatus, 429);
    assert.equal(records[2].policyRule, "failover_429_rotate_project_key");
    assert.equal(records[2].keyEnvName, "GEMINI_API_KEY_1");
    assert.equal(records[2].reportedUsage?.httpStatus, 200);
    assert.equal(records[2].taskOutcome, "completed");

    // Verify receipt entry stored on session branch
    const receiptEntries = session.sessionManager
      .getBranch()
      .filter((e: { type?: string; customType?: string }) => e.type === "custom" && e.customType === "copperline-receipt");
    assert.ok(receiptEntries.length >= 1, "Expected copperline-receipt entry on session branch");

    // Verify `/route off`, `/route engine llm-advisor`, `/route on` via real session.prompt slash command dispatch
    await session.prompt("/route off");
    await session.waitForIdle();
    assert.equal(session.model?.provider, "google");
    assert.equal(session.model?.id, "gemini-4-hydrogen");

    await session.prompt("/route engine llm-advisor");
    await session.waitForIdle();
    await session.prompt("/route on");
    await session.waitForIdle();
    assert.equal(session.model?.provider, "copperline");
    assert.equal(session.model?.id, "auto");

    // Subsequent prompt now runs with engine = llm-advisor without restarting session!
    await session.prompt("Second check", { expandPromptTemplates: false });
    await session.waitForIdle();
    const afterSwapRecords = readTraceFile(join(traceDir, traceFiles[0]));
    assert.ok(afterSwapRecords.some((r) => r.engineId === "llm-advisor"));

    // Verify before_provider_request injects skip_thought_signature_validator on unsigned cross-model functionCall turns only
    const patchedPayload = (await session.extensionRunner.emitBeforeProviderRequest({
      contents: [
        { role: "user", parts: [{ text: "hi" }] },
        { role: "model", parts: [{ text: "ok" }, { functionCall: { name: "bash", args: {} } }, { functionCall: { name: "read", args: {} } }] },
        { role: "model", parts: [{ functionCall: { name: "read", args: {} }, thoughtSignature: "realSig==" }, { functionCall: { name: "bash", args: {} } }] },
      ],
    })) as { contents: Array<{ parts: Array<{ thoughtSignature?: string }> }> };
    assert.equal(patchedPayload.contents[1].parts[1].thoughtSignature, "skip_thought_signature_validator");
    assert.equal(patchedPayload.contents[1].parts[2].thoughtSignature, undefined);
    assert.equal(patchedPayload.contents[2].parts[0].thoughtSignature, "realSig==");
    assert.equal(patchedPayload.contents[2].parts[1].thoughtSignature, undefined);

    // Verify session_compact event resets cache tracker and logs compaction record
    await session.extensionRunner.emit({
      type: "session_compact",
      compactionEntry: {
        type: "compaction",
        id: "cmp-1",
        parentId: null,
        timestamp: new Date().toISOString(),
        summary: "summary",
        firstKeptEntryId: "e-1",
        tokensBefore: 25000,
      },
      fromExtension: false,
    });
    const afterCompactRecords = readTraceFile(join(traceDir, traceFiles[0]));
    assert.ok(afterCompactRecords.some((r) => r.policyRule === "cache_reset_on_compaction"));

    session.dispose();
  } finally {
    globalThis.fetch = origFetch;
    restoreEnv();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("agent_before_settle recovers from non-retryable Google FreeTier 429 Quota exceeded wording by rotating project keys", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "copperline-pi-settle-"));
  const traceDir = join(tempRoot, "traces");
  const agentDir = join(tempRoot, "agent");
  const restoreEnv = setupIsolatedEnv(traceDir);

  try {
    const authStorage = AuthStorage.inMemory({
      google: { type: "api_key", key: "test-gemini-key-2" },
      openrouter: { type: "api_key", key: "test-openrouter-key" },
      requesty: { type: "api_key", key: "test-requesty-key" },
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: authStorage,
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });

    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 10, maxDelayMs: 50 },
    });
    const sessionManager = SessionManager.inMemory(tempRoot);
    const resourceLoader = new DefaultResourceLoader({
      cwd: tempRoot,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [join(REPO_ROOT, "plugin/src/index.ts")],
    });
    await resourceLoader.reload();

    const seenCalls: Array<{ modelId: string; apiKey: string | undefined }> = [];
    let attempt = 0;

    modelRuntime.streamSimple = (model: { api: string; provider: string; id: string }, _context: unknown, options: {
      onResponse?: (res: { status: number; headers: Record<string, string> }) => Promise<void> | void;
    }) => {
      attempt += 1;
      seenCalls.push({
        modelId: model.id,
        apiKey: process.env.GEMINI_API_KEY,
      });

      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        if (attempt === 1) {
          // Exact Google 5-RPM error message wording containing "Quota exceeded" and "billing" which Pi's retry.js skips!
          if (options?.onResponse) await options.onResponse({ status: 429, headers: {} });
          const errMsg = makeAssistantResult(model, [fauxText("")], {
            stopReason: "error",
            errorMessage:
              '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 5. Please retry in 52s.","status":"RESOURCE_EXHAUSTED"}}',
            input: 0,
            output: 0,
          });
          stream.push({ type: "error", reason: "error", error: errMsg });
        } else {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const okMsg = makeAssistantResult(model, [fauxText("Recovered cleanly via alternate Google key.")], {
            stopReason: "stop",
            input: 2200,
            output: 50,
          });
          stream.push({ type: "done", reason: "stop", message: okMsg });
        }
      });
      return stream;
    };

    const { session } = await createAgentSession({
      cwd: tempRoot,
      agentDir,
      modelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: ["read"],
    });
    await session.bindExtensions({ mode: "print" });

    const autoModel = session.modelRuntime.getModel("copperline", "auto");
    assert.ok(autoModel);
    await session.setModel(autoModel);

    // Include traceback + multi-file regression cues so heuristic starts directly on standard (google/gemini-3-flash-preview)
    await session.prompt("Traceback regression across multiple modules: AssertionError on assert x == y", {
      expandPromptTemplates: false,
    });
    await session.waitForIdle();

    assert.equal(seenCalls.length, 2, `Expected 2 calls (1st 429, 2nd rotated), got ${JSON.stringify(seenCalls)}`);
    assert.equal(seenCalls[0].modelId, "gemini-3-flash-preview");
    assert.equal(seenCalls[0].apiKey, "test-gemini-key-2");
    assert.equal(seenCalls[1].modelId, "gemini-3-flash-preview");
    assert.equal(seenCalls[1].apiKey, "test-gemini-key-1");

    const traceFiles = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    const records = readTraceFile(join(traceDir, traceFiles[0]));
    assert.equal(records.length, 2);
    assert.equal(records[0].reportedUsage?.httpStatus, 429);
    assert.equal(records[1].policyRule, "failover_429_rotate_project_key");
    assert.equal(records[1].keyEnvName, "GEMINI_API_KEY_1");
    assert.equal(records[1].reportedUsage?.httpStatus, 200);
    assert.equal(records[1].taskOutcome, "completed");

    session.dispose();
  } finally {
    restoreEnv();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("OpenRouter free-models-per-day 429 fails over to Requesty and stays pinned without 429 ping-pong", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "copperline-pi-or-cooldown-"));
  const traceDir = join(tempRoot, "traces");
  const agentDir = join(tempRoot, "agent");
  const restoreEnv = setupIsolatedEnv(traceDir);

  try {
    const authStorage = AuthStorage.inMemory({
      google: { type: "api_key", key: "test-gemini-key-2" },
      openrouter: { type: "api_key", key: "test-openrouter-key" },
      requesty: { type: "api_key", key: "test-requesty-key" },
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: authStorage,
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });

    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, maxDelayMs: 30 },
    });
    const sessionManager = SessionManager.inMemory(tempRoot);
    const resourceLoader = new DefaultResourceLoader({
      cwd: tempRoot,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [join(REPO_ROOT, "plugin/src/index.ts")],
    });
    await resourceLoader.reload();

    const seenProviders: string[] = [];
    let step = 0;

    modelRuntime.streamSimple = (model: { api: string; provider: string; id: string }, _context: unknown, options: {
      onResponse?: (res: { status: number; headers: Record<string, string> }) => Promise<void> | void;
    }) => {
      step += 1;
      seenProviders.push(model.provider);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        if (step === 1) {
          if (options?.onResponse) await options.onResponse({ status: 429, headers: {} });
          const errMsg = makeAssistantResult(model, [fauxText("")], {
            stopReason: "error",
            errorMessage: "Rate limit exceeded: free-models-per-day quota exceeded. Add credits.",
            input: 0,
            output: 0,
          });
          stream.push({ type: "error", reason: "error", error: errMsg });
        } else if (step === 2) {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const msg = makeAssistantResult(model, [fauxToolCall("read", { path: "README.md" })], {
            stopReason: "toolUse",
            input: 1200,
            output: 40,
          });
          stream.push({ type: "done", reason: "toolUse", message: msg });
        } else {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const msg = makeAssistantResult(model, [fauxText("Done via Requesty.")], {
            stopReason: "stop",
            input: 1500,
            output: 40,
          });
          stream.push({ type: "done", reason: "stop", message: msg });
        }
      });
      return stream;
    };

    writeFileSync(join(tempRoot, "README.md"), "# hello\n", "utf8");
    const { session } = await createAgentSession({
      cwd: tempRoot,
      agentDir,
      modelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: ["read"],
    });
    await session.bindExtensions({ mode: "print" });

    const autoModel = session.modelRuntime.getModel("copperline", "auto");
    assert.ok(autoModel);
    await session.setModel(autoModel);

    await session.prompt("Check README", { expandPromptTemplates: false });
    await session.waitForIdle();

    // Call 1 tries openrouter -> 429; Call 2 fails over to requesty; Call 3 continuation MUST stay on requesty!
    assert.deepEqual(seenProviders, ["openrouter", "requesty", "requesty"]);
    session.dispose();
  } finally {
    restoreEnv();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Pi 1.8.0 runtime recovers when OpenRouter hits 429 and Requesty returns 403 Forbidden, promoting cleanly to Google", async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "copperline-pi-rq403-"));
  const traceDir = join(tempRoot, "traces");
  const agentDir = join(tempRoot, "agent");
  mkdirSync(traceDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const restoreEnv = setupIsolatedEnv(traceDir);

  try {
    const authStorage = AuthStorage.inMemory({
      google: { type: "api_key", key: "test-gemini-key" },
      openrouter: { type: "api_key", key: "test-openrouter-key" },
      requesty: { type: "api_key", key: "test-requesty-key" },
    });
    const modelRuntime = await ModelRuntime.create({
      credentials: authStorage,
      authPath: join(agentDir, "auth.json"),
      modelsPath: join(agentDir, "models.json"),
    });

    const settingsManager = SettingsManager.inMemory({
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 10, maxDelayMs: 30 },
    });
    const sessionManager = SessionManager.inMemory(tempRoot);
    const resourceLoader = new DefaultResourceLoader({
      cwd: tempRoot,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: [join(REPO_ROOT, "plugin/src/index.ts")],
    });
    await resourceLoader.reload();

    const seenModels: string[] = [];
    let step = 0;

    modelRuntime.streamSimple = (model: { api: string; provider: string; id: string }, _context: unknown, options: {
      onResponse?: (res: { status: number; headers: Record<string, string> }) => Promise<void> | void;
    }) => {
      step += 1;
      seenModels.push(`${model.provider}/${model.id}`);
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => {
        if (step === 1) {
          if (options?.onResponse) await options.onResponse({ status: 429, headers: {} });
          const errMsg = makeAssistantResult(model, [fauxText("")], {
            stopReason: "error",
            errorMessage: "429: Rate limit exceeded: free-models-per-day.",
            input: 0,
            output: 0,
          });
          stream.push({ type: "error", reason: "error", error: errMsg });
        } else if (step === 2) {
          if (options?.onResponse) await options.onResponse({ status: 403, headers: {} });
          const errMsg = makeAssistantResult(model, [fauxText("")], {
            stopReason: "error",
            errorMessage: '403: {"origin":"provider","message":"Forbidden"}',
            input: 0,
            output: 0,
          });
          stream.push({ type: "error", reason: "error", error: errMsg });
        } else if (step === 3) {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const msg = makeAssistantResult(model, [fauxToolCall("read", { path: "README.md" })], {
            stopReason: "toolUse",
            input: 1200,
            output: 40,
          });
          stream.push({ type: "done", reason: "toolUse", message: msg });
        } else {
          if (options?.onResponse) await options.onResponse({ status: 200, headers: {} });
          const msg = makeAssistantResult(model, [fauxText("Done via Google Flash after OR 429 + Requesty 403.")], {
            stopReason: "stop",
            input: 1500,
            output: 40,
          });
          stream.push({ type: "done", reason: "stop", message: msg });
        }
      });
      return stream;
    };

    writeFileSync(join(tempRoot, "README.md"), "# hello\n", "utf8");
    const { session } = await createAgentSession({
      cwd: tempRoot,
      agentDir,
      modelRuntime,
      settingsManager,
      sessionManager,
      resourceLoader,
      tools: ["read"],
    });
    await session.bindExtensions({ mode: "print" });

    const autoModel = session.modelRuntime.getModel("copperline", "auto");
    assert.ok(autoModel);
    await session.setModel(autoModel);

    await session.prompt("Check README", { expandPromptTemplates: false });
    await session.waitForIdle();

    assert.deepEqual(seenModels, [
      "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
      "requesty/nvidia/nemotron-3-ultra-550b-a55b",
      "google/gemini-3.1-flash-lite",
      "google/gemini-3.1-flash-lite",
    ]);
    const files = readdirSync(traceDir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(files.length, 1);
    const records = readTraceFile(join(traceDir, files[0]));
    assert.equal(records[2]?.policyRule, "failover_403_provider_switch");
    assert.equal(records[3]?.selectedModel, "google/gemini-3.1-flash-lite");
    session.dispose();
  } finally {
    restoreEnv();
    rmSync(tempRoot, { recursive: true, force: true });
  }
});
