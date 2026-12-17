# Nit

Nit is a small crew of AI agents that works a night shift on a boring developer chore: *safely refactoring the most complex functions* that SonarQube flags with rule S3776 (cognitive complexity too high), without changing behaviour. It works on a target codebase (currently a fork of svgo, SonarQube project `Anurag-S1ngh_svgo`). Triage ranks the findings — moderately complex functions first; very large ones (complexity above 80) and float-sensitive files (`convertPathData`, `_path.js`, `applyTransforms`) sink to the bottom. Pinner uses Tirion to write characterization tests that pin the function's current behaviour as-is. Verifier checks those pins pass 3× on unchanged code, and after Surgeon uses Tirion to refactor only the target function, Verifier requires the pins and the full suite to pass 3×, complexity to drop, coverage not to go down, no new issues, and the quality gate to be green — otherwise the change is reverted. Scribe (coming next) writes the morning report. Every step is checkpointed, so a shift can be killed mid-run and resumed where it stopped.

Status: **Phase 1.** The pipeline runs end to end with stubbed side effects (`NIT_MODE=stub`). Triage already queries SonarQube for real (or reads a local findings file); the Pinner, Verifier, and Surgeon tools only record a stub effect and wait. Live Tirion, GitHub, SonarQube re-checks, and test-runner actions come next.

## How it works

```
Triage ──▶ ranked queue in ledger ──▶ per finding: Pinner ──▶ Verifier ──▶ Surgeon ──▶ Verifier ──▶ draft PR
                                                     (pin)     (check_pins) (refactor)  (verify)    (open_pr)
                                                                                                      │
                                                 Scribe (morning report, coming next) ◀───────────────┘
```

- **Triage** pulls open SonarQube issues for the S3776 rules and scores them by complexity, pushing functions with complexity above 80 to the back (still queued, but last) and subtracting a penalty for float-sensitive files, tagging each with reasons (`very large`, `float-sensitive`). Ties sort by file then line.
- **Pinner** runs `pin_behaviour`: Tirion writes characterization tests that capture the target function's current behaviour, edge cases included — "as-is", not "correct". Work happens on branch `nit/<key>`.
- **Verifier** runs `check_pins` (the pinned tests pass three times on the unchanged code, so they are stable and real), and later `verify_refactor` (pinned tests and the full suite pass 3×; SonarQube shows complexity down, coverage not down, no new issues, gate green; otherwise the change is reverted) and `open_pr` (draft PR, reusing an existing one for the branch).
- **Surgeon** runs `refactor`: Tirion refactors only the target function to cut its cognitive complexity; the pinned tests are read-only.
- **Scribe** is not built yet: coming next.

Each finding is its own Omega `AgentWorkflowRunner` workflow (`src/workflow.js`): Pinner → Verifier → Surgeon → Verifier → draft PR, one step per superstep. Every tool is idempotent (work happens on `nit/<key>`, reset before each attempt), so a step that was in flight when the process died can safely run again.

- **Ledger** (`.state/ledger.json`): the ranked queue, each finding's status, and the restart count. It decides what is still pending, so finished work never repeats.
- **Checkpoints** (`.state/shifts/<shiftId>/checkpoints/<finding>.json`): written atomically after every superstep, before the next step can run. A restart resumes the workflow from the saved checkpoint.
- **Durable tool journal** (`.state/shifts/<shiftId>/journal/<finding>.json`): Omega's file-backed journal records completed tool calls, so a resume replays their result instead of calling the tool (Tirion, GitHub, SonarQube) a second time.
- **Run log** (`runs/<shiftId>.jsonl`): timestamped events for the shift (`shift.started`, `triage.ranked`, `shift.resumed`, `step.done`, `finding.done`, …).

## Run it

Requires Node >= 22.18.

```bash
npm install
npm run start:stub
```

`start:stub` sets `NIT_MODE=stub`. Note that Triage still calls SonarQube in stub mode, so it needs a token — or point it at a local findings file:

```bash
export SONAR_TOKEN=...                          # or put it in ~/.sonar-token
export NIT_FINDINGS_FILE=test/fixtures/findings.json
export NIT_MAX_FINDINGS=3
npm run start:stub
```

Environment variables are read from the process environment; nothing loads `.env` automatically. See `.env.example` for every variable and its default.

Run the tests:

```bash
npm test
```

## Pull the plug

Prove the shift survives a hard kill:

1. Start a shift: `npm run start:stub` (stub steps take 1.5s each by default, so there is time to kill one mid-step).
2. While it is running, kill it: `kill -9 <pid>`, or just close the terminal.
3. Start it again: `npm run start:stub`.
4. Look for `shift.resumed` in the shift's log under `runs/`:

   ```bash
   grep shift.resumed runs/*.jsonl
   ```

The resumed line reports the restart count, how many findings were done, and the finding and step it picked up at. Completed tool calls are not repeated; a step that was killed before its journal entry was recorded runs again, which is safe because every tool is idempotent.

## Configuration

All variables are read in `src/config.js`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `NIT_MODE` | `stub` | `stub` fakes every tool side effect (Phase 1); `live` is reserved for real Tirion, test runner, SonarQube, and GitHub actions. |
| `NIT_TARGET_DIR` | `../targets/svgo` | Target codebase the shift works on (resolved relative to the project root). |
| `NIT_STATE_DIR` | `.state` | Directory for the ledger, checkpoints, journal, and effects log (resolved relative to the project root). |
| `NIT_RUNS_DIR` | `runs` | Directory for per-shift JSONL run logs (resolved relative to the project root). |
| `SONAR_URL` | `https://sonarcloud.io` | SonarQube Cloud base URL. |
| `SONAR_ORGANIZATION` | `anurag-s1ngh` | SonarQube Cloud organization key. |
| `SONAR_PROJECT` | `Anurag-S1ngh_svgo` | SonarQube project key. |
| `SONAR_TOKEN` | `""` | SonarQube token. If unset or empty, `~/.sonar-token` is read when present. |
| `NIT_RULES` | `javascript:S3776,typescript:S3776` | Comma-separated SonarQube rule keys Triage queries. |
| `NIT_FINDINGS_FILE` | unset (`null`) | Optional JSON file of already-ranked findings; used instead of asking SonarQube (resolved relative to the current directory). |
| `NIT_MAX_FINDINGS` | `0` | Cap on findings per shift; `0` means no cap. Non-negative integer. |
| `NIT_STUB_STEP_MS` | `1500` | Simulated duration of each stubbed tool step in milliseconds, so a stub run can be killed mid-step. Non-negative integer. |

## State on disk

| Path | What it holds |
| --- | --- |
| `.state/ledger.json` | Shift id, timestamps, restart count, the ranked queue, and per-finding status (`ranked` → `pinning` → `pinning_done` → `pinned` → `refactored` → `verified` → `pr_opened`, or `failed`). Written atomically. |
| `.state/shifts/<shiftId>/checkpoints/<finding>.json` | Latest Omega workflow checkpoint for one finding: completed nodes, next node, state. Written atomically before the next step runs. |
| `.state/shifts/<shiftId>/journal/<finding>.json` | Omega's durable tool journal for one finding, so completed tool calls are replayed rather than repeated after a crash. |
| `.state/effects.jsonl` | Append-only log of stubbed side effects (one line per start/end, with pid, agent, tool, key). Proves no completed effect repeats. |
| `runs/<shiftId>.jsonl` | Append-only shift event log: `shift.started`, `triage.ranked`, `finding.started`/`finding.resumed`, `step.done`, `finding.done`/`finding.failed`, `shift.resumed`, `shift.finished`. |

`.state/` is gitignored; `runs/` logs are committed.

## Guardrails

Planned for live mode (the stubs already return values shaped for these checks):

- Draft PRs only; Nit never merges.
- The diff is limited to the target finding's file.
- Pinned tests are read-only during the refactor, and they capture current behaviour "as-is", not "correct".
- Pins must pass 3× on unchanged code, and pins plus the full suite must pass 3× after the refactor.
- SonarQube complexity must drop, coverage must not go down, there must be no new issues, and the quality gate must be green — otherwise the change is reverted.
- No skipped or deleted tests.
- `open_pr` is idempotent per branch (`nit/<key>`), so a retry reuses an existing open PR.
- Max 2 retries per finding, then revert.
- Cost caps.
- "Reverted" and "needs human" are valid outcomes.

## Built with

- [Tirion](https://github.com/SonarSource/tirion) — Sonar's coding agent, used by Pinner to write characterization tests and by Surgeon to refactor the target function (live integration coming next).
- [Omega](https://github.com/future-agi/omega) (`@future-agi/omega-core`) — Future AGI's agent framework; runs each finding's workflow with checkpoints and the durable tool journal.
- [SonarQube Cloud](https://sonarcloud.io) — finds the S3776 complexity issues and re-checks the refactor.
