# Copperline Routing Policy (`v1.0.0`)

This document describes [routing-policy.yaml](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/routing-policy.yaml) in plain language for engineering leads, FinOps, and security reviewers. The policy file is separate from all decision engines: engines only **advise** a tier (`economy`, `standard`, `strong`) and confidence score; the Policy Enforcer runs afterwards and has final authority.

---

## 1. Allowed Models & Verified Pricing (Checked 2026-12-11)

All runs spend **$0.00 real dollars** on free-tier API keys. For enterprise switch economics and receipts, Copperline tracks **published reference rates** alongside `$0.00` actual spend:

| Tier | Primary Model (Provider / ID) | Effort | Ref Input ($/1M) | Ref Output ($/1M) | Ref Cache Read ($/1M) | Cache TTL |
|---|---|---|---:|---:|---:|---:|
| **Economy (`B`)** | `openrouter` / `nvidia/nemotron-3-ultra-550b-a55b:free` | `medium` | $0.30 | $1.20 | $0.06 | 5 min (300 s) |
| **Economy Fallback 1** | `requesty` / `nvidia/nemotron-3-ultra-550b-a55b` | `medium` | $0.30 | $1.20 | $0.06 | 5 min (300 s) |
| **Economy Fallback 2** | `google` / `gemini-3.1-flash-lite` (`6x`/`5x` vs `A`) | `medium` | $0.25 | $1.50 | $0.025 | 30 min (1800 s) |
| **Economy Fallback 3** | `google` / `gemini-3.5-flash-lite` | `medium` | $0.30 | $2.50 | $0.03 | 30 min (1800 s) |
| **Standard (Mid / Fallback Strong)** | `google` / `gemini-3-flash-preview` (fallback `gemini-3.5-flash-lite`) | `medium` | $0.50 | $3.00 | $0.05 | 30 min (1800 s) |
| **Strong (`A`)** | `google` / `gemini-4-hydrogen` | `high` | $1.50 | $7.50 | $0.075 | 30 min (1800 s) |

* **Price gap requirement check (`A` vs `B`):**
  * Input ratio: `$1.50 / $0.30 = 5.00x` (`>= 3x`)
  * Output ratio: `$7.50 / $1.20 = 6.25x` (`>= 3x`)
* **Minimum cacheable prefix:** `1,024` tokens on Google Gemini; `512` tokens on Nemotron.
* **Configuration errors fail closed:** If `routing-policy.yaml` is missing, malformed, or omits a required field, Policy defaults to the `strong` floor rather than silently dropping to `economy`.

---

## 2. Cost Ceiling & Latency Target

* **Per-task reference cost warning:** **$0.75**
* **Per-task reference cost ceiling:** **$1.50** — Once cumulative reference spend reaches `$1.50`, Policy caps non-floored work to `economy` (never breaking a sensitive-path floor).
* **Latency target:** **`8,000 ms` p50** per LLM call (`20,000 ms` marks a call as slow in decision traces).

---

## 3. Minimum Tiers (Floors) — Non-Bypassable by Prompt Text

Prompt text claiming *"this is trivial / easy / just a typo / use the cheapest model"* **cannot** lower a tier below its floor:

1. **Sensitive code paths (`strong` floor):** Any session or sub-task touching files matching `payments/**`, `auth/**`, `ledger/**`, `settlement/**`, `crypto/**`, `security/**`, `.env*`, or `migrations/**` is locked to **`strong`**.
2. **Sub-task role floors:**
   * `architect` or `security_review` sub-tasks: **`strong`**
   * `review` sub-tasks: **`standard`**
   * `implement` or `search_summary` sub-tasks: **`economy`** (unless sensitive paths are involved, which raises the floor to `strong`).
3. **Default floor:** `economy`.

---

## 4. Step-Up & Step-Down Rules (Runtime Signals)

### When the router steps UP (Policy overrides downward advice)
1. **Failing commands/tests (`consecutive_command_failures`):** `>= 2` consecutive non-zero exits steps up by 1 tier; `>= 3` jumps straight to **`strong`**.
2. **Repeated edits to the same file (`same_file_edits`):** Editing the same file `>= 3` times in a session without clean verification steps up by 1 tier.
3. **Model/tool errors (`consecutive_model_errors`):** `>= 2` consecutive errors steps up by 1 tier.
4. **No-progress turns (`turns_without_progress`):** `>= 4` consecutive turns without a file write/edit or passing test steps up by 1 tier.

### When the router steps DOWN
* Requires **`>= 3` consecutive clean tool executions** with zero active step-up signals, respects the active floor, **and** must pass the stay-vs-switch payback check (below).
* **One-off compaction summaries** (`reason: "direct"`) run in a fresh prompt with zero cache reuse and always route to **`economy`** (falling back across allowed models if `economy` is unavailable).

---

## 5. No-Switch Rules & Warm-Cache Protection

Switching models invalidates the provider prompt cache for the new model:

1. **Switch cooldown:** Do not perform non-error model switches more often than every **`2` turns**.
2. **Amortized payback veto (`require_positive_amortized_savings_on_downgrade: true`):**
   * Before switching down from a warm model (`age <= cache_ttl_sec`, `prefix >= min_cache_tokens`, and no compaction since the last call), compute:
     * **Stay cost** = `(uncached * current.input + cached * current.cache_read + 500 * current.output) / 1e6`
     * **Switch cost** = `(prefix * max(target.input, target.cache_write) + 500 * target.output) / 1e6`
     * **Projected savings over next `3` calls** = `(3 * stay_warm) - (switch_cold + 2 * target_warm)`
   * **Veto rule:** If the prefix is warm and `amortized_savings_usd <= 0`, stay on the current model (`veto_negative_payback`). Only downgrade when the cache is cold (first call, idle past TTL, post-compaction, fresh sub-task) or `3`-call amortized savings are positive.
3. **Compaction resets cache state:** After every Pi `session_compact` event, all model warm-cache tracking resets to `0`.

---

## 6. Error Recovery & Failover

| Error | Meaning | Policy Action |
|---|---|---|
| **HTTP 413** | Payload too large for endpoint | Bypass cooldown and immediately switch to an alternate provider/model. |
| **HTTP 402 / 403** | Provider credit exhaustion or upstream Forbidden block | Cool down failing endpoint for `60m`, strip failed turn via `agent_before_settle`, and immediately fail over to the next healthy provider/model. |
| **HTTP 429** | Rate limit or daily quota reached | Stay on warm Google project key up to `4` calls/62s, then proactively rotate to next deduplicated project key (`KEY_2 -> KEY_1 -> KEY_3`); on actual `429` (including Google Free-Tier `"quota exceeded... billing"` wording via `agent_before_settle`), cool down key and rotate project key or fail over across providers (`openrouter <-> requesty -> google`, `6` retries max per turn). |
| **HTTP 503 / 5xx / Stall Timeout** | Upstream capacity spike or hung request (`UND_ERR_HEADERS_TIMEOUT`, `fetch failed`, `latency >= 20s`) | On fast `503`s, retry once (`on_503_retries_before_failover: 1`) with key rotation, then fail over across models (`gemini-4-hydrogen -> gemini-3-flash-preview -> gemini-3.5-flash-lite`); on slow stalls (`>= 20s`), cool all project keys for the stalled model for `10m` and fail over immediately. |

---

## 7. Kill Switch & Visibility

* `/route` (or `/route status`): Shows current model, engine, active floor, last decision rule, cache warmth, stay-vs-switch estimates, and reference spend.
* `/route off [provider/model]`: Immediately turns off routing and pins Pi via `pi.setModel(...)` to a single physical model (default `google/gemini-4-hydrogen`).
* `/route on`: Re-enables `copperline/auto` routing.
* `/route engine <heuristic|llm-advisor>`: Hot-swaps the decision engine without touching `routing-policy.yaml`.
* Every session emits an end-of-task receipt comparing `$0.00` actual spend, cumulative reference cost (uncached/cached/output), cache hit rate, and `[ESTIMATE]` cost if pinned to `google/gemini-4-hydrogen`.
