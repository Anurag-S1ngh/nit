import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { FINAL_STATUSES, Ledger } from "../src/ledger.js";
import { appendJsonLine, readJson, readJsonLines, writeJsonAtomic } from "../src/store.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function makeQueue() {
  return ["a", "b", "c", "d", "e"].map((name, i) => ({
    key: `key-${name}`,
    rule: "javascript:S3776",
    file: `plugins/${name}.js`,
    line: (i + 1) * 10,
    complexity: 60 - i,
    allowed: 15,
    score: 60 - i,
    reasons: []
  }));
}

describe("Ledger", () => {
  let tmp;
  let file;
  let ledger;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nit-ledger-"));
    file = join(tmp, "state", "ledger.json");
    ledger = new Ledger(file);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test("a missing ledger file reports exists === false and data === null", () => {
    assert.equal(ledger.exists, false);
    assert.equal(ledger.data, null);
    assert.equal(readJson(file), null);
  });

  test("start() seeds ranked findings, keeps queue order and metadata, and persists", () => {
    const queue = makeQueue();
    const shuffled = [queue[2], queue[0], queue[4], queue[1], queue[3]];
    const data = ledger.start(shuffled, { mode: "stub", target: "/tmp/target", sonarProject: "proj" });

    assert.equal(ledger.exists, true);
    assert.equal(data, ledger.data);
    assert.match(ledger.shiftId, /^shift-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/);
    assert.match(data.startedAt, ISO);
    assert.equal(data.restarts, 0);
    assert.equal(data.mode, "stub");
    assert.equal(data.target, "/tmp/target");
    assert.equal(data.sonarProject, "proj");
    assert.equal(data.finishedAt, undefined);
    assert.deepEqual(data.queue, shuffled, "queue order is preserved exactly as ranked");
    assert.deepEqual(Object.keys(data.findings), shuffled.map((f) => f.key));
    for (const finding of shuffled) {
      assert.deepEqual(data.findings[finding.key], { status: "ranked" });
      assert.equal(ledger.status(finding.key), "ranked");
    }
    assert.equal(ledger.status("does-not-exist"), undefined);
    assert.deepEqual(readJson(file), data, "ledger is on disk");
    assert.equal(ledger.pending().length, queue.length);
  });

  test("start() with default meta leaves restarts at 0 and omits extra fields", () => {
    const queue = makeQueue();
    const data = ledger.start(queue);
    assert.equal(data.restarts, 0);
    assert.match(data.shiftId, /^shift-/);
    assert.match(data.startedAt, ISO);
    assert.deepEqual(data.queue, queue);
    assert.equal(Object.keys(data).includes("mode"), false);
  });

  test("update() merges patches, stamps updatedAt, and persists", () => {
    const queue = makeQueue();
    ledger.start(queue);

    ledger.update("key-b", { status: "pinning" });
    const first = ledger.data.findings["key-b"];
    assert.equal(first.status, "pinning");
    assert.match(first.updatedAt, ISO);

    ledger.update("key-b", { lastStep: "pin", status: "pinning_done" });
    assert.equal(ledger.status("key-b"), "pinning_done");
    assert.equal(ledger.data.findings["key-b"].lastStep, "pin");
    assert.equal(ledger.data.findings["key-b"].status, "pinning_done");
    assert.match(ledger.data.findings["key-b"].updatedAt, ISO);
    assert.equal(ledger.status("key-a"), "ranked", "other findings untouched");

    ledger.update("key-b", { result: { url: "https://example.test/pr/1" }, finishedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(ledger.data.findings["key-b"].lastStep, "pin", "earlier fields survive later patches");
    assert.deepEqual(ledger.data.findings["key-b"].result, { url: "https://example.test/pr/1" });
    assert.equal(ledger.data.findings["key-b"].finishedAt, "2026-01-01T00:00:00.000Z");

    const reloaded = new Ledger(file);
    assert.deepEqual(reloaded.data.findings["key-b"], ledger.data.findings["key-b"]);
  });

  test("pending() returns unfinished findings in queue order regardless of update recency", () => {
    const queue = makeQueue();
    const shuffled = [queue[3], queue[0], queue[4], queue[1], queue[2]];
    ledger.start(shuffled);

    ledger.update("key-a", { status: "pr_opened" });
    ledger.update("key-e", { status: "reverted" });
    ledger.update("key-b", { status: "pinned" });
    ledger.update("key-d", { status: "refactored" });
    ledger.update("key-c", { status: "skipped" });

    assert.deepEqual(ledger.pending().map((f) => f.key), ["key-d", "key-b"]);
    assert.deepEqual(ledger.pending(), [queue[3], queue[1]], "pending returns the original queue entries");

    // Reloading and recording a restart must not change pending order either.
    const reloaded = new Ledger(file);
    reloaded.noteRestart();
    assert.deepEqual(reloaded.pending().map((f) => f.key), ["key-d", "key-b"]);
    assert.equal(reloaded.status("key-c"), "skipped");
  });

  test("FINAL_STATUSES includes reverted and removes each final status from pending()", () => {
    assert.ok(FINAL_STATUSES instanceof Set);
    assert.ok(FINAL_STATUSES.has("reverted"), "reverted is terminal");
    assert.deepEqual([...FINAL_STATUSES].sort(), ["failed", "pr_opened", "reverted", "skipped"]);
    assert.equal(FINAL_STATUSES.has("pinning"), false);
    assert.equal(FINAL_STATUSES.has("ranked"), false);

    const queue = makeQueue();
    for (const status of ["pr_opened", "reverted", "skipped", "failed"]) {
      const local = new Ledger(join(tmp, `${status}.json`));
      local.start(queue);
      local.update("key-a", { status });
      assert.equal(local.pending().some((f) => f.key === "key-a"), false, `${status} is excluded from pending()`);
      assert.equal(local.pending().length, queue.length - 1);
    }

    ledger.start(queue);
    ledger.update("key-a", { status: "reverted" });
    assert.deepEqual(ledger.pending().map((f) => f.key), ["key-b", "key-c", "key-d", "key-e"]);
    // A non-final status (e.g. a step in progress) is still pending.
    ledger.update("key-b", { status: "refactoring" });
    assert.ok(ledger.pending().some((f) => f.key === "key-b"));
  });

  test("noteRestart() increments and persists the counter without disturbing findings", () => {
    const queue = makeQueue();
    ledger.start(queue);
    ledger.update("key-a", { status: "pr_opened" });

    ledger.noteRestart();
    assert.equal(ledger.data.restarts, 1);
    ledger.noteRestart();
    assert.equal(ledger.data.restarts, 2);

    const reloaded = new Ledger(file);
    assert.equal(reloaded.data.restarts, 2);
    assert.equal(reloaded.shiftId, ledger.shiftId);
    assert.equal(reloaded.status("key-a"), "pr_opened");
    assert.deepEqual(reloaded.queue, queue);
  });

  test("finish() records finishedAt and the whole ledger round-trips through a new Ledger(file)", () => {
    const queue = makeQueue();
    ledger.start(queue, { mode: "stub", target: "/tmp/target", sonarProject: "proj" });
    ledger.update("key-a", { status: "pinned", lastStep: "check_pins" });
    ledger.update("key-b", { status: "reverted", reason: "pins flaky" });
    ledger.update("key-c", { status: "pr_opened", result: { url: "https://example.test/pr/3", draft: true } });
    ledger.noteRestart();
    ledger.finish();

    assert.match(ledger.data.finishedAt, ISO);
    assert.ok(Date.parse(ledger.data.finishedAt) >= Date.parse(ledger.data.startedAt));
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ledger.data);

    const reloaded = new Ledger(file);
    assert.equal(reloaded.exists, true);
    assert.deepEqual(reloaded.data, ledger.data);
    assert.equal(reloaded.shiftId, ledger.shiftId);
    assert.equal(reloaded.data.finishedAt, ledger.data.finishedAt);
    assert.equal(reloaded.data.restarts, 1);
    assert.equal(reloaded.data.mode, "stub");
    assert.equal(reloaded.status("key-a"), "pinned");
    assert.equal(reloaded.status("key-b"), "reverted");
    assert.equal(reloaded.status("key-c"), "pr_opened");
    assert.equal(reloaded.status("key-d"), "ranked");
    assert.deepEqual(reloaded.data.findings["key-c"].result, { url: "https://example.test/pr/3", draft: true });
    assert.deepEqual(reloaded.data.findings["key-a"].lastStep, "check_pins");
  });
});

describe("store helpers", () => {
  let tmp;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "nit-store-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test("writeJsonAtomic creates parent dirs, writes pretty JSON with trailing newline, leaves no temp files", () => {
    const target = join(tmp, "deep", "nested", "data.json");
    const value = { b: 2, a: [1, "two", null], nested: { ok: true } };

    writeJsonAtomic(target, value);

    const raw = readFileSync(target, "utf8");
    assert.equal(raw, `${JSON.stringify(value, null, 2)}\n`);
    assert.deepEqual(JSON.parse(raw), value);
    assert.deepEqual(readdirSync(join(tmp, "deep", "nested")), ["data.json"], "no .tmp files left behind");
  });

  test("writeJsonAtomic overwrites an existing file in place and supports non-object values", () => {
    const target = join(tmp, "data.json");
    writeJsonAtomic(target, { version: 1, items: ["old"] });
    writeJsonAtomic(target, { version: 2, items: ["new"] });
    assert.deepEqual(readJson(target), { version: 2, items: ["new"] });
    assert.deepEqual(readdirSync(tmp), ["data.json"]);

    writeJsonAtomic(target, [1, 2, 3]);
    assert.deepEqual(readJson(target), [1, 2, 3]);
    writeJsonAtomic(target, null);
    assert.equal(readJson(target, "fallback"), null, "an existing file containing null is returned as null, not the fallback");
  });

  test("readJson returns the fallback when the file is missing and parses it when present", () => {
    const missing = join(tmp, "nope", "missing.json");
    assert.equal(readJson(missing), null);
    const fallback = { default: true };
    assert.equal(readJson(missing, fallback), fallback);
    assert.equal(readJson(missing, []).length, 0);

    const file = join(tmp, "present.json");
    writeFileSync(file, JSON.stringify({ a: 1, b: [true, null] }));
    assert.deepEqual(readJson(file, fallback), { a: 1, b: [true, null] });

    const falsy = join(tmp, "falsy.json");
    writeFileSync(falsy, "false");
    assert.equal(readJson(falsy, true), false, "falsy JSON content is not replaced by the fallback");
  });

  test("readJsonLines returns [] for missing or empty files and parses JSONL skipping blank lines", () => {
    assert.deepEqual(readJsonLines(join(tmp, "missing.jsonl")), []);

    const empty = join(tmp, "empty.jsonl");
    writeFileSync(empty, "");
    assert.deepEqual(readJsonLines(empty), []);

    const file = join(tmp, "events.jsonl");
    const entries = [
      { ts: "2026-01-01T00:00:00.000Z", event: "shift.started", total: 6 },
      { ts: "2026-01-01T00:00:01.000Z", event: "step.done", nested: { key: "a", n: [1, 2] } },
      { ts: "2026-01-01T00:00:02.000Z", event: "shift.finished", ok: true }
    ];
    writeFileSync(file, `${JSON.stringify(entries[0])}\n\n${JSON.stringify(entries[1])}\n${JSON.stringify(entries[2])}\n`);
    assert.deepEqual(readJsonLines(file), entries);
  });

  test("appendJsonLine creates dirs and appends lines that readJsonLines round-trips", () => {
    const file = join(tmp, "new", "dir", "events.jsonl");
    appendJsonLine(file, { n: 1, event: "start" });
    appendJsonLine(file, { n: 2, event: "end" });
    appendJsonLine(file, { n: 3, event: "end" });

    assert.equal(readFileSync(file, "utf8"), '{"n":1,"event":"start"}\n{"n":2,"event":"end"}\n{"n":3,"event":"end"}\n');
    assert.deepEqual(readJsonLines(file), [
      { n: 1, event: "start" },
      { n: 2, event: "end" },
      { n: 3, event: "end" }
    ]);
  });
});
