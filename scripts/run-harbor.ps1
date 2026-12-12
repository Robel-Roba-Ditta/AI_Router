param(
  [ValidateSet("A", "B", "Best")]
  [string]$Config = "Best",

  [string]$Dataset = "swe-rebench/swe-rebench-leaderboard",

  [string[]]$TaskNames = @(),

  [int]$Limit = 0,

  [int]$Concurrent = 1,

  [ValidateSet("heuristic", "llm-advisor")]
  [string]$Engine = "heuristic",

  [string]$PolicyPath = "",

  [string]$JobsDir = "jobs",

  [string]$JobName = "",

  [string]$GeminiKeyEnv = "GEMINI_API_KEY",

  [double]$TimeoutMultiplier = 1.0,

  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

$nodeArgs = @(
  (Join-Path $PSScriptRoot "run-harbor.mjs"),
  "--config", $Config,
  "--dataset", $Dataset,
  "--concurrent", "$Concurrent",
  "--engine", $Engine,
  "--jobs-dir", $JobsDir,
  "--timeout-multiplier", "$TimeoutMultiplier"
)

if ($PolicyPath) { $nodeArgs += @("--policy", $PolicyPath) }
if ($Limit -gt 0) { $nodeArgs += @("--limit", "$Limit") }
if ($JobName) { $nodeArgs += @("--job-name", $JobName) }
if ($GeminiKeyEnv -and $GeminiKeyEnv -ne "GEMINI_API_KEY") { $nodeArgs += @("--gemini-key-env", $GeminiKeyEnv) }
foreach ($t in $TaskNames) {
  if ($t.Trim()) { $nodeArgs += @("--task", $t.Trim()) }
}
if ($DryRun) { $nodeArgs += "--dry-run" }

& node @nodeArgs
exit $LASTEXITCODE
