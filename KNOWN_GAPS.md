# Known Gaps & Pre-Held-Out Observations

*Status as of 2026-12-11 (prior to `HELDOUT.md` release).*

1. **Awaiting `HELDOUT.md` Benchmark Evaluation (`RESULTS.md`, `FAILURES.md`, `CLAIMS.md`, `MEMO.md`):**
   - The shared held-out task list (`HELDOUT.md`) has not yet been released. Only one non-held-out Docker Harbor tuning smoke task (`swe-rebench/spulec__freezegun-582`) was run under `Best` (`copperline/auto`) to verify container integration cleanly (`Reward: 1.0`, `Exceptions: 0`, `24` calls across Nemotron, Gemini 3.5 Flash, and Gemini 4 Hydrogen). That tuning smoke task is excluded from held-out reporting.
   - [`PREDICTIONS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/PREDICTIONS.md) is committed in Git prior to running any held-out IDs.

2. **`standard` vs `strong` Reference Output Price Inversion (`routing-policy.yaml`):**
   - At published reference rates, `google/gemini-3.5-flash` (`standard`: `$1.50` in / `$9.00` out / `$0.15` cacheRead) costs more per output token and `2x` more per cached input token than `google/gemini-4-hydrogen` (`strong`: `$1.50` in / `$7.50` out / `$0.075` cacheRead), even though `gemini-3.5-flash` demonstrated higher HTTP `200` stability across keys during preflight checks.
   - As observed in `spulec__freezegun-582`, stepping `economy -> standard -> strong` incurred back-to-back `$1.50/1M` cold input writes (`$0.1760` total reference spend vs `$0.0972` `[ESTIMATE]` single-key pinned `A`). Once `A` vs `Best` held-out data arrives, we will check whether `step_up` or direct `economy -> strong` skips unnecessary `$1.50/M` intermediate cold writes.

3. **Google Free-Tier `5 RPM` Limit & Pi Non-Retryable Error Classification:**
   - Free-tier Gemini projects strictly enforce `5 RPM` per project key (`gemini-3.5-flash` maps to `gemini-3.6-flash` FreeTier quota). When call #6 hits `429`, Google's JSON body includes `"Quota exceeded ... check your plan and billing details"`, which Pi `1.8.0`'s `@earendil-works/pi-ai/dist/utils/retry.js` (`NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN`) refuses to retry.
   - Mitigated in two layers ([`KeyHealthTracker`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/policy.ts#L436) soft 4-RPM rotation + `agent_before_settle` recovery in [`index.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/index.ts#L397-L433)), though sustained bursts across all 3 Google keys within 60s can still hit multi-key cooldowns or fall back cross-provider.

4. **OpenRouter `:free` 50 RPD Limit & Cache Granularity (`4,384`-token blocks):**
   - Live testing on `spulec__freezegun-582` proved `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` *does* return genuine `cacheRead` hits once prefixes accumulate across multi-turn sessions (`13,152 -> 17,536 -> 21,920 -> 26,304`, scaling in `4,384`-token blocks), whereas shorter single-turn probes reported `cached_tokens: 0`.
   - OpenRouter's `50` free requests/day account cap remains active, covered by automatic `requesty/nvidia/nemotron-3-ultra-550b-a55b` overflow when `REQUESTY_API_KEY` is configured.

5. **Cross-Model `thought_signature` Sentinel Trade-off:**
   - Switching from `nemotron` or `gemini-3.5-flash` to `gemini-4-hydrogen` with prior tool calls fails with `HTTP 400 INVALID_ARGUMENT` because `pi-ai` strips `thoughtSignature` across different models (`google-shared.js:232`). Injecting `"skip_thought_signature_validator"` on unsigned historical `functionCall` turns via `before_provider_request` resolves the 400 crash, with Google's documented caveat that prior model reasoning signatures are bypassed rather than cryptographically verified across models.

6. **Unexercised Paths in Live Docker:**
   - `route_subtask` (Level-2 isolated worker) and `llm-advisor` live classification are verified cleanly in local automated tests (`tests/router.test.ts`, `tests/pi-runtime.test.ts`), not yet triggered inside a full Harbor SWE-rebench task (`spulec__freezegun-582` ran `heuristic` without spawning a sub-task).

7. **Sensitive Path Glob Coverage:**
   - Heuristic & policy globs protect `payments/**`, `auth/**`, `ledger/**`, `settlement/**`, `crypto/**`, `security/**`, `.env*`, and `migrations/**`, but cannot guarantee catching arbitrarily named security-sensitive modules (tracked at `0.08` probability in [`PREDICTIONS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/PREDICTIONS.md)).
