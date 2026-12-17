import { setTimeout as sleep } from "node:timers/promises";
import { tool } from "@future-agi/omega-core";
import { appendJsonLine } from "../store.js";
import { changedFiles, commitAll, diffStat, freshWorktree, worktreeFor } from "../live/git.js";
import { pinFileFor, pinWithTirion } from "../live/pinner.js";
import { runThrice } from "../live/verifier.js";

/**
 * The crew's hands, as Omega tools. Each tool belongs to one agent:
 *   Pinner   → pin_behaviour    (Tirion writes characterization tests that capture today's behaviour)
 *   Verifier → check_pins       (pins pass 3× on unchanged code, so they are stable and real)
 *   Surgeon  → refactor         (Tirion refactors the one function; pinned tests are read-only)
 *   Verifier → verify_refactor  (pins + full suite 3×, SonarQube: complexity down, no new issues, gate green)
 *   Verifier → open_pr          (draft PR, reused if one is already open for the branch)
 *
 * NIT_MODE=stub: every tool records the start and end of its effect and waits a moment (pipeline
 * and kill/restart proofs). NIT_MODE=live: pin_behaviour and check_pins are real (Tirion in a git
 * worktree, vitest three times); refactor, verify_refactor and open_pr are still stubs (Phase 3).
 * Every tool is idempotent (work happens on branch nit/<key>, reset before each attempt), so Omega's
 * durable journal may safely re-run a step that was in flight when the process died.
 */
export function createTools(config, findingsByKey) {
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

  const pinBehaviour = tool({
    name: "pin_behaviour",
    description: "Pinner: have Tirion write characterization tests that capture the target function's current behaviour, edge cases included.",
    inputSchema: { key: "string" },
    annotations: { idempotent: true },
    mutating: true,
    execute: async ({ key }) => {
      const f = finding(key);
      if (config.mode !== "live") {
        await stubWork("pinner", "pin_behaviour", key);
        return { key, branch: `nit/${key}`, pinFile: pinFileFor(key), cases: 12, target: `${f.file}:${f.line}` };
      }
      effect("pinner", "pin_behaviour", key, { phase: "start" });
      const wt = await freshWorktree(config, key);
      const run = await pinWithTirion(f, { cwd: wt.dir, timeoutSeconds: config.tirionTimeoutSeconds });
      const files = await changedFiles(wt.dir, wt.base);
      // Pinning must not touch source: anything other than the pin file is a contract breach.
      const offContract = files.filter((file) => file !== pinFileFor(key));
      const commit = files.includes(pinFileFor(key)) && offContract.length === 0
        ? await commitAll(wt.dir, `nit: pin current behaviour of ${f.file}:${f.line}`)
        : null;
      const out = {
        key,
        branch: wt.branch,
        base: wt.base,
        pinFile: pinFileFor(key),
        target: `${f.file}:${f.line}`,
        cases: run.result?.cases ?? null,
        branchesCovered: run.result?.branchesCovered ?? null,
        filesChanged: files,
        offContract,
        diffStat: commit ? await diffStat(wt.dir, wt.base) : "",
        commit,
        tirion: { sessionId: run.sessionId, outcome: run.outcome, exitCode: run.exitCode, costUsd: run.costUsd }
      };
      effect("pinner", "pin_behaviour", key, { phase: "end", commit, cases: out.cases, offContract, costUsd: run.costUsd });
      return out;
    }
  });

  const checkPins = tool({
    name: "check_pins",
    description: "Verifier: run the pinned tests three times on the unchanged code; they must pass every time and cover the function.",
    inputSchema: { key: "string" },
    annotations: { idempotent: true },
    execute: async ({ key }) => {
      if (config.mode !== "live") {
        await stubWork("verifier", "check_pins", key);
        return { key, stable: true, runs: 3 };
      }
      effect("verifier", "check_pins", key, { phase: "start" });
      const result = await runThrice(worktreeFor(config, key), pinFileFor(key));
      effect("verifier", "check_pins", key, { phase: "end", passed: result.passed });
      return { key, stable: result.passed, ...result };
    }
  });

  const refactor = tool({
    name: "refactor",
    description: "Surgeon: have Tirion refactor the one function to cut its cognitive complexity without changing behaviour.",
    inputSchema: { key: "string" },
    annotations: { idempotent: true },
    mutating: true,
    execute: async ({ key }) => {
      const f = finding(key);
      await stubWork("surgeon", "refactor", key);
      return { key, filesChanged: [f.file], complexityBefore: f.complexity, complexityAfter: Math.min(f.allowed, f.complexity ?? f.allowed) };
    }
  });

  const verifyRefactor = tool({
    name: "verify_refactor",
    description: "Verifier: pinned tests and the full suite pass 3×; SonarQube shows complexity down, coverage not down, no new issues, gate green.",
    inputSchema: { key: "string" },
    annotations: { idempotent: true },
    execute: async ({ key }) => {
      await stubWork("verifier", "verify_refactor", key);
      return { key, pinsPass: true, suitePass: true, complexityDropped: true, newIssues: 0, gate: "OK" };
    }
  });

  const openPr = tool({
    name: "open_pr",
    description: "Verifier: open a draft pull request for the branch, reusing an existing one if it is already open.",
    inputSchema: { key: "string" },
    annotations: { idempotent: true },
    mutating: true,
    execute: async ({ key }) => {
      await stubWork("verifier", "open_pr", key, { idempotencyKey: `nit/${key}` });
      return { key, url: `https://github.com/example/pull/stub-${key}`, draft: true };
    }
  });

  return [pinBehaviour, checkPins, refactor, verifyRefactor, openPr];
}
