# Executive Memo — Copperline Pi Model Routing Evaluation (`MEMO.md`)

**To:** VP of Engineering, Copperline  
**From:** Tooling Platform Team (`copperline-router` `v1.0.0`, Pi `1.8.0` / Harbor `0.28.0`)  
**Date:** December 12, 2026

---

## Recommendation

**Do not enable autonomous mid-session model downgrades across Copperline engineering teams yet.** Instead, deploy `copperline-router` first in **failover + observability mode** (keeping warm prompt caches intact, rotating project keys/providers across `429`/`403`/`503` failures, and logging per-call receipts) on non-critical repositories, while fixing three measured defects ([all-cooling `429` retry storm](FAILURES.md), [premature post-inspection `step_down`](KNOWN_GAPS.md), and `31.2%` estimator token under-counting) before allowing automatic tier drops on production work.

---

## What Routing Saved and Cost on Held-Out Tasks ([`HELDOUT.md`](HELDOUT.md), `5` SWE-rebench Repos)

- **Availability & Pass Rate (`1/5` `Best` vs `1/5` `B`, `0/5` `A`):** Both `$0` unrouted baselines hit provider ceilings: `Config A` (`google/gemini-4-hydrogen`) scored **`0 / 5`** (`52` OK calls across `3` Google Cloud projects before halting on `20-RPD 429`, `5-RPM 429`, and `503 UNAVAILABLE`), while `Config B` (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`) passed **`1 / 5`** (`olofk__fusesoc-776_interface` in `42` calls) before hitting OpenRouter's `50-RPD 429` mid-way through `pyinfra` (`17` calls) and starving `hermes` and `ytmusicapi`. `Best` (`copperline/auto`) survived all `5 / 5` tasks (`285` OK calls, `0` Harbor exceptions, **`2,491 ms`** OK median latency — `3.5x` faster than `A`'s `8,782 ms` and `1.9x` faster than `B`'s `4,730 ms`) and passed **`1 / 5`** (`fusesoc`). Because `A` could not complete long tasks within `20 RPD`, these runs do **not** show accuracy parity against an unthrottled paid `gemini-4-hydrogen` baseline.
- **Actual vs Published Reference Spend:** Every configuration spent **`$0.000000`** real dollars (`$0` free-tier keys). At commercial reference prices across all `5` tasks, `Best` totaled **`$2.076222`** (`$1.495094` uncached input, `$0.322715` cached read, `$0.000000` write, `$0.258493` output; `76.0%` cache hit rate) vs **`$3.818112 [ESTIMATE]`** if stayed pinned to `google/gemini-4-hydrogen` (**`-45.6%`** reference savings).
- **Where Routing Hurt:** On our one shared winning task (`olofk__fusesoc-776_interface`), pinned **`Config B` (`$0.100509` ref, `420.38 s`, `89.0%` cache) clearly outperformed `Best` (`$0.931197` ref, `1,217.84 s`, `71.9%` cache)** — `Best`'s `10` cold switches cost **`9.26x` more than `B`** and **`+42.4%` more than `$0.654128 [ESTIMATE]`** pinned `A`. On `hermes`, downgraded fallback edits regressed baseline tests (`3/8` vs `4/8` in `A`/`B`), and `copier` stopped early (`6/7`) after Call `62`'s `step_down`.

---

## What Engineers Will See & How to Turn Routing Off

- **Clear telemetry & receipts:** The Pi footer shows the live model, tier, and reference cost. Running `/route` explains recent switching rules, active policy floors, cache warmth, and stay-vs-switch estimates; every task prints a receipt (`$0.00` actual spend, reference cost breakdown, model mix, cache hit rate, median latency, and pinned-`Strong` `[ESTIMATE]`), backed by `traces/` JSONL logs.
- **Non-bypassable sensitive floors & instant kill switch:** Sensitive globs (`payments/**`, `auth/**`, `security/**`, `.env*`, `migrations/**`) lock to `strong` regardless of prompt text, and any engineer can disable routing immediately and pin Pi to one physical model at any time:
  ```text
  /route off
  ```
  (pins `google/gemini-4-hydrogen`, or `/route off <provider/model>`; `/route on` restores `copperline/auto`).
