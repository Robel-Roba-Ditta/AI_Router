import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");

function parseArgs(argv) {
  const opts = {
    config: "Best",
    dataset: "swe-rebench/swe-rebench-leaderboard",
    taskNames: [],
    limit: 0,
    concurrent: 1,
    engine: "heuristic",
    policyPath: "",
    jobsDir: "jobs",
    jobName: "",
    geminiKeyEnv: "GEMINI_API_KEY",
    timeoutMultiplier: "1.0",
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      i += 1;
      return argv[i];
    };
    if (a === "--config" || a === "-c") opts.config = next();
    else if (a === "--dataset" || a === "-d") opts.dataset = next();
    else if (a === "--task" || a === "-t") opts.taskNames.push(next());
    else if (a === "--limit" || a === "-l") opts.limit = Number(next());
    else if (a === "--concurrent" || a === "-n") opts.concurrent = Number(next());
    else if (a === "--engine") opts.engine = next();
    else if (a === "--policy") opts.policyPath = next();
    else if (a === "--jobs-dir" || a === "-o") opts.jobsDir = next();
    else if (a === "--job-name") opts.jobName = next();
    else if (a === "--gemini-key-env") opts.geminiKeyEnv = next();
    else if (a === "--timeout-multiplier") opts.timeoutMultiplier = next();
    else if (a === "--dry-run") opts.dryRun = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function loadDotEnv(envFile) {
  const env = { ...process.env };
  if (!existsSync(envFile)) return env;
  const raw = readFileSync(envFile, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key && val && !env[key]) {
      env[key] = val;
    }
  }
  if (!env.GEMINI_API_KEY) {
    env.GEMINI_API_KEY = env.GEMINI_API_KEY_2 || env.GEMINI_API_KEY_1 || env.GEMINI_API_KEY_3;
  }
  return env;
}

const opts = parseArgs(process.argv.slice(2));
const envFile = join(REPO_ROOT, ".env");
const env = loadDotEnv(envFile);
const effectivePolicy = opts.policyPath ? resolve(opts.policyPath) : join(REPO_ROOT, "routing-policy.yaml");

if (!existsSync(effectivePolicy)) {
  throw new Error(`Routing policy file not found: ${effectivePolicy}`);
}

const modelMap = {
  A: "google/gemini-4-hydrogen",
  B: "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
  Best: "copperline/auto",
};
const modelArg = modelMap[opts.config];
if (!modelArg) {
  throw new Error(`Invalid --config "${opts.config}". Expected A, B, or Best.`);
}

const harborArgs = [
  "run",
  "-d",
  opts.dataset,
  "-a",
  "pi",
  "--ak",
  "version=1.8.0",
  "-m",
  modelArg,
  "--skip-credential-checks",
  "-n",
  String(opts.concurrent),
  "--timeout-multiplier",
  String(opts.timeoutMultiplier),
  "-o",
  opts.jobsDir,
];

if (existsSync(envFile)) {
  harborArgs.push("--env-file", envFile);
}
if (opts.jobName) {
  harborArgs.push("--job-name", opts.jobName);
}
if (opts.limit > 0) {
  harborArgs.push("-l", String(opts.limit));
}
for (const task of opts.taskNames) {
  const clean = task.trim();
  if (!clean) continue;
  const pattern = clean.includes("/") || clean.includes("*") ? clean : `*/${clean}`;
  harborArgs.push("-i", pattern);
}

// Forward API keys via ${VAR} templates so Harbor never stores raw keys in config.json.
for (const keyName of [
  "GEMINI_API_KEY",
  "GEMINI_API_KEY_1",
  "GEMINI_API_KEY_2",
  "GEMINI_API_KEY_3",
  "OPENROUTER_API_KEY",
  "REQUESTY_API_KEY",
]) {
  const sourceEnv = keyName === "GEMINI_API_KEY" ? opts.geminiKeyEnv : keyName;
  if (env[sourceEnv]) {
    harborArgs.push("--ae", `${keyName}=\${${sourceEnv}}`);
  }
}

if (opts.config === "Best") {
  const stagePluginDir = join(REPO_ROOT, ".harbor", "copperline-router");
  rmSync(stagePluginDir, { recursive: true, force: true });
  mkdirSync(stagePluginDir, { recursive: true });
  cpSync(join(REPO_ROOT, "plugin", "package.json"), join(stagePluginDir, "package.json"));
  cpSync(join(REPO_ROOT, "plugin", "src"), join(stagePluginDir, "src"), { recursive: true });
  cpSync(effectivePolicy, join(stagePluginDir, "routing-policy.yaml"));

  // Mount only the extension package read-only under /root/.pi/agent/extensions/copperline-router
  // so Pi's default ~/.pi/agent stays writable for trust.json.lock and session metadata.
  const mountsJson = JSON.stringify([
    {
      type: "bind",
      source: stagePluginDir.replaceAll("\\", "/"),
      target: "/root/.pi/agent/extensions/copperline-router",
      read_only: true,
    },
  ]);

  harborArgs.push(
    "--mounts",
    mountsJson,
    "--ae",
    "PI_OFFLINE=1",
    "--ae",
    "PI_SKIP_VERSION_CHECK=1",
    "--ae",
    "COPPERLINE_POLICY_PATH=/root/.pi/agent/extensions/copperline-router/routing-policy.yaml",
    "--ae",
    "COPPERLINE_TRACE_DIR=/logs/agent/traces",
    "--ae",
    `COPPERLINE_ROUTER_ENGINE=${opts.engine}`,
    "--ae",
    "COPPERLINE_RUN_CONFIG=Best",
  );
} else if (opts.config === "A") {
  harborArgs.push("--ak", "reasoning_effort=high");
}

if (opts.dryRun) {
  harborArgs.push("--print-config");
}

console.log(`[run-harbor] Config=${opts.config} Model=${modelArg} Engine=${opts.engine} JobsDir=${opts.jobsDir}`);
const res = spawnSync("harbor", harborArgs, {
  cwd: REPO_ROOT,
  env,
  stdio: "inherit",
  shell: false,
});

if (res.error) {
  console.error(res.error);
  process.exit(1);
}
process.exit(res.status ?? 1);
