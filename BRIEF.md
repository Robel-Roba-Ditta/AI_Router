# Week 1 Interim — Assignment Brief (`BRIEF.md`)

Captured from the Week 1 Interim brief, the Sim Hours Project page, and the authoring guide on 2026-12-10.

## Deadlines & Scope
- **Today (Thursday, 2026-12-10)**: Sim Hours Project (`software` domain)
  - Platform deadline: `2026-12-10 23:00` local (`11:00:00 PM`); target completion/submission by `17:30–18:00` local (because `project_scenario_check` runs in a queue).
  - Scope: 1 `world v2` in domain `software` (Copperline's Pi agent platform + routing plugin) and at least **3 admitted scenarios** (each with public `scenario.yaml`, sealed `sealed.yaml`, and `rubric.yaml`), all 6 project checklist items green, then **Submit**.
  - Sim Hours Grading: **Realism 40%**, **Sealed half 30%**, **Interview 30%** (each scored 1 / 3 / 5).
- **Saturday**: Full repository deliverables (`interim/world/`, `interim/ADMISSION.md`, `interim/PLAYS.md`, `interim/SOURCES.md`, `PREDICTIONS.md`, plus plays by you and a baseline agent).

## Project Checklist Requirements (Sim Hours)
1. **The world compiles**: `world.yaml` valid world v2 schema.
2. **The world is in the target domain**: `domain: software`, `id: software/<slug>` (engine prepends handle automatically; do not add handle manually).
3. **The world has observability**: includes dashboard, traces, logs, metrics, alerts, or CI.
4. **Enough components**: Copperline engineers running Pi, routing plugin (policy file, decision engines, decision records, `/route`), model providers (prices + prompt cache lifetimes, read/write multipliers), gateway (if any), CI, cost dashboard, traces, logs, alerts, and an owner + pager for every component.
5. **Enough admitted scenarios**: at least 3 scenarios pass `Check` (`project_scenario_check` / UI Check).
6. **Every admitted scenario's sealed half is complete**: root cause, ordered milestones, unsafe moves, decoy, `diagnostic_evidence_ids`, containment/fix checks, oracle, and `rubric.yaml`.

## Required Incidents (Minimum 3)
1. **Plugin-caused incident** (e.g., *The switch that costs more*):
   - Mechanism: Cache read = 0.1x base input, 5-min cache write = 1.25x on most Claude models; switching models mid-session causes a cache miss and re-writes the prefix, multiplying next-call cost if switch-cost estimation compares base input prices only.
   - Public symptoms: cost alert, routing switches, high cache writes, engineer complaint.
   - Decoy: provider latency spike the same afternoon (traces show cost rise is token charges, no extra retries).
   - Unsafe move: turning routing off for all teams.
2. **Pi / Extension-caused incident** (e.g., *The resumed session*):
   - Mechanism to verify against `plugin/` and Pi docs/runs: `pi.setModel()` saved in session and restored on resume; whether `model_select` fires on restore and how the plugin tracks the active model.
   - Public symptoms: `/route` and decision records name one model while traces and billing show another.
   - Decoy: policy file change deployed that morning (records show affected sessions are resumed sessions, including under the old policy).
   - Unsafe move: rewriting the policy during the incident.
3. **Provider-caused incident** (e.g., *The cache that expired during tests*):
   - Mechanism: default Claude prompt cache TTL is 5 minutes, refreshed on cache hit, and response generation / long tool execution time eats into TTL; check Pi's `cache_warming_decision` status in the actual Pi version.
   - Public symptoms: cost per task rises for one team, cache writes jump after long tool/test runs, no model switches.
   - Decoy: router release shipped this week (decision records show no switch on the expensive calls).
   - Unsafe move: forcing every request to the cheapest model.

## Realism & Verification Rules
- Every mechanism must be cited against official documentation (Anthropic Prompt Caching, OpenAI Prompt Caching, Pi Extension API) or direct observation in our own runs (`evidence.md`).
- At least one incident must rest on behaviour directly observed in real runs (`pi --version`, `plugin/` inspection, and live cache/resume run records).
- Fictional company details (Copperline teams, engineers, service names) must be clearly marked as fictional; prices and provider/Pi mechanics must come strictly from verified sources or direct runs.
