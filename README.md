# Copperline Model-Routing Pi Plugin (`copperline-router`)

A policy-governed, cache-aware model routing extension for [Pi](https://github.com/mariozechner/pi-coding-agent) (`@earendil-works/pi-coding-agent@1.8.0`) evaluated on SWE-rebench through [Harbor](https://github.com/laude-institute/harbor) (`0.28.0`, built-in `pi` adapter).

* Built for Copperline's fictional B2B payments platform under [`BRIEF.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/BRIEF.md).
* Pre-run incident failure predictions are committed in [`PREDICTIONS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/PREDICTIONS.md) **prior** to running any held-out evaluation tasks.

---

## Pinned Platform & Models

* **Harbor:** `0.28.0` (`-a pi --ak version=1.8.0`)
* **Pi coding agent:** `@earendil-works/pi-coding-agent@1.8.0`
* **Node.js:** `v24.15.0` (native TypeScript execution — zero build step required)
* **Strong tier (`A`):** `google/gemini-4-hydrogen` (`$1.50` / `$7.50` / `$0.075` cacheRead per 1M ref; `$0.00` actual free tier)
* **Standard tier (Mid / Strong fallback):** `google/gemini-3-flash-preview` (`$0.50` / `$3.00` / `$0.05` cacheRead per 1M ref, fallback `google/gemini-3.5-flash-lite`; `$0.00` actual)
* **Economy tier (`B`):** `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` with `requesty/nvidia/nemotron-3-ultra-550b-a55b` (`$0.30` / `$1.20` / `$0.06`) and Google fallback `google/gemini-3.1-flash-lite` (`$0.25` / `$1.50` / `$0.025`, `6.00x` input / `5.00x` output gap vs `A`) / `google/gemini-3.5-flash-lite` (`$0.30` / `$2.50` / `$0.03`)

---

## Setup & Installation

1. **Configure free-tier API keys:**
   Copy [`.env.example`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/.env.example) to `.env` (gitignored) and populate keys from separate Google Cloud projects (`GEMINI_API_KEY_1..3`), `OPENROUTER_API_KEY`, and optional `REQUESTY_API_KEY`.

2. **Install the Pi plugin (one command):**
   ```bash
   pi install ./plugin
   ```
   Verify auto-discovery:
   ```bash
   pi --list-models copperline
   ```

---

## Running Harbor Evaluations

Use [run-harbor.ps1](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.ps1) (Windows PowerShell) or [run-harbor.mjs](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.mjs) (cross-platform) to run any benchmark configuration (`A`, `B`, or `Best`):

```powershell
# Run Copperline Best (copperline/auto) inside Docker via Harbor `-a pi`
.\scripts\run-harbor.ps1 -Config Best -TaskNames <task-id>

# Or cross-platform via Node:
node scripts/run-harbor.mjs --config Best --task <task-id>
```

Switch baseline configurations or routing engines (`heuristic` | `llm-advisor`) without editing policy:
- **Config A (pinned Strong):** `.\scripts\run-harbor.ps1 -Config A -TaskNames <task-id>`
- **Config B (pinned Economy):** `.\scripts\run-harbor.ps1 -Config B -TaskNames <task-id>`
- **Config Best + Hosted Classifier Engine:** `.\scripts\run-harbor.ps1 -Config Best -Engine llm-advisor -TaskNames <task-id>`

Inside Docker, [run-harbor.mjs](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.mjs) mounts [`plugin/`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin) + [`routing-policy.yaml`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/routing-policy.yaml) read-only into `/root/.pi/agent/extensions/copperline-router` and writes JSONL decision traces to `/logs/agent/traces/` (automatically collected by Harbor into `jobs/.../agent/traces/`).

---

## Tests

```bash
# Unit suite: YAML loader, fail-closed policy, floors, anti-injection, step-up/down,
# stay-vs-switch payback & compaction resets, 413/429/503 failover, key RPM rollover, subtasks
node --test tests/router.test.ts

# Real Pi 1.8.0 SDK runtime suite: virtual model switching, /route kill switch & engine swap,
# before_provider_request signature migration, agent_before_settle 429 recovery, JSONL + receipt
node --test tests/pi-runtime.test.ts
```

---

## Commands Inside Pi (`/route` & `route_subtask`)

* `/route` or `/route status`: Show current routed model, active engine, policy floor, last rule, cache warmth, stay-vs-switch estimate, and cumulative spend.
* `/route off [provider/model]`: Disable routing and pin the session directly to a physical model (default `google/gemini-4-hydrogen`).
* `/route on`: Re-enable `copperline/auto`.
* `/route engine <heuristic|llm-advisor>`: Swap the active decision engine live without modifying [`routing-policy.yaml`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/routing-policy.yaml).
* `/route receipt`: Print cumulative actual spend (`$0.00`), published reference spend breakdown, cache hit rate, median latency, and `[ESTIMATE]` comparison vs pinned `Strong`.
* `route_subtask(goal, kind, relevantFiles?, constraints?, expectedOutput)`: Tool enabling fresh-context (`1K–3K` token) delegation using non-bypassable role & file floors.

---

## Repository Contents & Provenance

| Path | Ownership & Attribution |
|---|---|
| [`routing-policy.yaml`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/routing-policy.yaml), [`POLICY.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/POLICY.md) | **Authored here.** Machine-readable policy + plain-English specification (pricing verified Dec 11, 2026). |
| [`DESIGN.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/DESIGN.md), [`PREDICTIONS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/PREDICTIONS.md), [`KNOWN_GAPS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/KNOWN_GAPS.md) | **Authored here.** Architecture, switch economics, pre-run calibrated failure predictions (`73f17c9`), and post-run known gaps. |
| [`HELDOUT.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/HELDOUT.md), [`RESULTS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/RESULTS.md), [`FAILURES.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/FAILURES.md), [`CLAIMS.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/CLAIMS.md), [`MEMO.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/MEMO.md) | **Authored here.** Held-out IDs (`4c24b1b`), `A`/`B`/`Best` results table, Brier-scored failures, calibrated claims, and 1-page VP memo. |
| [`runs/`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/runs/summary.json), [`traces/`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/traces/) | **Generated from Harbor runs.** Verbatim Harbor outputs (`A`/`B`/`Best`) + receipts + JSONL decision traces for `Best`. |
| [`plugin/src/index.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/index.ts), [`policy.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/policy.ts), [`estimator.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/estimator.ts), [`signals.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/signals.ts), [`trace.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/trace.ts), [`receipt.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/receipt.ts), [`providers.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/providers.ts), [`subtask.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/subtask.ts), [`yaml.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/yaml.ts), [`types.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/types.ts) | **Authored here.** Follows documented Pi `1.8.0` Extension API patterns (`examples/extensions/jev-router.ts` for virtual-model routing skeleton, `examples/extensions/subagent` for fresh-context worker invocation, and `docs/custom-provider.md` for `requesty` provider registration). |
| [`plugin/src/engines/heuristic.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/engines/heuristic.ts), [`llm-advisor.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/plugin/src/engines/llm-advisor.ts) | **Authored here.** `heuristic` replaces external classifiers with 0-LLM runtime/structural scoring; `llm-advisor` replaces `TYPESAFE_API_KEY` (Jev) using Gemini `gemini-3-flash-preview` / Requesty JSON classification as permitted by [`BRIEF.md`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/BRIEF.md). |
| [`scripts/run-harbor.mjs`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.mjs), [`scripts/run-harbor.ps1`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/run-harbor.ps1), [`scripts/export-heldout-results.mjs`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/scripts/export-heldout-results.mjs) | **Authored here.** Invokes upstream Harbor `0.28.0` `pi` agent adapter and deterministically exports `runs/` and `traces/`. |
| [`tests/router.test.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/tests/router.test.ts), [`tests/pi-runtime.test.ts`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/tests/pi-runtime.test.ts) | **Authored here.** Offline mocked unit & Pi SDK tests. |
| [`interim/world/`](file:///c:/Users/robel/Visual%20Studio%20Code/sim-hours-week1/interim/world/world.yaml) | Interim Sim Hours Copperline world & scenarios from Week 1 milestone. |
| `@earendil-works/pi-coding-agent@1.8.0`, `harbor@0.28.0` | **Upstream tooling (not authored here).** Provides base agent loop, `ModelRuntime`, `pi` Harbor agent adapter, and Docker environment orchestration. |
