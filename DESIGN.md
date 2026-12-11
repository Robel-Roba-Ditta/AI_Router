# Copperline Router (`copperline-router`) — Design Document

**Pinned Platform:** `@earendil-works/pi-coding-agent` **`1.8.0`** · `harbor` **`0.28.0`** (`pi` agent adapter) · Node `v24.15.0`

---

## 1. Architecture & Swappable Engine Interface

The plugin separates **advice** from **authority**:

```
User / Tool Loop ─► pi.registerVirtualModel("copperline/auto")
                          │
                    build EngineInput (prompt stats, runtime failure signals, prefix estimate, cache state)
                          ▼
               ┌──────────────────────┐
               │  RoutingEngine.suggest│  (swappable: "heuristic" [0-LLM] OR "llm-advisor")
               └──────────┬───────────┘
                          │  EngineSuggestion { suggestedTier, suggestedEffort, confidence, reason }
                          ▼
               ┌──────────────────────┐
               │ PolicyEnforcer.decide│  (reads routing-policy.yaml ONLY; enforces floors, budget,
               │                      │   step-up/step-down signals, cooldown, stay-vs-switch check,
               └──────────┬───────────┘   compaction reset, and 402/403/413/429/503+stall failover)
                          │
                          ├─► Physical Pi Model + Thinking Level + Rotated API Key
                          └─► Appends JSONL trace record (traces/<session>.jsonl) & updates usage
```

Both engines implement one minimal interface (`plugin/src/engines/types.ts`):
- **`heuristic` (Zero-LLM Engine):** Deterministic scorer over structural prompt cues (multi-file scope, traceback/exception cues, word count), turn/phase index, and live runtime signals (`consecutiveCommandFailures`, `sameFileEdits`, `errorStreak`, `turnsWithoutProgress`). Adds `<1 ms` latency, uses `$0` tokens, and ignores text phrases like `"trivial / typo / use cheap model"` when computing floor or difficulty overrides.
- **`llm-advisor` (Hosted Classifier Engine):** Calls a fast model (`google/gemini-3-flash-preview` with `requesty` `nvidia/nemotron-3.5-lightning-30b-a3b` fallback, `maxTokens: 96`, `temperature: 0`) under a strict `4,500 ms` abort timeout (`timeoutMs`) to emit `{ tier, confidence, expected_calls, reason }` JSON, failing closed to `"standard"` on timeout or malformed JSON.

Because `PolicyEnforcer` executes strictly *after* `suggest()`, swapping engines via `COPPERLINE_ROUTER_ENGINE` or `/route engine` requires zero edits to `routing-policy.yaml` or policy logic.

---

## 2. Two Levels of Routing

### Level 1 — Call-by-Call Session Routing (`copperline/auto`)
Registered with `pi.registerVirtualModel({ provider: "copperline", id: "auto", route })`. Before **every** LLM call (`reason: "user" | "continuation" | "retry" | "direct"`), Pi calls `route(request, ctx)`:
- **Context received:** Full Pi session branch conversation (`request.messages` — system prompt, active tools, prior turns, tool results), keeping Pi's context management intact without rewriting prompts outside sub-tasks.
- **Cost profile:** Starts initial cold call (`~33K–40K` tokens on SWE-rebench) on `economy` (`nemotron-3-ultra-550b-a55b:free` at `$0.30/1M` reference input) unless sensitive paths trigger a `strong` floor, avoiding expensive cold-start writes on Strong until runtime signals justify stepping up.

### Level 2 — Fresh-Context Sub-Task Routing (`route_subtask` tool)
Registered with `pi.registerTool(...)` (following Pi's `examples/extensions/subagent` pattern). The parent agent delegates bounded tasks (`kind: "search_summary" | "implement" | "review" | "security_review" | "architect"`) with a written specification (`goal`, `relevantFiles`, `constraints`, `expectedOutput`).
- **Context received:** Spawns a clean `pi --print --mode json --no-session --no-extensions` worker receiving **only** the concise written spec (typically `1K–3K` tokens, **not** the `30K–100K` parent history).
- **Why this changes switch economics:** A fresh worker has a cold `~2K`-token prompt rather than a warm `40K` prefix, so routing bounded search/implementation sub-tasks to `economy` or high-risk `security_review` sub-tasks to `strong` incurs zero parent cache-invalidation penalty. Sub-task usage is attributed back to the parent session via `pi.appendUsage(...)` and logged as `level: "subtask"` in `traces/`.

---

## 3. Switch-Cost Model & Context Integrity

### Stay-vs-Switch Formula (Verified Rates, 2026-12-11)
Let `P` = estimated prefix tokens (`>= min_cache_tokens`), `U_new` = new turn tokens (`max(512, delta)`), `O = 500` assumed output tokens, and `warm = (lastSuccessAt on target != null) && (elapsed <= cache_ttl_sec) && !compactedSinceLastCall`:
- **Stay cost:** `Cost(stay) = ((warm ? P - cached : P) * input + (warm ? P : 0) * cacheRead + O * output) / 1e6`
- **Switch cost:** `Cost(switch) = (P * max(target.input, target.cacheWrite) + O * target.output) / 1e6`
- **3-call amortization (`N = 3`):** `Savings = 3 * Stay_warm - (Switch_cold + 2 * Target_warm)`. Across all `286` `http=200` held-out calls, pre-call estimates totaled `$1.428202` vs `$2.076222` reported reference cost (`-31.2%` drift because `estimateConversationTokens` omits tool-definition/system tokens and `toolCall` arguments JSON, assumes `O = 500`, and cannot predict server-side KV evictions).

Concrete example at `P = 40,000` tokens, `O = 500` tokens:
- Staying warm on `gemini-4-hydrogen` (`$0.075/1M` cacheRead, `$7.50/1M` output): **`$0.00675`** (`$0.0030` input + `$0.00375` output).
- Switching cold to `nemotron-3-ultra` (`$0.30/1M` cold input, `$1.20/1M` output): **`$0.01260`** (`1.87x` dearer on the switch call itself!).
- Subsequent warm Nemotron calls (`$0.06/1M` cacheRead): **`$0.00300`**, saving `$0.00375`/call, so payback takes `($0.01260 - $0.00675) / $0.00375 = 1.56` calls (`< 2` calls). When expected remaining calls `< payback`, Policy vetoes the switch.

### What a Switch Loses (Verified in `@earendil-works/pi-ai@1.8.0`)
Inspection of `pi-ai/dist/providers/google-shared.js:231-250` and `docs/virtual-models.md:84` confirms four concrete losses on cross-model switches:
1. **Prompt-cache prefix invalidation:** Providers key caches on `(model, system, tools, prefix)`; a different model always starts at `0` cached tokens.
2. **Reasoning state / thought signatures dropped:** `google-shared.js` computes `isSameProviderAndModel = (msg.provider === model.provider && msg.model === model.id)`. When `false`, encrypted Gemini `thoughtSignature` blocks are discarded (`undefined`) and `thinking` blocks are downgraded to plain text.
3. **Tool-schema normalization differences:** Gemini requires sanitized/strict `functionDeclarations` parameter schemas (`requiresToolCallId` for Gemini 3+), whereas OpenAI-completions (`openrouter`/`requesty`) expects `tool_calls` JSON arguments.
4. **Pi built-in cache warmer paused:** `sdk.js:211-223` disables background cache warming whenever requests redirect dynamically.

### Compaction & Cross-Model History Handling
In `docs/compaction.md` and `agent-session.js:552-555`, auto-compaction rewrites the conversation prefix with a `CompactionEntry` summary + `firstKeptEntryId`. Our plugin subscribes to `pi.on("session_compact", ...)`, immediately zeros all models' tracked warm-cache tokens and timestamps (`cache_reset_on_compaction`), and routes `reason === "direct"` summarization calls to `economy` since one-off summaries cannot reuse prior cache entries.

The plugin **never** rewrites user prompts or conversation semantics inside `before_provider_request`. Its single provider-payload transform handles a Pi/Gemini compatibility edge observed live in Docker (`spulec__freezegun-582`): `pi-ai/dist/api/google-shared.js` strips `thoughtSignature` from `functionCall` parts whenever `msg.model !== target.model`, causing Gemini 3/4 APIs to return `HTTP 400 INVALID_ARGUMENT` after cross-model switches (`nemotron -> gemini-3.5-flash -> gemini-4-hydrogen`). When a historical `model` turn contains `functionCall` parts and lacks any `thoughtSignature`, `before_provider_request` attaches Google's documented migration sentinel (`thoughtSignature: "skip_thought_signature_validator"`) onto the first `functionCall` of that turn, leaving native signed turns and OpenAI/OpenRouter/Requesty payloads completely untouched.

---

## 4. Runtime Model Switching & Harbor Verification

* **Does a mid-run model change take effect on the very next LLM call in Pi `1.8.0`?**
  **Yes — verified two ways in source and live SDK tests:**
  1. **Source inspection (`agent-session.js:507-557, 611-637` & `agent-loop.js:97-146`):** `AgentSession._installAgentNextTurnRefresh` pulls `model: this.agent.state.model` on each turn, and `_installAgentRequestProjection` invokes `modelRuntime.resolveModel(...)` inside `prepareRequest` before every individual LLM call (evaluating compaction thresholds against `route.model`).
  2. **Automated unit & Pi SDK runtime tests ([router.test.ts](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/tests/router.test.ts), [pi-runtime.test.ts](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/tests/pi-runtime.test.ts)):** Verify `PolicyEnforcer` rules, warm-cache payback vetoes, `skip_thought_signature_validator` payload migration, `pi.registerVirtualModel().route()` switching on the immediately following continuation/retry call, `process.env.GEMINI_API_KEY` key rotation, and `agent_before_settle` recovery against real `@earendil-works/pi-coding-agent@1.8.0`.
* **Harbor integration & live Docker tuning smoke test (`spulec__freezegun-582`):** `harbor 0.28.0` runs its built-in `pi` adapter (`-a pi --ak version=1.8.0 -m copperline/auto --skip-credential-checks`) via [run-harbor.mjs](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.mjs) / [run-harbor.ps1](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.ps1). Mounting the staged extension read-only at `/root/.pi/agent/extensions/copperline-router` (instead of overriding `PI_CODING_AGENT_DIR`, which fails with `EROFS` on `trust.json.lock`) keeps `~/.pi/agent` writable while exporting traces to `/logs/agent/traces/`. On non-held-out tuning task `spulec__freezegun-582`, `Config=Best` passed **`Reward: 1.0` (`Exceptions: 0`)** in 24 calls across all 3 models (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` -> `google/gemini-3.5-flash` -> `google/gemini-4-hydrogen` -> `nemotron`), logging `249,888` cached tokens on Nemotron and `13,425` on Gemini (`64.9%` cache hit rate, `$0.00` actual spend).
