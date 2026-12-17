import { spawn } from "node:child_process";
import { join } from "node:path";

/** Run vitest on one file in the worktree (typecheck stays on, as in the target's own config). */
export function runVitest(cwd, file, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [join(cwd, "node_modules", "vitest", "vitest.mjs"), "run", file, "--reporter=json"], {
      cwd,
      env: { ...process.env, CI: "1", FORCE_COLOR: "0" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => {
      stderr += c;
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      let report = null;
      try {
        report = JSON.parse(stdout.slice(stdout.indexOf("{")));
      } catch {
        /* non-JSON output: treated as a failure below */
      }
      resolve({
        file,
        code,
        signal,
        passed: code === 0 && report?.success === true,
        tests: report?.numTotalTests ?? 0,
        pass: report?.numPassedTests ?? 0,
        fail: report?.numFailedTests ?? 0,
        durationMs: Date.now() - started,
        failures: (report?.testResults ?? [])
          .flatMap((r) => r.assertionResults ?? [])
          .filter((a) => a.status === "failed")
          .slice(0, 5)
          .map((a) => `${a.fullName}: ${(a.failureMessages ?? []).join(" ").slice(0, 400)}`),
        tail: report ? "" : `${stdout.slice(-1000)}\n${stderr.slice(-1500)}`
      });
    });
  });
}

/** Verifier: a file must pass three runs in a row (flaky pins are useless pins). */
export async function runThrice(cwd, file) {
  const runs = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await runVitest(cwd, file);
    runs.push(result);
    if (!result.passed) break;
  }
  const passed = runs.length === 3 && runs.every((r) => r.passed && r.tests > 0);
  const last = runs.at(-1);
  return {
    passed,
    runs: runs.map(({ tail, failures, ...rest }) => rest),
    feedback: passed ? null : [...last.failures, last.tail].filter(Boolean).join("\n").slice(0, 3000)
  };
}
