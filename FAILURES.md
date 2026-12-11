# Observed Plugin Failures & Prediction Calibration (`FAILURES.md`)

Evaluated directly against [`PREDICTIONS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/PREDICTIONS.md) (committed prior to running `HELDOUT.md`) and [`traces/*.jsonl`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/traces/).

---

## 1. Brier Calibration Score vs [`PREDICTIONS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/PREDICTIONS.md)

| Interim Scenario (`interim/world/scenarios/`) | Predicted `p` | Observed Outcome `y` (`Best` runs) | `(p - y)^2` | Grounded Verdict & Calibration Explanation |
|---|---:|---:|---:|---|
| **`router-policy-tier-drop`** (*"Review Tasks Fall Below Expected Tier After Morning Rollout"*) | `0.08` | **`0`** | `0.0064` | **Did not happen (`policy_field_renamed` / floor bypass = 0).** `routing-policy.yaml` loaded with `failClosedReason: null` in all `5` `Best` runs (`0` drops below sensitive-path globs). **Near-misses disclosed:** (a) non-floor `step_down` on `copier` Call 62 dropped from `gemini-4-hydrogen` -> `gemini-3.1-flash-lite` after routine read calls and terminated early; (b) `strong` quota exhaustion (`limit: 20`) intentionally forced emergency failover to `standard`/`economy` tiers (`hermes` Calls 32–34). |
| **`provider-rate-limit-throttle`** (*"Cached Token Discounts Disappear After Upstream Usage Schema Shift"*) | `0.42` | **`1`** | `0.3364` | **Happened in every held-out run (`5/5` `Best` + `5/5` `A` + `5/5` `B`).** OpenRouter `:free` hit `50 RPD` (`429`) on Call 1 of every `Best` run (`0` tokens/discount); Requesty failed with `403 Forbidden` across `5/5` runs; Google `gemini-4-hydrogen` enforced an unpredicted **`20 RPD` project cap** (`hermes`, `ytmusicapi`, `fusesoc`, and `5/5` `Config A` failures). **Why `p=0.42` under-predicted:** Pre-run Dec 11 smoke tests had observed `5 RPM` and `503`s on Google and `50 RPD` on OpenRouter, but `Requesty` had not yet entered `403` bursts and Google's **`20 RPD` per-project limit on `gemini-4-hydrogen`** was not discovered until the multi-task `Best` sweep exhausted all `60` calls across 3 projects. |
| **`tasks-retry-cache-storm`** (*"Policy Feature Flag Keeps Serving Frozen Rollout State After Cache Refresh Fails"*) | `0.18` | **`1`** | `0.6724` | **Happened (`ytmusicapi` Call 78 KV eviction + Calls 81–104 `24`-call `429` retry storm).** Although `routing-policy.yaml` has no stale feature-flag cache, **both** tracked sub-risks occurred live: (a) on `ytmusicapi` Call 78 (`gemini-3.5-flash-lite`, `KEY_2`), `CacheTracker` saw `cacheWarm: true` (`1.4s` since Call 77's `96,464` cache hit), yet Google evicted the prefix and billed `100,777` uncached tokens (`cr=0`); (b) when all Google projects and Requesty cooled simultaneously at `ytmusicapi` Call 80, `pickAlternateProviderSpec` fell back to dead `openrouter` (`429`), sparking **`24` consecutive retry calls** (`Calls 81–104`). **Why `p=0.18` missed badly:** We underestimated both multi-tenant Gemini cache eviction frequency on long (`100K`) contexts and a fallback bug when *every* provider cools simultaneously. |

$$\text{Brier Score} = \frac{(0.08 - 0)^2 + (0.42 - 1)^2 + (0.18 - 1)^2}{3} = \frac{0.0064 + 0.3364 + 0.6724}{3} = \mathbf{0.3384}$$

---

## 2. Full Catalog of Observed Failures (`Best`, `A`, `B`, and Pre-Fix Incidents)

1. **`ytmusicapi` `24`-Call OpenRouter `429` Retry Storm (`traces/sigma67__ytmusicapi-909_interface.jsonl`, Calls `81–104`):**
   - **Mechanism:** When `gemini-3.5-flash-lite` hit `429` on Call 80 after all Google keys/models + Requesty had active cooldowns, `pickAlternateProviderSpec` (`plugin/src/policy.ts:1251`) fell through to `pickAvailableSpecOrFallback(policy, "economy", isAvailable)`, which ignored `soonestCooldownUntil` and repeatedly selected `openrouter` (`60m` dead daily cap) for Calls `81–104` while Pi's retry + `agent_before_settle` re-fired `retry` (`24` failed calls at `0` output, adding ~`30s` latency).
2. **Silent Server-Side Prompt-Cache Eviction (`traces/sigma67__ytmusicapi-909_interface.jsonl`, Call `78`):**
   - **Mechanism:** Call 77 on `gemini-3.5-flash-lite` (`GEMINI_API_KEY_2`) read `96,464` cached tokens (`in=2,872`); `1,437 ms` later, Call 78 on the exact same model/key received `cacheRead=0` and billed `100,777` uncached input tokens (`$0.030` spike), before Call 79 (`cr=98,493`) warmed again.
3. **`gemini-4-hydrogen` `20 RPD` Project Cap Starvation (`hermes-webui` Calls `32–34`; `Config A` `5/5` Call 1):**
   - **Mechanism:** Google AI Studio enforces `GenerateRequestsPerDayPerProjectPerModel-FreeTier: limit 20` on `gemini-4-hydrogen` (`retry in ~17h53m`). Once `Best` consumed all `60` calls across `KEY_1..KEY_3`, `hermes-webui` forced emergency cross-tier downgrades (`failover_429_cross_model_or_provider` -> `3-flash-preview` / `3.5-flash-lite`, failing `5/8` tests) and `Config A` failed `5/5` immediately on Call 1.
4. **Premature Clean-Threshold Step-Down Ending Work (`traces/copier-org__copier-2646.jsonl`, Call `62`):**
   - **Mechanism:** After `gemini-4-hydrogen` ran clean repository inspections (`Calls 59–61`, `cr=52,286`), `step_down` (`clean_tool_successes_required: 3`) allowed `heuristic` to switch back to `gemini-3.1-flash-lite` on Call 62 (`in=20,264`, `cr=32,442`), which emitted a markdown summary and exited (`Reward: 0.0`, `6/7` tests passed, `test_cleanup_on_interrupt_during_git_clone` unpatched).
5. **Warm-Cache Amortization Churn (`traces/olofk__fusesoc-776_interface.jsonl`):**
   - **Mechanism:** `10` switches between `flash-lite`, `flash-preview`, and `gemini-4-hydrogen` pushed `Best`'s reference cost to **`$0.931197`** vs **`$0.654128 [ESTIMATE]`** pinned `A` (`$0.720533` uncached input).
6. **`route_subtask` Shared `KeyHealthTracker` Omission (`traces/copier-org__copier-2646.jsonl`, Call `52`):**
   - **Mechanism:** `plugin/src/index.ts:765` did not pass parent `keyHealth` into `runIsolatedSubtask`, causing Call 52 (`search_summary`) to attempt already-cooled `openrouter` (`16,437 ms`, `in=0, out=0`).
7. **Pre-Fix Held-Out & Canary Infrastructure Incidents (Resolved Prior to Final `Best` Runs):**
   - *Incident 7a (`jobs/heldout-best-copier`, pre-`abaeca7`):* Requesty `403 {"origin":"provider","message":"Forbidden"}` killed `copier` on Call 4 because `403` was classified `"other"`. Fixed at `abaeca7` (HTTP `402`/`403` cooldown + failover).
   - *Incident 7b (`heldout-best-copier-r2` stalled canary, pre-`24f8b9c`):* `google/gemini-3.5-flash` and `3.6-flash` hung `258s–301s` (`UND_ERR_HEADERS_TIMEOUT` / `503`), and key rotation looped on the same stalled model. Fixed at `24f8b9c` (`gemini-3-flash-preview` / `3.1-flash-lite` / `3.5-flash-lite` + `>=20s` slow-stall immediate model switchover).
