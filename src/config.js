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
    /** Wall-clock limit for one Tirion run (live mode). */
    tirionTimeoutSeconds: int("NIT_TIRION_TIMEOUT_S", 900),
    /** Simulated duration of each stubbed step, so a stub run can be killed mid-step. */
    stubStepMs: int("NIT_STUB_STEP_MS", 1500),
    ...overrides
  });
}
