import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseComplexity, rankFinding, rankFindings } from "../src/agents/triage.js";

function issue({
  key = "issue-1",
  rule = "javascript:S3776",
  file = "plugins/foo.js",
  component,
  line,
  textRange,
  complexity = 60,
  allowed = 15,
  message
} = {}) {
  return {
    key,
    rule,
    component: component ?? `Anurag-S1ngh_svgo:${file}`,
    ...(line !== undefined ? { line } : {}),
    ...(textRange !== undefined ? { textRange } : {}),
    message:
      message ??
      `Refactor this function to reduce its Cognitive Complexity from ${complexity} to the ${allowed} allowed.`
  };
}

describe("parseComplexity", () => {
  test("extracts complexity and allowed threshold from a SonarQube S3776 message", () => {
    assert.deepEqual(
      parseComplexity("Refactor this function to reduce its Cognitive Complexity from 86 to the 15 allowed."),
      { complexity: 86, allowed: 15 }
    );
    assert.deepEqual(
      parseComplexity("Refactor this function to reduce its Cognitive Complexity from 5 to the 15 allowed."),
      { complexity: 5, allowed: 15 }
    );
    assert.deepEqual(
      parseComplexity("Refactor this function to reduce its Cognitive Complexity from 100 to the 20 allowed."),
      { complexity: 100, allowed: 20 }
    );
  });

  test("unparseable or missing messages yield complexity null and allowed 15", () => {
    for (const message of [
      "unparseable",
      "",
      null,
      undefined,
      "Refactor this function to reduce its Cognitive Complexity.",
      "from 86 to the allowed"
    ]) {
      assert.deepEqual(parseComplexity(message), { complexity: null, allowed: 15 }, `message: ${String(message)}`);
    }
  });
});

describe("rankFinding", () => {
  test("maps a moderate issue to a ranked finding with line from issue.line", () => {
    const ranked = rankFinding(
      issue({
        key: "AaKEUW_-m63tdnHQRI53",
        file: "plugins/inlineStyles.js",
        line: 182,
        complexity: 60,
        allowed: 15
      })
    );
    assert.deepEqual(ranked, {
      key: "AaKEUW_-m63tdnHQRI53",
      rule: "javascript:S3776",
      file: "plugins/inlineStyles.js",
      line: 182,
      message: "Refactor this function to reduce its Cognitive Complexity from 60 to the 15 allowed.",
      complexity: 60,
      allowed: 15,
      score: 60,
      reasons: []
    });
  });

  test("derives file from the component after the first colon, keeping later colons", () => {
    assert.equal(rankFinding(issue({ component: "Anurag-S1ngh_svgo:plugins/reusePaths.js" })).file, "plugins/reusePaths.js");
    assert.equal(rankFinding(issue({ component: "org:proj:lib/a:b.js" })).file, "proj:lib/a:b.js");
  });

  test("line falls back to textRange.startLine when issue.line is absent, then null", () => {
    assert.equal(rankFinding(issue({ line: 77 })).line, 77);
    assert.equal(rankFinding(issue({ line: 77, textRange: { startLine: 12 } })).line, 77, "explicit line wins");
    assert.equal(rankFinding(issue({ textRange: { startLine: 42, endLine: 90 } })).line, 42);
    assert.equal(rankFinding(issue({})).line, null);
  });

  test("complexity above 80 is 'very large': score = 80 - (cc - 80) / 2, rounded", () => {
    const at80 = rankFinding(issue({ complexity: 80 }));
    assert.equal(at80.score, 80);
    assert.deepEqual(at80.reasons, [], "80 is the boundary and not penalised");

    const at86 = rankFinding(issue({ complexity: 86 }));
    assert.equal(at86.complexity, 86);
    assert.equal(at86.allowed, 15);
    assert.equal(at86.score, 77);
    assert.deepEqual(at86.reasons, ["very large"]);

    const at100 = rankFinding(issue({ complexity: 100 }));
    assert.equal(at100.score, 70);
    assert.deepEqual(at100.reasons, ["very large"]);

    // 80 - (81 - 80) / 2 = 79.5 -> 80; 80 - (85 - 80) / 2 = 77.5 -> 78
    assert.equal(rankFinding(issue({ complexity: 81 })).score, 80);
    assert.equal(rankFinding(issue({ complexity: 85 })).score, 78);
    assert.equal(rankFinding(issue({ complexity: 130 })).score, 55);
    assert.ok(Number.isInteger(rankFinding(issue({ complexity: 83 })).score), "score is always an integer");
  });

  test("float-sensitive files (convertPathData, _path.js, applyTransforms) lose 40 points with reason", () => {
    for (const file of [
      "plugins/convertPathData.js",
      "lib/_path.js",
      "lib/applyTransforms.js",
      "plugins/ConvertPathData.js",
      "lib/APPLYTRANSFORMS.js"
    ]) {
      const ranked = rankFinding(issue({ file, complexity: 60 }));
      assert.equal(ranked.score, 20, `${file} should be penalised by 40`);
      assert.deepEqual(ranked.reasons, ["float-sensitive"], file);
    }
  });

  test("similar but non-sensitive paths are not penalised", () => {
    for (const file of ["lib/path.js", "plugins/convertColors.js", "plugins/reusePaths.js", "lib/transforms.js"]) {
      const ranked = rankFinding(issue({ file, complexity: 58 }));
      assert.equal(ranked.score, 58, `${file} keeps its score`);
      assert.deepEqual(ranked.reasons, [], file);
    }
  });

  test("very large and float-sensitive penalties stack, reasons in that order", () => {
    const ranked = rankFinding(issue({ file: "plugins/convertPathData.js", complexity: 86 }));
    assert.equal(ranked.score, 37, "80 - 3 - 40");
    assert.deepEqual(ranked.reasons, ["very large", "float-sensitive"]);
  });

  test("unparseable message gives complexity null and score 0 (still subject to sensitivity)", () => {
    const plain = rankFinding(issue({ file: "plugins/foo.js", message: "something else", complexity: 0 }));
    assert.equal(plain.complexity, null);
    assert.equal(plain.allowed, 15);
    assert.equal(plain.score, 0);
    assert.deepEqual(plain.reasons, []);

    const sensitive = rankFinding(issue({ file: "plugins/convertPathData.js", message: "something else" }));
    assert.equal(sensitive.complexity, null);
    assert.equal(sensitive.score, -40);
    assert.deepEqual(sensitive.reasons, ["float-sensitive"]);
  });
});

describe("rankFindings", () => {
  test("moderate complexity outranks 'very large' findings, and huge ones sink", () => {
    const issues = [
      issue({ key: "huge", file: "plugins/huge.js", line: 1, complexity: 130 }),
      issue({ key: "moderate", file: "plugins/moderate.js", line: 1, complexity: 79 }),
      issue({ key: "large", file: "plugins/large.js", line: 1, complexity: 86 })
    ];
    const ranked = rankFindings(issues);
    assert.deepEqual(ranked.map((f) => f.key), ["moderate", "large", "huge"]);
    assert.deepEqual(ranked.map((f) => f.score), [79, 77, 55]);
    assert.deepEqual(ranked.find((f) => f.key === "large").reasons, ["very large"]);
    assert.deepEqual(ranked.find((f) => f.key === "huge").reasons, ["very large"]);
    assert.deepEqual(ranked.find((f) => f.key === "moderate").reasons, []);
  });

  test("float-sensitive findings are demoted by 40 below non-sensitive ones", () => {
    const issues = [
      issue({ key: "sensitive", file: "plugins/convertPathData.js", line: 1, complexity: 60 }),
      issue({ key: "plain", file: "plugins/plain.js", line: 1, complexity: 25 }),
      issue({ key: "huge", file: "plugins/huge.js", line: 1, complexity: 130 }),
      issue({ key: "mid", file: "plugins/mid.js", line: 1, complexity: 90 })
    ];
    const ranked = rankFindings(issues);
    assert.deepEqual(ranked.map((f) => f.key), ["mid", "huge", "plain", "sensitive"]);
    assert.deepEqual(ranked.map((f) => f.score), [75, 55, 25, 20]);
  });

  test("maxFindings caps the ranked list after sorting; 0 or omitted means no cap", () => {
    const issues = [
      issue({ key: "s70", file: "plugins/a.js", line: 1, complexity: 70 }),
      issue({ key: "s30", file: "plugins/b.js", line: 1, complexity: 30 }),
      issue({ key: "s90", file: "plugins/c.js", line: 1, complexity: 90 }),
      issue({ key: "s60", file: "plugins/d.js", line: 1, complexity: 60 })
    ];
    assert.deepEqual(rankFindings(issues).map((f) => f.key), ["s90", "s70", "s60", "s30"]);
    assert.deepEqual(rankFindings(issues, 0).map((f) => f.key), ["s90", "s70", "s60", "s30"]);
    assert.deepEqual(rankFindings(issues, 2).map((f) => f.key), ["s90", "s70"]);
    assert.deepEqual(rankFindings(issues, 3).map((f) => f.key), ["s90", "s70", "s60"]);
    assert.deepEqual(rankFindings(issues, 99).map((f) => f.key), ["s90", "s70", "s60", "s30"]);
    assert.deepEqual(rankFindings([], 3), []);
  });

  test("ties break by file (ascending) and then by line (ascending)", () => {
    const issues = [
      issue({ key: "b-20", file: "plugins/b.js", line: 20, complexity: 50 }),
      issue({ key: "a-20", file: "plugins/a.js", line: 20, complexity: 50 }),
      issue({ key: "b-5", file: "plugins/b.js", line: 5, complexity: 50 }),
      issue({ key: "c-1", file: "plugins/c.js", line: 1, complexity: 50 }),
      issue({ key: "b-9", file: "plugins/b.js", line: 9, complexity: 50 })
    ];
    const ranked = rankFindings(issues);
    assert.deepEqual(ranked.map((f) => f.key), ["a-20", "b-5", "b-9", "b-20", "c-1"]);
    assert.ok(
      ranked.every((f) => f.score === 50),
      "all tied scores stay 50"
    );
  });

  test("mixed scores rank first, then file/line tie-breaks apply within equal scores", () => {
    const issues = [
      issue({ key: "low-a", file: "plugins/a.js", line: 1, complexity: 30 }),
      issue({ key: "high-z", file: "plugins/z.js", line: 99, complexity: 70 }),
      issue({ key: "low-z", file: "plugins/z.js", line: 1, complexity: 30 }),
      issue({ key: "high-a", file: "plugins/a.js", line: 50, complexity: 70 })
    ];
    assert.deepEqual(rankFindings(issues).map((f) => f.key), ["high-a", "high-z", "low-a", "low-z"]);
  });

  test("rankFindings leaves the input array and its issues untouched", () => {
    const issues = [
      issue({ key: "s30", file: "plugins/b.js", line: 1, complexity: 30 }),
      issue({ key: "s90", file: "plugins/c.js", line: 1, complexity: 90 })
    ];
    const snapshot = structuredClone(issues);
    const ranked = rankFindings(issues, 1);
    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].key, "s90");
    assert.deepEqual(issues, snapshot);
  });
});
