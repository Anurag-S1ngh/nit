import { pinFileFor } from "./pinner.js";
import { parseResult, runTirionWithBackoff } from "./tirion.js";

const RESULT_LINE = `End your answer with exactly one line (valid JSON, no code fence):
NIT_RESULT: {"outcome": "<refactored|needs-human>", "summary": "<one or two sentences: what you extracted or simplified>", "helpers": <number of new helper functions>, "testsPassed": <true|false>}`;

export function surgeonPrompt(finding, strategyOverride = null) {
  const pinFile = pinFileFor(finding.key);
  const guidance = strategyOverride ? `\nOperator guidance: prefer the "${strategyOverride}" approach while keeping behaviour identical.\n` : "";
  return `You are the Surgeon on Nit, an overnight crew that safely refactors overly complex functions.
You are in a git worktree of svgo (ESM JavaScript, JSDoc types, vitest). Characterization tests that pin the
current behaviour of your target are already committed in ${pinFile}. They are READ-ONLY.

  Target:    ${finding.file}:${finding.line}
  SonarQube: ${finding.message}   (rule S3776, Cognitive Complexity)

Refactor that ONE function so that it, and every helper you create, has a SonarQube Cognitive Complexity of
15 or less — while behaving EXACTLY the same for every input (same output, same mutations, same order of
side effects, same exceptions). Useful moves: extract well-named helpers for distinct phases, use early
returns/continue instead of deep nesting, replace long if/else chains with small lookups, split boolean
conditions into named predicates. Cognitive Complexity grows with nesting, so flattening matters most.

Rules you must follow:
${guidance}  - Change only ${finding.file}. Keep its exports, function names/signatures and JSDoc types intact; helpers
    go in the same file (not exported). Do not touch tests, config, lockfiles or other source files.
  - Never silence SonarQube or linters (no NOSONAR, eslint-disable, @ts-ignore).
  - Do not "improve" behaviour, even if something looks like a bug: the pins describe what must stay true.
  - Verify before you finish:
      npx vitest run ${pinFile}      (must pass, unchanged)
      npx vitest run                 (whole suite must pass)
      npx eslint ${finding.file} && npx prettier --check ${finding.file} && npx tsc --noEmit -p tsconfig.json
  - If you cannot make it simpler without risking behaviour, revert your changes and report "needs-human".

${RESULT_LINE}`;
}

export function surgeonRetryPrompt(finding, feedback, strategyOverride = null) {
  const guidance = strategyOverride ? `\nOperator guidance: prefer the "${strategyOverride}" approach.\n` : "";
  return `The Verifier rejected your refactor of ${finding.file}:${finding.line}. Your previous attempt is still in
the worktree (committed). Fix the problems below; same rules as before (only ${finding.file}, pins are
read-only, identical behaviour, every function at Cognitive Complexity 15 or less, no suppressions).

Verifier feedback:
${feedback}

Re-run the pins, the full suite, eslint, prettier and tsc before you finish.
${guidance}${RESULT_LINE}`;
}

/** Surgeon: one Tirion run in the target's worktree (the same session again on a retry). */
export async function refactorWithTirion(finding, { cwd, feedback, resume, previousSessionCostUsd, onBackoff, timeoutSeconds, strategyOverride = null }) {
  const retry = Boolean(feedback && resume);
  const run = await runTirionWithBackoff(
    { cwd, prompt: retry ? surgeonRetryPrompt(finding, feedback, strategyOverride) : withFeedback(surgeonPrompt(finding, strategyOverride), feedback), timeoutSeconds, resume: retry ? resume : undefined, maxModelRequests: 120 },
    { onBackoff, previousSessionCostUsd: retry ? previousSessionCostUsd ?? 0 : 0 }
  );
  return { ...run, result: parseResult(run.text) };
}

/** A retry without a session to resume gets the full brief plus the feedback. */
const withFeedback = (prompt, feedback) => (feedback ? `${prompt}\n\nA previous attempt was rejected. Feedback:\n${feedback}` : prompt);
