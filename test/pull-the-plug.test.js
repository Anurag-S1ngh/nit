import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readJson, readJsonLines } from "../src/store.js";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = join(PROJECT_ROOT, "test/fixtures/findings.json");
const TOOL_NAMES = ["pin_behaviour", "check_pins", "refactor", "verify_refactor", "sonar_check", "open_pr"];

function spawnShift(env) {
  const child = spawn(process.execPath, ["src/shift.js"], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (output += chunk));
  const done = new Promise((resolveDone, rejectDone) => {
    child.once("error", rejectDone);
    child.once("close", (code, signal) => resolveDone({ code, signal, output }));
  });
  return { child, done };
}

/** Tolerant read: a line may still be mid-append while the first shift is alive. */
function readEffects(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const effects = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      effects.push(JSON.parse(line));
    } catch {
      // partial trailing line; ignore and poll again
    }
  }
  return effects;
}

async function waitForInFlight(child, done, effectsFile, { minEnds = 8, timeoutMs = 45_000 } = {}) {
  let settled = null;
  done.then(
    (result) => (settled = result),
    () => {}
  );
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (settled) {
      throw new Error(`shift exited before it could be killed (code=${settled.code}, signal=${settled.signal}):\n${settled.output}`);
    }
    const effects = readEffects(effectsFile);
    const endCount = effects.filter((effect) => effect.phase === "end").length;
    const latest = effects.at(-1);
    if (endCount >= minEnds && latest?.phase === "start") return { effects, endCount };
    await sleep(15);
  }
  throw new Error("timed out waiting for a step to be in flight");
}

test(
  "SIGKILL mid-step: restart resumes, every effect ends exactly once, then a finished shift starts a new shift",
  { timeout: 120_000 },
  async (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "nit-pull-the-plug-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const stateDir = join(tmp, "state");
    const runsDir = join(tmp, "runs");
    const effectsFile = join(stateDir, "effects.jsonl");
    const ledgerFile = join(stateDir, "ledger.json");
    const fixture = JSON.parse(readFileSync(FIXTURE, "utf8"));

    const env = {
      NIT_MODE: "stub",
      NIT_FINDINGS_FILE: "test/fixtures/findings.json",
      NIT_STUB_STEP_MS: "300",
      NIT_STATE_DIR: stateDir,
      NIT_RUNS_DIR: runsDir,
      NIT_MAX_FINDINGS: "0"
    };

    // 1. First shift: wait until >= 8 ends and the latest effect is a start, then pull the plug.
    const first = spawnShift(env);
    const { effects: preKill, endCount: endsBefore } = await waitForInFlight(first.child, first.done, effectsFile);
    assert.ok(first.child.kill("SIGKILL"), "SIGKILL should be delivered to the first shift");
    const firstExit = await first.done;
    assert.equal(firstExit.code, null, `killed shift should have no exit code:\n${firstExit.output}`);
    assert.equal(firstExit.signal, "SIGKILL");
    assert.ok(endsBefore >= 8 && endsBefore < 36, `expected partial progress before the kill, saw ${endsBefore} ends`);
    assert.equal(preKill.at(-1).phase, "start", "the killed step was in flight");

    // 2. Second shift: same state, resumes and finishes the whole shift.
    const second = spawnShift(env);
    const secondExit = await second.done;
    assert.equal(secondExit.code, 0, `resumed shift exited with ${secondExit.code}\n${secondExit.output}`);

    const ledger = readJson(ledgerFile);
    assert.ok(ledger, "ledger.json exists");
    assert.match(ledger.shiftId, /^shift-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/);
    assert.equal(ledger.restarts, 1, "restart was counted once");
    assert.ok(ledger.finishedAt, "shift recorded finishedAt");
    assert.equal(ledger.queue.length, fixture.length);
    const entries = Object.entries(ledger.findings);
    assert.equal(entries.length, fixture.length);
    for (const finding of fixture) {
      assert.equal(ledger.findings[finding.key]?.status, "pr_opened", `finding ${finding.key} should be pr_opened`);
    }
    for (const [key, entry] of entries) {
      assert.equal(entry.status, "pr_opened", `ledger finding ${key} should be pr_opened`);
    }

    // Effects across both runs: exactly one end per (tool, key); at most one pair restarted once.
    const effects = readJsonLines(effectsFile);
    for (const effect of effects) {
      assert.ok(effect.phase === "start" || effect.phase === "end", `unexpected phase ${effect.phase}`);
      assert.ok(effect.tool && effect.key, "effect carries tool and key");
      assert.ok(effect.ts && Number.isInteger(effect.pid), "effect carries ts and pid");
    }
    const pairs = new Map();
    effects.forEach((effect, index) => {
      const id = `${effect.tool}\u0000${effect.key}`;
      if (!pairs.has(id)) pairs.set(id, { tool: effect.tool, key: effect.key, starts: [], ends: [] });
      pairs.get(id)[effect.phase === "start" ? "starts" : "ends"].push(index);
    });
    assert.equal(effects.filter((effect) => effect.phase === "end").length, 36, "36 ends across 6 targets x 6 tools");
    assert.equal(pairs.size, 36, "all 36 (tool, key) pairs were exercised");
    for (const finding of fixture) {
      for (const toolName of TOOL_NAMES) {
        const pair = pairs.get(`${toolName}\u0000${finding.key}`);
        assert.ok(pair, `missing effects for ${toolName} on ${finding.key}`);
        assert.equal(pair.ends.length, 1, `${toolName} ${finding.key} should have exactly one end, saw ${pair.ends.length}`);
        assert.ok(
          pair.starts.length === 1 || pair.starts.length === 2,
          `${toolName} ${finding.key} should have 1 or 2 starts, saw ${pair.starts.length}`
        );
        assert.ok(pair.starts.at(-1) < pair.ends[0], `${toolName} ${finding.key}: the end must follow its last start`);
        if (pair.starts.length === 2) {
          assert.ok(pair.starts[0] < pair.starts[1] && pair.starts[1] < pair.ends[0], "restarted step starts, starts again, then ends");
        }
      }
    }
    const restarted = [...pairs.values()].filter((pair) => pair.starts.length === 2);
    assert.ok(restarted.length <= 1, `at most one in-flight (tool, key) may have two starts, saw ${restarted.length}`);

    // open_pr effects carry the branch's idempotency key.
    const openPrEffects = effects.filter((effect) => effect.tool === "open_pr");
    assert.ok(openPrEffects.length >= 12, "open_pr start/end for every finding");
    for (const effect of openPrEffects) {
      assert.equal(effect.idempotencyKey, `nit/${effect.key}`);
    }
    assert.deepEqual([...new Set(openPrEffects.map((effect) => effect.key))].sort(), fixture.map((f) => f.key).sort());

    // Run log: one file for this shift, with the resumed event naming the finding position.
    const runFiles = () => readdirSync(runsDir).filter((name) => name.endsWith(".jsonl"));
    assert.deepEqual(runFiles(), [`${ledger.shiftId}.jsonl`]);
    const runLog = readJsonLines(join(runsDir, `${ledger.shiftId}.jsonl`));
    assert.equal(runLog[0].event, "shift.started");
    const resumed = runLog.filter((entry) => entry.event === "shift.resumed");
    assert.equal(resumed.length, 1, "exactly one shift.resumed event");
    assert.match(resumed[0].message, /Resumed at target \d+\/6/);
    assert.equal(resumed[0].restarts, 1);
    assert.equal(resumed[0].total, fixture.length);
    assert.equal(runLog.at(-2).event, "shift.finished");
    assert.equal(runLog.at(-1).event, "report.written", "the Scribe writes the morning report last");
    assert.equal(runLog.at(-2).restarts, 1);

    // 3. Third shift after a finished shift starts a brand new shift (new shiftId, no restart).
    const previousShiftId = ledger.shiftId;
    const third = spawnShift(env);
    const thirdExit = await third.done;
    assert.equal(thirdExit.code, 0, `fresh shift exited with ${thirdExit.code}\n${thirdExit.output}`);

    const freshLedger = readJson(ledgerFile);
    assert.notEqual(freshLedger.shiftId, previousShiftId, "a finished ledger leads to a new shiftId");
    assert.match(freshLedger.shiftId, /^shift-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/);
    assert.equal(freshLedger.restarts, 0, "fresh shift has no restarts");
    assert.ok(freshLedger.finishedAt, "fresh shift finished");
    for (const finding of fixture) {
      assert.equal(freshLedger.findings[finding.key]?.status, "pr_opened");
    }

    const filesAfter = runFiles();
    assert.equal(filesAfter.length, 2, "old and new shift each have their own run log");
    assert.ok(filesAfter.includes(`${previousShiftId}.jsonl`));
    assert.ok(filesAfter.includes(`${freshLedger.shiftId}.jsonl`));
    const freshLog = readJsonLines(join(runsDir, `${freshLedger.shiftId}.jsonl`));
    assert.equal(freshLog[0].event, "shift.started");
    assert.equal(freshLog.some((entry) => entry.event === "shift.resumed"), false);
    assert.equal(freshLog.at(-2).event, "shift.finished");
    // The new shift must really do the work: its checkpoints and journal are its own, not the old shift's.
    const freshEnds = readJsonLines(effectsFile).filter((e) => e.phase === "end" && e.ts >= freshLedger.startedAt);
    assert.equal(freshEnds.length, fixture.length * TOOL_NAMES.length, "every target's steps must run again in the new shift");
  }
);
