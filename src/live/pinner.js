import { parseResult, runTirionWithBackoff } from "./tirion.js";

export const pinFileFor = (key) => `test/nit/${key}.pin.test.js`;

const resultLine = (pinFile) => `End your answer with exactly one line (valid JSON, no code fence):
NIT_RESULT: {"pinFile": "${pinFile}", "cases": <number of it() cases>, "branchesCovered": "<short note>", "testsPassed": <true|false>}`;

export function pinnerPrompt(finding) {
  const pinFile = pinFileFor(finding.key);
  return `You are the Pinner on Nit, an overnight crew that safely refactors overly complex functions.
You are in a git worktree of svgo (ESM JavaScript, tests with vitest). Your only job right now is to PIN
the current behaviour of ONE function, so a later refactor can be proven not to change anything.

  Target:  ${finding.file}:${finding.line}
  SonarQube: ${finding.message}

Write characterization tests in ${pinFile}:
  - Import the real module (for a plugin: use \`optimize\` from '../../lib/svgo.js' with that plugin, or the
    plugin's exported \`fn\` the way test/plugins/*.test.js do; for lib code import the function directly).
  - Exercise every branch of the target function you can reach: normal inputs, edge cases, odd inputs,
    each parameter/option, early returns. Aim for 10–25 focused cases.
  - Assert on the EXACT current output (strings, objects). Record what the code does today, even if it looks
    wrong — these are "as-is" pins, not opinions. Name such cases "as-is: ...".
  - Use \`import { describe, expect, it } from 'vitest';\`. No snapshots files, no network, no timers.
  - The file must pass the project's lint and format rules (eslint, prettier) and typecheck.

Hard rules:
  - Do NOT change any file except ${pinFile}. No source changes at all in this step.
  - Run: npx vitest run ${pinFile}   — it must pass. Run it twice to make sure it is stable.
    Then run: npx eslint ${pinFile} && npx prettier --check ${pinFile}  (fix with prettier --write if needed).

${resultLine(pinFile)}`;
}

export function pinRetryPrompt(finding, feedback) {
  const pinFile = pinFileFor(finding.key);
  return `The Verifier rejected your pins for ${finding.file}:${finding.line}. Your previous file is still there.
Fix the problems below. Same rules: only ${pinFile} may change, assert today's exact behaviour, stable runs.

Verifier feedback:
${feedback}

${resultLine(pinFile)}`;
}

/** Pinner: one Tirion run in the target's worktree (the same session again on a retry). */
export async function pinWithTirion(finding, { cwd, feedback, resume, previousSessionCostUsd, onBackoff, timeoutSeconds }) {
  const retry = Boolean(feedback && resume);
  const run = await runTirionWithBackoff(
    { cwd, prompt: retry ? pinRetryPrompt(finding, feedback) : withFeedback(pinnerPrompt(finding), feedback), timeoutSeconds, resume: retry ? resume : undefined },
    { onBackoff, previousSessionCostUsd: retry ? previousSessionCostUsd ?? 0 : 0 }
  );
  return { ...run, result: parseResult(run.text) };
}

/** A retry without a session to resume gets the full brief plus the feedback. */
const withFeedback = (prompt, feedback) => (feedback ? `${prompt}\n\nA previous attempt was rejected. Feedback:\n${feedback}` : prompt);
