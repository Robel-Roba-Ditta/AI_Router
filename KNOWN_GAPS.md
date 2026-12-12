# Known Gaps & Post-Held-Out Findings (`KNOWN_GAPS.md`)

*Updated 2026-12-12 after re-running fresh post-reset `Config A` and `Config B` held-out baselines alongside locked `Config Best` across [`HELDOUT.md`](HELDOUT.md).*

1. **Free-Tier Quotas Still Interrupted Unrouted `Config A` (`0/5`) and `Config B` (`1/5`), Precluding Unthrottled `A` vs `Best` Parity Testing:**
   - **Google AI Studio (`Config A` `google/gemini-4-hydrogen`):** Enforces **`20 RPD` and `5 RPM`** per Google Cloud project (`GenerateRequestsPerDay/MinutePerProjectPerModel-FreeTier`). Even using `3` separate Cloud projects across the 5 held-out runs, `KEY_1` hit `20-RPD 429` after `21` OK calls on `fusesoc`, `KEY_2` hit `5-RPM 429` (`47s` `retryDelay`) after `7` calls on `copier` and exhausted `20 RPD` after `6` more calls on `hermes`, and `KEY_3` aborted after `18` OK calls on `pyinfra` via `503 UNAVAILABLE` (leaving `0` RPD for `ytmusicapi`). Unrouted `Config A` cannot complete `~40+`-call SWE-rebench tasks on a `20-RPD` project limit.
   - **OpenRouter (`Config B` `nvidia/nemotron-3-ultra-550b-a55b:free`):** Enforces **`50 RPD`** per account (`429 free-models-per-day`). On post-reset quota, `Config B` **did solve `olofk__fusesoc-776_interface` (`15/15` in `42` OK calls)**, but ran out of daily calls at Call `18` of `pyinfra` (`17` OK calls), starving `hermes` (`0` OK) and `ytmusicapi` (`0` OK), while failing `copier` earlier (`35` OK calls, `NameError: ConfigDict`).

2. **Undocumented Provider Behaviour: Google `503 UNAVAILABLE` Reports Billable Streamed Tokens (`Config A pyinfra`):**
   - In [`runs/A/pyinfra-dev__pyinfra-1679_interface/agent/pi.txt`](runs/A/pyinfra-dev__pyinfra-1679_interface/agent/pi.txt), `3` calls aborted mid-stream with `HTTP 503 UNAVAILABLE` (`stopReason: "error"`), yet Google still attached full token counts (`43,608` uncached, `73,159` cached, `3,511` output = **`120,278` tokens / `$0.097231`** ref cost) and Pi/Harbor billed them into `result.json` (`$0.530709`). Similarly, rotating project keys (`KEY_2 -> KEY_1`, `ytmusicapi` `seq: 10`) preserved `13,797` cached tokens across Cloud projects without documented guarantees, whereas `seq: 78` lost `100%` of cached tokens (`cr=0` on `100,777` input) on the same key after just `60.0s` inside the `30m` TTL.

3. **All-Providers-Cooling Bounce Storm ([`plugin/src/policy.ts`](plugin/src/policy.ts), observed in `ytmusicapi` `seq: 81–104`):**
   - Section 3 (`PolicyEnforcer.decide`) uses `soonestCooldownUntil`, whereas `pickAlternateProviderSpec` (Section 2's retry path) calls `pickAvailableSpecOrFallback` without `soonestCooldownUntil` or a fail-fast ceiling. When all Google keys + Requesty cooled together, retries bounced `24` times onto dead `openrouter` (`429`).

4. **`route_subtask` Does Not Share Parent `KeyHealthTracker` ([`plugin/src/index.ts`](plugin/src/index.ts), `copier` `seq: 52`):**
   - `runIsolatedSubtask` omitted `keyHealth`, so `copier` `seq: 52` (`search_summary`) picked already-cooled `openrouter` (`16,437 ms`, `in=0, out=0`).

5. **Pre-Call Token & Cost Estimator Under-Predicts by `31.21%` Aggregate (`$1.428202` vs `$2.076222` across `286` `http=200` calls):**
   - `estimateConversationTokens` omits system prompt + tool-schema tokens (`~2K–3K` base) and `toolCall` JSON payloads, assumes fixed `O = 500` output tokens, and cannot foresee server-side KV evictions (`ytmusicapi` `seq: 78`).

6. **Post-Veto Estimate Overwrite in Trace Log ([`plugin/src/policy.ts`](plugin/src/policy.ts)):**
   - When `veto_negative_payback` or `veto_switch_cooldown` fires and resets `targetSpec = currentSpec`, the trace builder recomputes `stayVsSwitchEstimate` against `currentSpec`, overwriting the vetoed candidate's cold-switch estimate (`ytmusicapi` `seq: 25`).

7. **Post-Clean Step-Down Sensitivity & Fallback Test Regressions (`copier` `seq: 62`, `hermes` `3/8`):**
   - `step_down.clean_tool_successes_required: 3` counts clean read/inspect calls toward the streak, allowing `copier` `seq: 62` to downgrade to `gemini-3.1-flash-lite` right before an early summary exit (`6/7`). On `hermes`, forced failover off exhausted `strong` keys (`seq: 32–34`) regressed baseline passing tests from `4/8` (`A` and `B`) down to `3/8`.

8. **Features Verified Only in Unit / SDK Suites or Tuning Runs:**
   - Sensitive-path globs (`payments/**`, `auth/**`, etc.) do not inspect ASTs, and exhausted `strong` RPD triggers failover (`hermes` `seq: 32–34`).
   - Explicit `cache_write` (`1.25x` surcharge) payback math passed [`tests/router.test.ts`](tests/router.test.ts); held-out providers billed `cache_write: 0`.
   - `llm-advisor` (`google/gemini-3-flash-preview` JSON classifier) passed live SDK tests in [`tests/pi-runtime.test.ts`](tests/pi-runtime.test.ts); the held-out sweep evaluated `heuristic`.
   - `session_compact` cache-reset + `reason: "direct"` `economy` routing passed unit tests (`tests/router.test.ts`); `0` held-out runs hit `1.0M` compaction.
