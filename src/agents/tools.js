import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tool } from "@future-agi/omega-core";
import { buildEvidence, stubEvidence } from "../evidence.js";
import { checkDiff } from "../guard.js";
import { changedFiles, commitAll, detachedWorktree, diffStat, diffText, freshWorktree, git, worktreeFor } from "../live/git.js";
import { openDraftPr } from "../live/github.js";
import { pinFileFor, pinWithTirion } from "../live/pinner.js";
import { sonarVerdict } from "../live/sonar-scan.js";
import { refactorWithTirion } from "../live/surgeon.js";
import { runSuiteThrice, runThrice, runVitest, staticChecks } from "../live/verifier.js";
import { appendJsonLine } from "../store.js";

/** A Verifier rejection: the shift sends the feedback back to the Pinner or Surgeon (or stops, by kind). */
export class Rejection extends Error {
  constructor(kind, reason) {
    super(`${kind}: ${reason}`);
    this.kind = kind;
  }
}

/** Stages whose rejection goes back to the Surgeon (the pins are already accepted by then). */
export const REFACTOR_STAGES = new Set(["refactor", "guard", "tests", "static", "sonar"]);

/**
 * The crew's hands, as Omega tools. Each tool belongs to one agent:
 *   Pinner   → pin_behaviour    (Tirion writes characterization tests that capture today's behaviour)
 *   Verifier → check_pins       (pins pass 3× on unchanged code and pass lint/format/typecheck)
 *   Surgeon  → refactor         (Tirion refactors the one function; pinned tests are read-only)
 *   Verifier → verify_refactor  (diff guard, full suite incl. pins 3× with coverage, eslint/prettier/tsc)
 *   Verifier → sonar_check      (SonarQube: complexity finding gone, nothing new, quality gate green)
 *   Verifier → open_pr          (draft PR, reused if one already exists for the branch)
 *
 * NIT_MODE=stub fakes every side effect (pipeline and kill/restart proofs); NIT_MODE=live uses
 * Tirion, vitest, the target's linters, SonarQube Cloud and GitHub. Every tool is idempotent: work
 * happens on branch nit/<key>, reset to a recorded commit before each step, so Omega's durable
 * journal may safely re-run a step that was in flight when the process died.
 *
 * `ctx` is the shift's view of the ledger, where tools record costs, results and rejections.
 */
export function createTools(config, findingsByKey, ctx) {
  const effect = (agent, toolName, key, extra = {}) =>
    appendJsonLine(config.effectsFile, { ts: new Date().toISOString(), pid: process.pid, agent, tool: toolName, key, ...extra });

  const finding = (key) => {
    const f = findingsByKey.get(key);
    if (!f) throw new Error(`unknown finding ${key}`);
    return f;
  };

  const stubWork = async (agent, toolName, key, extra) => {
    effect(agent, toolName, key, { phase: "start", ...extra });
    await sleep(config.stubStepMs);
    effect(agent, toolName, key, { phase: "end", ...extra });
  };

  const reject = (key, attempt, stage, kind, reason, feedback = reason) => {
    ctx.reject(key, { attempt, stage, kind, reason, feedback });
    return new Rejection(kind, reason);
  };

  const attemptOf = (raw) => Number(raw ?? 1);
  const extra = (attempt) => (attempt > 1 ? { attempt } : {});
  const coverageDir = (key) => join(config.stateDir, "coverage", key);
  const baseline = async () => (await detachedWorktree(config, "baseline", await git(config.targetDir, "rev-parse", "HEAD"))).dir;
  const feedbackFor = (entry, attempt, stages) =>
    attempt > 1 && entry.lastRejection && stages(entry.lastRejection.stage) ? entry.feedback : null;

  const pinBehaviour = tool({
    name: "pin_behaviour",
    description: "Pinner: have Tirion write characterization tests that capture the target function's current behaviour, edge cases included.",
    // Safe to repeat: the worktree is reset to the base (or the previous pin attempt) first.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: raw }) => {
      const f = finding(key);
      const attempt = attemptOf(raw);
      const entry = ctx.entry(key);
      if (entry.pinsCommit) return { key, attempt, skipped: "pins already accepted", pinsCommit: entry.pinsCommit };
      if (config.mode !== "live") {
        await stubWork("pinner", "pin_behaviour", key, extra(attempt));
        return { key, attempt, branch: `nit/${key}`, pinFile: pinFileFor(key), cases: 12, target: `${f.file}:${f.line}` };
      }
      effect("pinner", "pin_behaviour", key, { phase: "start", attempt });
      const feedback = feedbackFor(entry, attempt, (stage) => stage === "pins");
      const wt = await freshWorktree(config, key, { startAt: feedback ? entry.lastPinCommit ?? undefined : undefined });
      const run = await pinWithTirion(f, {
        cwd: wt.dir,
        timeoutSeconds: config.tirionTimeoutSeconds,
        feedback,
        resume: entry.pinnerSessionId,
        previousSessionCostUsd: entry.pinnerSessionCostUsd,
        onBackoff: (info) => ctx.log("tirion.backoff", { agent: "pinner", key, ...info })
      });
      ctx.addCost(key, run.costUsd ?? 0);
      ctx.patch(key, { pinnerSessionId: run.sessionId ?? entry.pinnerSessionId, pinnerSessionCostUsd: run.sessionCostUsd ?? entry.pinnerSessionCostUsd });
      effect("pinner", "pin_behaviour", key, { phase: "end", attempt, cases: run.result?.cases, costUsd: run.costUsd });

      if (run.rateLimited) throw reject(key, attempt, "pins", "rate_limited", `model rate limit did not clear after ${run.waitedMinutes} min of backoff`);
      const files = await changedFiles(wt.dir, wt.base);
      // Pinning must not touch source: anything other than the pin file is a contract breach.
      const offContract = files.filter((file) => file !== pinFileFor(key));
      if (offContract.length) {
        throw reject(key, attempt, "pins", "gate", `pinning changed other files: ${offContract.join(", ")}`, `You changed files other than ${pinFileFor(key)}: ${offContract.join(", ")}. Revert them; only the pin file may change.`);
      }
      if (!files.includes(pinFileFor(key))) {
        throw reject(key, attempt, "pins", "gate", "no pin file was written", `${pinFileFor(key)} was not created.`);
      }
      const commit = await commitAll(wt.dir, `nit: pin current behaviour of ${f.file}:${f.line}${attemptSuffix(attempt)}`);
      ctx.patch(key, { lastPinCommit: commit ?? entry.lastPinCommit, pinCasesClaimed: run.result?.cases ?? null, branchesCovered: run.result?.branchesCovered ?? null });
      return { key, attempt, branch: wt.branch, pinFile: pinFileFor(key), cases: run.result?.cases ?? null, commit, diffStat: await diffStat(wt.dir, wt.base) };
    }
  });

  const checkPins = tool({
    name: "check_pins",
    description: "Verifier: the pins must pass three runs in a row on unchanged code, and pass lint, format and typecheck.",
    annotations: { idempotent: true },
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: raw }) => {
      const attempt = attemptOf(raw);
      const entry = ctx.entry(key);
      if (entry.pinsCommit) return { key, attempt, skipped: "pins already accepted", pinsCommit: entry.pinsCommit };
      if (config.mode !== "live") {
        await stubWork("verifier", "check_pins", key, extra(attempt));
        ctx.patch(key, { pinsCommit: `stub-pins-${key}`, pinCases: 12 });
        return { key, attempt, stable: true, runs: 3 };
      }
      effect("verifier", "check_pins", key, { phase: "start", attempt });
      const dir = worktreeFor(config, key);
      const runs = await runThrice(dir, pinFileFor(key));
      const lint = runs.passed ? await staticChecks(dir, pinFileFor(key)) : { passed: false, results: [] };
      effect("verifier", "check_pins", key, { phase: "end", attempt, passed: runs.passed && lint.passed });
      if (!runs.passed) throw reject(key, attempt, "pins", "gate", "pins failed or are flaky on unchanged code", `The pins did not pass three runs in a row on the unchanged code:\n${runs.feedback}`);
      if (!lint.passed) {
        const failed = lint.results.filter((r) => !r.passed);
        throw reject(key, attempt, "pins", "gate", `pin file fails ${failed.map((r) => r.name).join(", ")}`, failed.map((r) => `${r.name}:\n${r.output}`).join("\n"));
      }
      const pinsCommit = await git(dir, "rev-parse", "HEAD");
      ctx.patch(key, { pinsCommit, pinCases: runs.runs[0].tests });
      return { key, attempt, stable: true, cases: runs.runs[0].tests, pinsCommit };
    }
  });

  const refactor = tool({
    name: "refactor",
    description: "Surgeon: have Tirion refactor the one function to cut its cognitive complexity without changing behaviour.",
    // Safe to repeat: the worktree is reset to the accepted pins (or the previous attempt's refactor) first.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: raw }) => {
      const f = finding(key);
      const attempt = attemptOf(raw);
      if (config.mode !== "live") {
        const strategy = config.strategyOverride || "refactored";
        await stubWork("surgeon", "refactor", key, extra(attempt));
        ctx.patch(key, { strategy, summary: `stub ${strategy} refactor` });
        return { key, attempt, outcome: "refactored", strategy };
      }
      const entry = ctx.entry(key);
      effect("surgeon", "refactor", key, { phase: "start", attempt });
      const feedback = feedbackFor(entry, attempt, (stage) => REFACTOR_STAGES.has(stage));
      const previous = feedback ? entry.refactorCommits?.[attempt - 1] : null;
      const wt = await freshWorktree(config, key, { startAt: previous ?? entry.pinsCommit });
      const run = await refactorWithTirion(f, {
        cwd: wt.dir,
        timeoutSeconds: config.tirionTimeoutSeconds,
        feedback,
        resume: entry.surgeonSessionId,
        previousSessionCostUsd: entry.surgeonSessionCostUsd,
        strategyOverride: config.strategyOverride || null,
        onBackoff: (info) => ctx.log("tirion.backoff", { agent: "surgeon", key, ...info })
      });
      ctx.addCost(key, run.costUsd ?? 0);
      ctx.patch(key, {
        surgeonSessionId: run.sessionId ?? entry.surgeonSessionId,
        surgeonSessionCostUsd: run.sessionCostUsd ?? entry.surgeonSessionCostUsd,
        strategy: config.strategyOverride || run.result?.outcome || null,
        summary: run.result?.summary ?? null
      });
      effect("surgeon", "refactor", key, { phase: "end", attempt, outcome: run.result?.outcome, costUsd: run.costUsd });

      if (run.rateLimited) throw reject(key, attempt, "refactor", "rate_limited", `model rate limit did not clear after ${run.waitedMinutes} min of backoff`);
      if (run.result?.outcome === "needs-human") throw reject(key, attempt, "refactor", "needs_human", run.result.summary ?? "the Surgeon could not refactor it safely");
      const commit = await commitAll(wt.dir, `nit: reduce cognitive complexity of ${f.file}:${f.line}${attemptSuffix(attempt)}`);
      const head = commit ?? previous ?? entry.pinsCommit;
      ctx.patch(key, { refactorCommits: { ...entry.refactorCommits, [attempt]: head } });
      // What counts is the code on the branch, not the answer's last line: a refactor that is already
      // there (from this attempt or the previous one) goes to the Verifier.
      const refactored = (await changedFiles(wt.dir, entry.pinsCommit)).length > 0;
      if (!refactored) {
        const why = run.result ? "the Surgeon changed nothing" : `Tirion ended without a change or a NIT_RESULT line (outcome ${run.outcome}, exit ${run.exitCode})`;
        throw reject(key, attempt, "refactor", "gate", why, "No change was made. Refactor the function, or report needs-human.");
      }
      return { key, attempt, outcome: run.result?.outcome ?? "refactored", summary: run.result?.summary ?? null, commit: head, diffStat: await diffStat(wt.dir, entry.pinsCommit) };
    }
  });

  const verifyRefactor = tool({
    name: "verify_refactor",
    description: "Verifier: diff guard (pins untouched, one file), full suite with the pins three times, eslint, prettier and tsc.",
    annotations: { idempotent: true },
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: raw }) => {
      const f = finding(key);
      const attempt = attemptOf(raw);
      if (config.mode !== "live") {
        await stubWork("verifier", "verify_refactor", key, extra(attempt));
        if (attempt <= (config.stubReject[key] ?? 0)) throw reject(key, attempt, "tests", "gate", `stub rejection ${attempt}`);
        ctx.patch(key, { evidence: stubEvidence(f, "// deeply nested branch (stub)", ["const outcome = simplify(branch);", "return outcome;"]) });
        return { key, attempt, passed: true, runs: 3 };
      }
      effect("verifier", "verify_refactor", key, { phase: "start", attempt });
      const entry = ctx.entry(key);
      const dir = worktreeFor(config, key);
      const files = await changedFiles(dir, entry.pinsCommit);
      const diff = await diffText(dir, entry.pinsCommit);
      const guard = checkDiff({ allowed: [f.file], changed: files, diff, maxSourceLines: config.maxSourceDiffLines });
      if (!guard.ok) {
        effect("verifier", "verify_refactor", key, { phase: "end", attempt, passed: false, guard: guard.violations });
        throw reject(key, attempt, "guard", "gate", guard.violations.join("; "), `The diff guard rejected the change (pins are read-only; only ${f.file} may change):\n- ${guard.violations.join("\n- ")}`);
      }
      const suite = await runSuiteThrice(dir, { coverageDir: coverageDir(key), baselineDir: await baseline(), pinFile: pinFileFor(key) });
      const lint = suite.passed ? await staticChecks(dir, f.file) : { passed: false, results: [] };
      const tests = { suite: suite.runs, pinCases: suite.pinCases, preExisting: suite.preExisting ?? [], static: lint.results.map(({ output, ...r }) => r) };
      ctx.patch(key, { tests });
      effect("verifier", "verify_refactor", key, { phase: "end", attempt, passed: suite.passed && lint.passed });
      if (!suite.passed) throw reject(key, attempt, "tests", "gate", `test suite failed (${suite.newFailures?.length ?? "?"} new failure(s))`, `The test suite (pins included) did not pass three runs in a row. Behaviour changed somewhere:\n${suite.feedback}`);
      if (!lint.passed) {
        const failed = lint.results.filter((r) => !r.passed);
        throw reject(key, attempt, "static", "gate", `${failed.map((r) => r.name).join(", ")} failed`, failed.map((r) => `${r.name}:\n${r.output}`).join("\n"));
      }
      const evidence = buildEvidence({
        diff,
        diffStat: await diffStat(dir, entry.pinsCommit),
        filesChanged: files,
        lcovText: readCoverage(join(coverageDir(key), "lcov.info")),
        extra: { pinCases: Number(entry.pinCases) || null, pinFile: pinFileFor(key), pinsCommit: entry.pinsCommit ?? null }
      });
      ctx.patch(key, { evidence });
      return { key, attempt, passed: true, ...tests };
    }
  });

  const sonarCheck = tool({
    name: "sonar_check",
    description: "Verifier: analyse the branch with SonarQube; the complexity finding must be gone, with no new issues and a green gate.",
    annotations: { idempotent: true },
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: raw }) => {
      const f = finding(key);
      const attempt = attemptOf(raw);
      if (config.mode !== "live") {
        await stubWork("verifier", "sonar_check", key, extra(attempt));
        return { key, attempt, findingGone: true, newIssues: [], gate: "OK", passed: true };
      }
      effect("verifier", "sonar_check", key, { phase: "start", attempt });
      const dir = worktreeFor(config, key);
      const lcov = join(coverageDir(key), "lcov.info");
      // Coverage of the changed lines feeds the gate; rebuild it if a crash lost it.
      if (!existsSync(lcov)) await runVitest(dir, null, { coverageDir: coverageDir(key) });
      const verdict = await sonarVerdict(config, { key, dir, finding: f, lcov });
      ctx.patch(key, { sonar: verdict });
      effect("verifier", "sonar_check", key, { phase: "end", attempt, passed: verdict.passed, gate: verdict.gate, findingGone: verdict.findingGone, newIssues: verdict.newIssues.length });
      if (!verdict.passed) {
        const problems = [];
        if (!verdict.findingGone) problems.push(`SonarQube still reports the target: "${f.message}" in ${f.file}`);
        for (const issue of verdict.newIssues) problems.push(`new issue ${issue.rule} in ${issue.file} line(s) ${issue.lines.join(", ")}: ${issue.message}`);
        if (verdict.gate !== "OK") problems.push(`quality gate ${verdict.gate}: ${verdict.failedConditions.map(describeCondition).join(", ")}`);
        throw reject(key, attempt, "sonar", "gate", problems.join("; "), `SonarQube rejected the refactor:\n- ${problems.join("\n- ")}`);
      }
      return { key, attempt, ...verdict };
    }
  });

  const openPr = tool({
    name: "open_pr",
    description: "Verifier: open a draft pull request for the branch, reusing an existing one if there is one.",
    // Safe to repeat: the PR for branch nit/<key> is looked up first and reused, never duplicated.
    annotations: { idempotent: true },
    mutating: true,
    inputSchema: { key: "string", attempt: "string" },
    execute: async ({ key, attempt: raw }) => {
      const f = finding(key);
      const attempt = attemptOf(raw);
      if (config.mode !== "live") {
        await stubWork("verifier", "open_pr", key, { idempotencyKey: `nit/${key}`, ...extra(attempt) });
        const url = `https://github.com/example/pull/stub-${key}`;
        ctx.patch(key, { pr: { url, number: null, state: "draft", reused: false } });
        return { key, url, draft: true };
      }
      effect("verifier", "open_pr", key, { phase: "start", attempt, idempotencyKey: `nit/${key}` });
      const dir = worktreeFor(config, key);
      const base = await git(config.targetDir, "rev-parse", "--abbrev-ref", "HEAD");
      const entry = ctx.entry(key);
      const pr = await openDraftPr(config, {
        dir,
        branch: `nit/${key}`,
        base,
        title: `refactor: cut cognitive complexity in ${f.file}:${f.line} (${f.complexity ?? "?"} → ≤${f.allowed ?? 15}), behaviour pinned`,
        body: prBody(config, f, entry, attempt, await diffStat(dir, base))
      });
      ctx.patch(key, { pr: { url: pr.url, number: pr.number, state: pr.state, reused: pr.reused } });
      effect("verifier", "open_pr", key, { phase: "end", attempt, idempotencyKey: `nit/${key}`, url: pr.url, reused: pr.reused });
      return { key, url: pr.url, number: pr.number, draft: true, reused: pr.reused };
    }
  });

  return [pinBehaviour, checkPins, refactor, verifyRefactor, sonarCheck, openPr];
}

const attemptSuffix = (attempt) => (attempt > 1 ? ` (attempt ${attempt})` : "");
const readCoverage = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const describeCondition = (c) => `${c.metric}=${c.actual} (threshold ${c.threshold})`;

function rejectionSummary(rejections = []) {
  if (!rejections.length) return "";
  const list = rejections.map((r) => `${r.stage}: ${r.reason}`).join("; ").slice(0, 600);
  return ` (earlier rejections: ${list})`;
}

export function prBody(config, f, entry, attempt, stat) {
  const sonar = entry.sonar ?? {};
  const suite = entry.tests?.suite ?? [];
  return `> Draft opened by **Nit**, an overnight crew of agents that refactors overly complex functions safely. Please review before merging.

**Target:** \`${f.file}:${f.line}\` (SonarQube \`${f.rule}\`, issue \`${f.key}\`)
> ${f.message}

**What changed:** ${entry.summary ?? "see diff"}

### How behaviour was protected
1. **Pinned first.** Before touching the code, Nit wrote ${entry.pinCases ?? "?"} characterization tests in \`${pinFileFor(f.key)}\` that record today's exact output (separate commit). They passed 3/3 runs on the unchanged code.
2. **Refactored with the pins read-only.** Only \`${f.file}\` changed; the diff guard rejects edits to the pins, suppressions, skipped tests and other files.
3. **Verified.** Full suite incl. pins: ${suite.filter((r) => r.passed).length}/3 green runs (${suite[0]?.tests ?? "?"} tests). eslint, prettier and tsc: ${(entry.tests?.static ?? []).map((r) => `${r.name} ${r.passed ? "✓" : "✗"}`).join(", ") || "?"}.
4. **SonarQube.** Complexity finding ${sonar.findingGone ? "gone" : "still present"}, ${sonar.newIssues?.length ?? "?"} new issue(s) (no new S3776 in any helper), quality gate **${sonar.gate ?? "?"}** ([analysis](${sonar.dashboard ?? config.sonar.url})).

Attempts: ${attempt}${rejectionSummary(entry.rejections)}.

\`\`\`
${stat}
\`\`\`
`;
}
