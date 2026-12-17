import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * Run vitest in a checkout: one file, or the whole suite when `file` is null. Typecheck stays on,
 * as in the target's own config. With `coverageDir`, also writes lcov for SonarQube.
 */
export function runVitest(cwd, file, { timeoutMs = 300_000, coverageDir } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const reportDir = mkdtempSync(join(tmpdir(), "nit-vitest-"));
    const reportFile = join(reportDir, "report.json");
    const args = [join(cwd, "node_modules", "vitest", "vitest.mjs"), "run", "--reporter=json", `--outputFile=${reportFile}`];
    if (coverageDir) {
      rmSync(coverageDir, { recursive: true, force: true });
      args.push("--coverage.enabled", "--coverage.provider=v8", "--coverage.reporter=lcovonly", `--coverage.reportsDirectory=${coverageDir}`, "--coverage.include=lib/**", "--coverage.include=plugins/**");
    }
    if (file) args.push(file);
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, CI: "1", FORCE_COLOR: "0" }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (c) => {
      output += c;
      if (output.length > 20_000) output = output.slice(-20_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      let report = null;
      try {
        report = JSON.parse(readFileSync(reportFile, "utf8"));
      } catch {
        /* no report: treated as a failure below */
      }
      rmSync(reportDir, { recursive: true, force: true });
      const assertions = (report?.testResults ?? []).flatMap((r) => (r.assertionResults ?? []).map((a) => ({ ...a, file: r.name })));
      const failed = assertions.filter((a) => a.status === "failed");
      resolve({
        file: file ?? "(full suite)",
        code,
        signal,
        passed: code === 0 && report?.success === true,
        tests: report?.numTotalTests ?? 0,
        pass: report?.numPassedTests ?? 0,
        fail: report?.numFailedTests ?? 0,
        failing: failed.map((a) => a.fullName),
        durationMs: Date.now() - started,
        failures: failed.slice(0, 5).map((a) => `${a.fullName}: ${(a.failureMessages ?? []).join(" ").slice(0, 400)}`),
        tail: report ? "" : output.slice(-2500),
        countIn: (pattern) => assertions.filter((a) => a.file.includes(pattern)).length
      });
    });
  });
}

/** Run something N times in a row; stop at the first failure. */
async function thrice(run) {
  const runs = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await run(i);
    runs.push(result);
    if (!result.passed) break;
  }
  const passed = runs.length === 3 && runs.every((r) => r.passed && r.tests > 0);
  const last = runs.at(-1);
  return {
    passed,
    runs: runs.map(({ tail, failures, countIn, ...rest }) => rest),
    last,
    feedback: passed ? null : [...last.failures, last.tail].filter(Boolean).join("\n").slice(0, 3000)
  };
}

/** Pins: a file must pass three runs in a row (flaky pins are useless pins). */
export async function runThrice(cwd, file) {
  const { last, ...result } = await thrice(() => runVitest(cwd, file));
  return result;
}

/**
 * After a refactor: the whole suite (pins included) three times, the first with coverage. A failure
 * that also happens on the untouched base is reported as pre-existing, not blamed on the refactor.
 */
export async function runSuiteThrice(cwd, { coverageDir, baselineDir, pinFile }) {
  const result = await thrice((i) => runVitest(cwd, null, { coverageDir: i === 0 ? coverageDir : undefined }));
  const pinCases = result.last.countIn(pinFile);
  if (result.passed || !baselineDir) return { ...strip(result), pinCases };
  const base = await runVitest(baselineDir, null);
  const newFailures = result.last.failing.filter((name) => !base.failing.includes(name));
  const ok = newFailures.length === 0 && result.last.failing.length > 0;
  return { ...strip(result), passed: ok, preExisting: result.last.failing.filter((n) => base.failing.includes(n)), newFailures, pinCases };
}

const strip = ({ last, ...rest }) => rest;

/** eslint + prettier on the changed file, and the project's typecheck (tsc). */
export async function staticChecks(cwd, file) {
  const results = [];
  for (const [name, bin, args] of [
    ["eslint", "eslint", [file]],
    ["prettier", "prettier", ["--check", file]],
    ["tsc", "tsc", ["--noEmit", "-p", "tsconfig.json"]]
  ]) {
    try {
      await exec(join(cwd, "node_modules", ".bin", bin), args, { cwd, maxBuffer: 8 * 1024 * 1024, timeout: 180_000 });
      results.push({ name, passed: true });
    } catch (error) {
      results.push({ name, passed: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}`.slice(-1500) });
    }
  }
  return { passed: results.every((r) => r.passed), results };
}
