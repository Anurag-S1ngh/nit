import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readToken() {
  if (process.env.SONAR_TOKEN) return process.env.SONAR_TOKEN.trim();
  const file = join(homedir(), ".sonar-token");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

function int(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return value;
}

function num(name, fallback) {
  const raw = process.env[name];
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a non-negative number, got "${raw}"`);
  return value;
}

/** Everything a shift needs, resolved once from the environment. */
export function loadConfig(overrides = {}) {
  const stateDir = resolve(ROOT, process.env.NIT_STATE_DIR ?? ".state");
  return Object.freeze({
    root: ROOT,
    /** "stub" fakes every side effect (Phase 1); "live" uses Tirion, the test runner, SonarQube and GitHub. */
    mode: process.env.NIT_MODE ?? "stub",
    targetDir: resolve(ROOT, process.env.NIT_TARGET_DIR ?? "../targets/svgo"),
    stateDir,
    // Per-shift: runShift points these at .state/shifts/<shiftId>/.
    checkpointDir: join(stateDir, "checkpoints"),
    journalDir: join(stateDir, "journal"),
    ledgerFile: join(stateDir, "ledger.json"),
    effectsFile: join(stateDir, "effects.jsonl"),
    runsDir: resolve(ROOT, process.env.NIT_RUNS_DIR ?? "runs"),
    sonar: Object.freeze({
      url: process.env.SONAR_URL ?? "https://sonarcloud.io",
      organization: process.env.SONAR_ORGANIZATION ?? "anurag-s1ngh",
      project: process.env.SONAR_PROJECT ?? "Anurag-S1ngh_svgo",
      token: readToken(),
      rules: (process.env.NIT_RULES ?? "javascript:S3776,typescript:S3776")
        .split(",")
        .map((r) => r.trim())
        .filter(Boolean)
    }),
    /** Optional JSON file of already-ranked findings, used instead of asking SonarQube (tests, demos). */
    findingsFile: process.env.NIT_FINDINGS_FILE ? resolve(process.env.NIT_FINDINGS_FILE) : null,
    /** Cap on findings per shift; 0 means no cap. */
    maxFindings: int("NIT_MAX_FINDINGS", 0),
    /** How a refactor is analysed: sources/tests as SonarQube sees them, and the branch name prefix. */
    scan: Object.freeze({
      sources: process.env.NIT_SCAN_SOURCES ?? "lib,plugins",
      tests: process.env.NIT_SCAN_TESTS ?? "test",
      branchPrefix: "nit"
    }),
    /** Where draft PRs go. Always the fork, never upstream. */
    github: Object.freeze({
      repo: process.env.NIT_GITHUB_REPO ?? "Anurag-S1ngh/svgo",
      remote: process.env.NIT_GIT_REMOTE ?? "origin"
    }),
    /** Attempts per target (pinning and refactoring share them): the first try plus Verifier-driven retries. */
    maxAttempts: int("NIT_MAX_ATTEMPTS", 3),
    /** Budgets (estimated model spend in USD, wall time in hours). Hitting one stops new work. */
    maxUsdPerFinding: num("NIT_MAX_USD_PER_TARGET", 3),
    maxUsdPerShift: num("NIT_MAX_USD_PER_SHIFT", 60),
    maxHours: num("NIT_MAX_HOURS", 10),
    /** Stay on duty this long: after the queue is done, patrol SonarQube for new targets. */
    dutyHours: num("NIT_DUTY_HOURS", 0),
    patrolMinutes: num("NIT_PATROL_MINUTES", 30),
    /** Circuit breaker: auto-pause after this many consecutive failed/reverted items (0 disables). */
    maxConsecutiveFailures: int("NIT_MAX_CONSECUTIVE_FAILURES", 3),
    /** Auto-pause once spend reaches this percentage of the shift cap (0 disables). */
    budgetAlertPercent: num("NIT_BUDGET_ALERT_PERCENT", 80),
    /** Watchdog: flag a stall when no (non-watchdog) log event appears for this many minutes. */
    watchdogStallMinutes: num("NIT_WATCHDOG_STALL_MIN", 45),
    watchdogIntervalSeconds: num("NIT_WATCHDOG_INTERVAL_S", 30),
    /** Diff guard: cap on changed source lines per refactor. */
    maxSourceDiffLines: int("NIT_MAX_SOURCE_LINES", 500),
    /** Optional Discord/Slack-compatible webhook for the morning report. */
    webhookUrl: process.env.NIT_WEBHOOK_URL || null,
    /** Stub mode only: "<key>:<n>,…" makes the Verifier reject the first n refactor attempts of a target. */
    stubReject: Object.fromEntries(
      (process.env.NIT_STUB_REJECT ?? "")
        .split(",")
        .filter(Boolean)
        .map((pair) => {
          const [key, n] = pair.split(":");
          return [key, Number(n ?? 1)];
        })
    ),
    /** Wall-clock limit for one Tirion run (live mode). */
    tirionTimeoutSeconds: int("NIT_TIRION_TIMEOUT_S", 1200),
    /** Simulated duration of each stubbed step, so a stub run can be killed mid-step. */
    stubStepMs: int("NIT_STUB_STEP_MS", 1500),
    ...overrides
  });
}
