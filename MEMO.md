# Executive Memo — Copperline Pi Model Routing Evaluation (`MEMO.md`)

**To:** VP of Engineering, Copperline  
**From:** Tooling Platform Team (`copperline-router` `v1.0.0`, Pi `1.8.0` / Harbor `0.28.0`)  
**Date:** December 11, 2026  

---

## Recommendation

**Do not ship autonomous mid-session downgrades across production engineering teams yet.** Instead, deploy `copperline-router` first in **failover + visibility mode** (preserving warm caches, rotating keys/providers on `429`/`403`/`503`, and logging JSONL receipts) on sandboxed/non-sensitive repos with **`/route off` enabled by default for critical work**, while fixing three measured defects (`all-cooling retry storm` in [`policy.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/policy.ts), premature post-inspection step-downs in [`heuristic.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/engines/heuristic.ts), and `31.2%` estimator token under-counting) before enabling automatic downgrades globally.

---

## What Routing Saved and Cost on Held-Out Tasks (`HELDOUT.md`, `5` SWE-rebench Repos)

- **Reliability & Pass Rate:** Both unrouted `$0` baselines failed `0 / 5` tasks on daily free-tier limits (`Config A` `google/gemini-4-hydrogen`: `0 / 5` on Google's `20 RPD` per-project limit; `Config B` `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`: `0 / 5` on OpenRouter's `50 RPD` cap after finishing `35` calls on `copier`). `Best` (`copperline/auto`) completed all `5/5` runs with `0` Harbor exceptions and passed **`1 / 5`** (`olofk__fusesoc-776_interface`, `54` calls, `71.9%` cache hit rate).
- **Actual vs Published Reference Spend:** Every configuration spent **`$0.000000`** actual dollars on `$0` free-tier API keys. At published commercial reference rates, `Best` totaled **`$2.076222`** across all `5` tasks (`$1.495094` uncached input, `$0.322715` cached read, `$0.000000` write, `$0.258493` output; `76.0%` cache hit rate; `1,867 ms` median latency) versus **`$3.818112 [ESTIMATE]`** if those same calls had remained pinned to `google/gemini-4-hydrogen` (`-45.6%` overall reference spend).
- **Where Routing Hurt:** On our single passing task (`olofk__fusesoc-776_interface`), `10` mid-session switches repeatedly broke Gemini's prefix cache and cost **`$0.931197`** reference vs **`$0.654128 [ESTIMATE]`** pinned Strong (`+42.4%` dearer). On `copier-org__copier-2646`, stepping down to `gemini-3.1-flash-lite` on Call 62 ended work early (`6/7` tests passed), and `ytmusicapi` hit a `24`-call `429` retry storm when all keys cooled at once. Because `A` and `B` hit free-tier daily quota limits, these runs do **not** establish coding-accuracy parity against an unthrottled paid Strong baseline.

---

## What Engineers Will See & How to Turn Routing Off

- **Live status & `/route`:** The Pi footer shows the active model, tier, and running reference cost. Typing `/route` displays plain-English routing status, active policy floor, cache warmth, stay-vs-switch cost estimates, and cumulative spend. Every task prints a receipt (`$0.00` actual, commercial reference breakdown, model mix, cache hit rate, median latency, and pinned-`Strong` `[ESTIMATE]`), backed by per-call JSONL records in `traces/`.
- **Non-bypassable guardrails & one-command kill switch:** Sensitive paths (`payments/`, `auth/`, `ledger/`, `security/`, `migrations/`, `.env*`) enforce `strong` regardless of prompt wording. Any engineer can immediately disable routing and pin Pi back to a single physical model at any time by running:
  ```text
  /route off
  ```
  (pins `google/gemini-4-hydrogen`, or pass `/route off <provider/model>`; `/route on` re-enables routing).
