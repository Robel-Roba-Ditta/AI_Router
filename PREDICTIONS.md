# Pre-Run Failure Predictions

*Committed prior to running any held-out tasks in `HELDOUT.md` (`Brier 1950` calibration).*

Below are our calibrated probability estimates `(0.0 – 1.0)` that our own `copperline-router` plugin (running `Best` on SWE-rebench through Harbor) will trigger each incident scenario from our Sim Hours interim submission (`interim/world/scenarios/`) during this week's evaluation runs.

---

| Interim Scenario ID | Fault Mechanism | Predicted Probability `p` | Primary Basis & Mechanism Analysis |
|---|---|---:|---|
| **`router-policy-tier-drop`** | `policy_field_renamed` (unintended drop below expected tier floor) | **0.08** | **Why low:** `copperline-router` loads `routing-policy.yaml` through a strict schema validator at startup (`policy.ts`), fails closed to the `strong` floor if any floor or tier key is missing/renamed, and unit-tests prompt-injection strings against path floors. **Residual 8% risk:** A SWE-rebench task could touch security-critical Python auth/crypto code outside our hardcoded sensitive globs (e.g., `oauth.py` under `src/core/` rather than `auth/`), letting `heuristic` choose `economy` without hitting the `strong` glob floor. |
| **`provider-rate-limit-throttle`** | `usage_fields_renamed` / provider cache-discount & quota collapse (`429`/`503` or zero cache accounting) | **0.42** | **Why moderate-to-high:** Live Dec 11 preflight checks already showed **both** halves of this risk: (1) OpenRouter `:free` currently enforces a strict **50 requests/day cap** (`is_free_tier: true`) and returned `cached_tokens: 0` even on a 35,666-token prompt, while `Requesty` omits `cache_write_tokens` completely; (2) `google/gemini-4-hydrogen` already threw live `HTTP 503` on multiple keys during preflight. Across multi-turn SWE-rebench runs (`15–30` turns per task), free-tier `429`/`503` stalls or absent/divergent cached-token reporting fields on OpenRouter/Requesty are quite likely to inflate latency, force fallbacks, or cause zero-discount accounting mismatches against estimates. |
| **`tasks-retry-cache-storm`** | `stale_cache` (stale cached policy/flag or stale cache-warmth state triggering wrong switch/retry behavior) | **0.18** | **Why modest:** Unlike Copperline's simulated feature-flag microservice with a 5-minute TTL cache, `copperline-router` reads local `routing-policy.yaml` synchronously per session (`0` stale flag rollout risk). **Residual 18% risk:** Our in-memory `CacheTracker` models provider TTL (`300s` on Nemotron, `1800s` on Gemini) locally. If OpenRouter/`:free` or Requesty evicts KV/prompt cache early under multi-tenant load, the tracker can assume a warm cache (`stay` estimate too low) or miss `cache_write` vs `cacheRead` resets across provider failovers, causing suboptimal stay/switch timing or retry bursts before converging. |

---

## Calibration Note
- Probabilities reflect live Dec 11, 2026 observations of `gemini-4-hydrogen` (`503` frequency), `gemini-3.5-flash` (`200` stability), OpenRouter (`50` RPD limit and `0` reported `cached_tokens` on Nemotron `:free`), and Requesty (`nvidia/nemotron-3-ultra-550b-a55b` overflow).
- When `FAILURES.md` is authored after all held-out runs finish, each observed plugin failure will be scored with `Brier = mean((p_i - y_i)^2)` across the 3 scenarios (`y_i in {0, 1}`), and every mismatch (`y_i != round(p_i)`) will be explained from `traces/`.
