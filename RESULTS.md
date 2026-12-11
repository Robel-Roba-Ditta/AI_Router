# Held-Out Evaluation Results (`HELDOUT.md`)

All results below cover **strictly** the `5` shared `swe-rebench/swe-rebench-leaderboard` task IDs listed in [`HELDOUT.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/HELDOUT.md), executed via `harbor 0.28.0` (`-a pi --ak version=1.8.0`) on 2026-12-11 (`-n 1`, `0` Harbor exceptions). Raw trial artifacts sit under [`runs/`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/runs/summary.json) and full `Best` JSONL decision records sit under [`traces/`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/traces/). Non-held-out tuning runs are excluded.

Generated deterministically by [`export-heldout-results.mjs`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/export-heldout-results.mjs) into [`runs/summary.json`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/runs/summary.json).

---

## Aggregate Comparison (`A` vs `B` vs `Best` across all 5 Held-Out IDs)

| Configuration | Tasks Passed (`/5`) | Paid Cost Total / Per Passed Task | Reference Cost Total (Uncached / Cached / Write / Output) | Reference Cost Per Passed Task | Reported Cache Hit Rate (`cacheRead / prompt`) | Median Latency per Call (All / HTTP 2xx) | Mean Wall-Clock / Task (Agent Exec / Total Trial) | Switches |
|---|---:|---|---|---|---|---|---|---:|
| **`A` — Pinned Strong** (`google/gemini-4-hydrogen`, `high`) | **`0 / 5`** | `$0.000000` / `N/A` (`0` passed) | `$0.000000` (`$0.000000` / `$0.000000` / `$0.000000` / `$0.000000`) | `N/A` (`0` passed) | `0.0%` (`0` / `0`) | `1,519 ms` / `N/A` | `3.30 s` / `140.20 s` | `0` |
| **`B` — Pinned Economy** (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`) | **`0 / 5`** | `$0.000000` / `N/A` (`0` passed) | `$0.134292` (`$0.040166` / `$0.073126` / `$0.000000` / `$0.021003`) | `N/A` (`0` passed) | **`90.1%`** (`1,218,752` / `1,352,630`) | `3,759 ms` / `5,319 ms` | `154.50 s` / `356.09 s` | `0` |
| **`Best` — Copperline Router** (`copperline/auto`, `heuristic`) | **`1 / 5`** | **`$0.000000`** / **`$0.000000`** | **`$2.076222`** (`$1.495094` / `$0.322715` / `$0.000000` / `$0.258493`) | **`$2.076222`** (`$1.495094` / `$0.322715` / `$0.000000` / `$0.258493`) | `76.0%` (`7,626,679` / `10,035,599`) | **`1,867 ms`** / `2,491 ms` | `925.51 s` / `1,206.84 s` (`15m 26s` / `20m 07s`) | **`66`** (`65` call + `1` subtask) |

> **Cost basis note:** All runs spent **`$0.000000`** in actual billing via `$0` free-tier API keys. Published reference rates are computed from `routing-policy.yaml` (`v1.0.0`) per-call usage. Against Copperline's receipt estimator for staying pinned to `google/gemini-4-hydrogen` (`$3.818112 [ESTIMATE]` summed across the 5 `Best` trajectories), `Best` reduced reference spend by **`-45.6%`** (`-$1.741890`). Small `$0.000080` difference between `sum(split)` (`$2.076302`) and `total` (`$2.076222`) comes from 6-decimal per-call rounding accumulation.

---

## Per-Task Breakdown (`15` Trials)

| Held-Out Task ID | `A` Reward (Calls, Agent / Total Wall) | `B` Reward (Calls, Cache Hit, Ref USD, Agent / Total Wall) | `Best` Reward (Calls / Sw, Cache Hit, Med Lat, Ref USD vs `[ESTIMATE]`, Agent / Total Wall) |
|---|---|---|---|
| `nesquena__hermes-webui-330_interface` | `0.0` (`1` call `429`, `2.77s` / `130.18s`) | `0.0` (`4` calls `429`, `0%`, `$0.00`, `17.92s` / `143.78s`) | `0.0` (`3/8` tests; `97` calls / `16` sw, `72.1%`, `1,618 ms`, `$0.213343` vs `$0.764923 [ESTIMATE]`, `1,225.04s` / `1,632.94s`) |
| `pyinfra-dev__pyinfra-1679_interface` | `0.0` (`1` call `429`, `4.11s` / `126.51s`) | `0.0` (`4` calls `429`, `0%`, `$0.00`, `18.28s` / `146.53s`) | `0.0` (`10/13` tests; `52` calls / `17` sw, `58.5%`, `2,088 ms`, `$0.177056` vs `$0.453364 [ESTIMATE]`, `826.23s` / `1,099.65s`) |
| `copier-org__copier-2646` | `0.0` (`1` call `429`, `2.24s` / `204.35s`) | `0.0` (`39` calls: `35` OK + `4` `429`, `90.1%`, `$0.134292`, `700.34s` / `1,188.07s`) | `0.0` (`6/7` tests; `62` calls / `9` sw (`8` call+`1` sub), `78.3%`, `1,691 ms`, `$0.297310` vs `$0.348947 [ESTIMATE]`, `660.76s` / `788.60s`) |
| `olofk__fusesoc-776_interface` | `0.0` (`1` call `429`, `2.84s` / `116.65s`) | `0.0` (`4` calls `429`, `0%`, `$0.00`, `18.23s` / `144.26s`) | **`1.0` (`PASS`; `54` calls / `10` sw, `71.9%`, `5,592 ms`, `$0.931197` vs `$0.654128 [ESTIMATE]`, `1,217.84s` / `1,591.18s`)** |
| `sigma67__ytmusicapi-909_interface` | `0.0` (`1` call `429`, `4.52s` / `123.30s`) | `0.0` (`4` calls `429`, `0%`, `$0.00`, `17.73s` / `157.82s`) | `0.0` (import error; `104` calls / `14` sw, `82.1%`, `1,334 ms`, `$0.457316` vs `$1.596750 [ESTIMATE]`, `697.66s` / `921.81s`) |

---

## Where `Best` Did Worse Than `A` or `B` (Plain Statement)

1. **Failed `4 / 5` coding tasks (`80%` task failure rate on SWE-rebench):** While `Best` beat both exhausted single-provider baselines (`0/5` on `A` and `B`) by rotating keys and failing over cleanly across providers, `Best` only passed **`1 / 5`** (`olofk__fusesoc-776_interface`). On `copier-org__copier-2646`, `Best` stepped down to `gemini-3.1-flash-lite` on Call 62 and stopped with a prose summary instead of fixing the `git clone` `SIGINT` cleanup bug (`6/7` tests passed).
2. **`Best` cost `+42.4%` more than estimated pinned `A` on `olofk__fusesoc-776_interface`:** On the single passing task, `Best` incurred **`$0.931197`** in reference spend (`$0.720533` uncached input alone) vs **`$0.654128 [ESTIMATE]`** if stayed pinned to `google/gemini-4-hydrogen`, because `10` mid-session switches repeatedly broke Gemini prompt caches and re-billed `$1.50/1M` cold input writes.
3. **Lower cache hit rate than `B` (`76.0%` vs `90.1%`):** On `copier-org__copier-2646` Calls 1–35 prior to OpenRouter's daily quota cutoff, pinned `B` sustained a `90.1%` cache hit rate, whereas `Best` averaged `76.0%` (`58.5%` on `pyinfra`) due to `66` cross-model/failover switches resetting prefixes.
4. **Slower per-task wall-clock than both failed baselines:** `Best` ran full multi-step trajectories (`925.5 s` mean agent time) plus failover retries (`24`-call `429` retry burst on `ytmusicapi` Calls 81–104), whereas exhausted `A` (`3.3 s`) and `B` (`154.5 s`) exited early on `HTTP 429`. Because `A` and `B` hit daily free-tier limits (`20 RPD` on `gemini-4-hydrogen` and `50 RPD` on OpenRouter `:free`) during the Dec 11 run window, we do **not** claim a coding-accuracy superiority over a non-throttled `A` (disclosed in [`KNOWN_GAPS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/KNOWN_GAPS.md)).
