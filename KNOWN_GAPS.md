# Known Gaps & Post-Held-Out Findings (`KNOWN_GAPS.md`)

*Updated 2026-12-11 after running all `15` held-out trials (`A`, `B`, `Best`) across `HELDOUT.md`.*

1. **Exhausted Free-Tier Quotas Prevented Unthrottled `A` vs `Best` Quality Comparison (`Config A` & `Config B` `0/5`):**
   - Google AI Studio enforces **`20` RPD per project** on `google/gemini-4-hydrogen` (`GenerateRequestsPerDayPerProjectPerModel-FreeTier: limit 20`, resetting PST midnight / `~08:00 UTC`). Because `Best` exhausted all `60` daily `gemini-4-hydrogen` calls across `KEY_1..KEY_3` earlier on Dec 11, unrouted `Config A` failed `5/5` on Call 1 (`429`). Even on a fresh day, a single unrouted Google project (`20 RPD`) cannot complete a full `30–60`-call SWE-rebench trajectory.
   - `Config B` (`openrouter/nvidia/nemotron-3-ultra-550b-a55b:free`) enforces **`50` RPD** across the OpenRouter account, completing `35` OK calls on `copier-org__copier-2646` before hitting `429 free-models-per-day` across the remaining calls/tasks (`0/5`).

2. **All-Providers-Cooling Bounce Storm (`plugin/src/policy.ts:1251`, observed in `ytmusicapi` Calls `81–104`):**
   - While Section 3 (`PolicyEnforcer.decide`) checks `soonestCooldownUntil` when all keys cool simultaneously, `pickAlternateProviderSpec` (called by Section 2's retry handler) falls back to `pickAvailableSpecOrFallback(policy, preferredTier, isAvailable)` without `soonestCooldownUntil` or an abort threshold. In `ytmusicapi` Calls `81–104`, simultaneous cooldowns caused `24` consecutive retries onto dead `openrouter` (`60m` cooldown).

3. **`route_subtask` Does Not Share Parent `KeyHealthTracker` (`plugin/src/index.ts:765`):**
   - `runIsolatedSubtask` omitted `keyHealth`, so `copier` Call `52` (`search_summary`) selected already-cooled `openrouter` (`16,437 ms`, `in=0, out=0`).

4. **Pre-Call Token & Cost Estimator Under-Predicts by `31.2%` Aggregate (`$1.428` vs `$2.076`):**
   - `estimateConversationTokens` (`plugin/src/index.ts:67`) sums message text + `64` chars/msg, omitting system prompt + tool schema tokens (`~2K–3K` base), `toolCall` JSON argument payloads, variable outputs above `O = 500`, and server-side KV cache evictions (`ytmusicapi` Call `78`: `cr=0` on `100,777` tokens despite `1.4s` gap).

5. **Post-Veto Estimate Overwrite in Trace Log (`plugin/src/policy.ts:1060-1070`):**
   - When `veto_negative_payback` or `veto_switch_cooldown` fires and resets `targetSpec = currentSpec`, line 1061 recomputes `stayVsSwitchEstimate` against `currentSpec`, overwriting the rejected target model's pre-veto cold-switch estimate in `traces/*.jsonl`.

6. **Post-Clean Step-Down Sensitivity (`copier` Call `62`):**
   - `step_down.clean_tool_successes_required: 3` counts read-only exploration tools (`read`/`bash` inspect commands) toward clean streak, allowing `copier` Call `62` to step down from `gemini-4-hydrogen` to `gemini-3.1-flash-lite` right before emitting an incomplete final summary (`6/7` tests passed).

7. **Security & Path Coverage Limits:**
   - Sensitive-path globs (`payments/**`, `auth/**`, etc.) do not inspect AST/imports for non-standard security filenames, and quota failover (`policy.ts:815`) can drop below `strong` when all `strong` project keys hit `20 RPD` (`hermes-webui` Calls `32–34`).

8. **Features Verified Only in Unit / SDK Suites or Tuning Runs:**
   - Explicit `cache_write` (`1.25x` Anthropic-style surcharge) payback math is tested in [`tests/router.test.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/tests/router.test.ts); all live held-out endpoints billed `cache_write: 0`.
   - `llm-advisor` (`google/gemini-3-flash-preview` JSON classifier) passed live SDK tests in [`tests/pi-runtime.test.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/tests/pi-runtime.test.ts), while the `5`-task held-out sweep evaluated `heuristic`.
   - `session_compact` cache-reset + `reason: "direct"` `economy` routing passed unit tests (`tests/router.test.ts`), with `0` held-out runs hitting Pi's compaction threshold (`1.0M` context windows).
