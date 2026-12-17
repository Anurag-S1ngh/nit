import { createSonarClient } from "../sonar.js";

/**
 * Triage: pulls "Cognitive Complexity too high" findings (S3776) from SonarQube and ranks them.
 * The night is spent where a refactor is both worth it and safe to prove: moderately complex
 * functions first; huge ones and numerically sensitive files sink to the bottom.
 */

/** Above this, one night's refactor is too risky to prove: still queued, but last. */
const SWEET_SPOT_MAX = 80;

/** Files where tiny numeric differences change output; refactors there need a human eye. */
const SENSITIVE = [{ pattern: /convertPathData|_path\.js|applyTransforms/i, penalty: 40, reason: "float-sensitive" }];

export function parseComplexity(message) {
  const match = /from (\d+) to the (\d+) allowed/.exec(message ?? "");
  return match ? { complexity: Number(match[1]), allowed: Number(match[2]) } : { complexity: null, allowed: 15 };
}

export function rankFinding(issue) {
  const file = issue.component.split(":").slice(1).join(":");
  const { complexity, allowed } = parseComplexity(issue.message);
  const reasons = [];
  let score = complexity ?? 0;
  if (complexity !== null && complexity > SWEET_SPOT_MAX) {
    score = SWEET_SPOT_MAX - (complexity - SWEET_SPOT_MAX) / 2;
    reasons.push("very large");
  }
  for (const { pattern, penalty, reason } of SENSITIVE) {
    if (pattern.test(file)) {
      score -= penalty;
      reasons.push(reason);
    }
  }
  return {
    key: issue.key,
    rule: issue.rule,
    file,
    line: issue.line ?? issue.textRange?.startLine ?? null,
    message: issue.message,
    complexity,
    allowed,
    score: Math.round(score),
    reasons
  };
}

export function rankFindings(issues, maxFindings = 0) {
  const ranked = issues
    .map(rankFinding)
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0));
  return maxFindings > 0 ? ranked.slice(0, maxFindings) : ranked;
}

export async function triage(config) {
  const client = createSonarClient(config.sonar);
  const issues = await client.openIssues(config.sonar.rules);
  return rankFindings(issues, config.maxFindings);
}
