# Nit

**Overnight agents that untangle complex code without changing what it does.**

Every codebase has a few functions nobody wants to touch: 80 lines, six levels of nesting, a SonarQube "Cognitive Complexity 86 (15 allowed)" warning that has been there for years. Refactoring them is valuable and dangerous — the risk is not the new code, it's silently changing behaviour.

Nit works a night shift on exactly that. For each complex function it **pins** today's behaviour first with characterization tests, then **refactors** with those pins read-only, then **proves** the result: full test suite three times, lint, format, typecheck, and SonarQube — the complexity finding must be gone, no new issue may appear (including in the helpers it extracted), and the quality gate must be green. Only then does it open a **draft** PR. If no refactor passes, it rolls the branch back to the pinned state and says why. It runs unattended for hours and survives being killed at any moment.

Target in this repo: a fork of [svgo](https://github.com/svg/svgo) — [`Anurag-S1ngh/svgo`](https://github.com/Anurag-S1ngh/svgo) (40 SonarQube S3776 findings in `lib/` and `plugins/`).

## Results

![Nit night shift](runs/badge.svg)

One unattended **6h 30m** shift (17 Dec 18:38 → 18 Dec 01:08 UTC), started and left alone — no restarts needed:

| | |
| --- | --- |
| Functions refactored | **39 of 40** (0 skipped, 0 failed, 1 reverted) |
| Draft PRs | **39** on [`Anurag-S1ngh/svgo`](https://github.com/Anurag-S1ngh/svgo/pulls?q=is%3Apr+is%3Aopen+is%3Adraft) — each with the complexity finding gone, 0 new issues, the full suite ×3 including the pins, eslint/prettier/tsc and the quality gate passing |
| Reverted | 1 — `plugins/convertPathData.js:230` — rolled back to its accepted pins after 3 attempts (the last changed 1,690 lines, over the 500-line diff cap) |
| Estimated cost | **$19.02** (cap $60) |
| Patrol | every 30 min once the queue was done; 0 new targets |
| Run log | [`runs/shift-2026-12-17T18-38-44-378Z-c9d04749.jsonl`](runs/shift-2026-12-17T18-38-44-378Z-c9d04749.jsonl) · [morning report](runs/shift-2026-12-17T18-38-44-378Z-c9d04749.report.md) · [HTML](runs/shift-2026-12-17T18-38-44-378Z-c9d04749.report.html) |

The shift's queue was the 12 targets still without a PR from the earlier test shift (the 11 it had not reached and the 1 wrongly reverted by a bug fixed in `7818bc5`). It then stayed on patrol; patrol found the 28 targets that already had open PRs (SonarQube still reports them on `main`, because nothing is merged) and re-ran them, which is why the report lists 39 PRs. Patrol now skips targets that already have an open draft PR.

An earlier **2h 23m** test shift is also in `runs/` (`shift-2026-12-17T16-15-14-797Z-49033b88.*`): it opened 28 PRs, survived **2 real `kill -9`s** — each time the supervisor restarted the process and the shift resumed mid-step from the checkpointed workflow — and was stopped by the operator before the queue was finished.

## The crew

```mermaid
flowchart LR
  SQ[(SonarQube Cloud)] -->|S3776 Cognitive Complexity| Triage
  Triage -->|ranked queue| L[(Ledger)]
  L --> Pinner
  subgraph "One Omega workflow per attempt (checkpointed after every step)"
    Pinner["Pinner<br/>pin_behaviour<br/>(Tirion writes as-is tests)"] --> CP["Verifier<br/>check_pins<br/>(3× on unchanged code, lint, tsc)"]
    CP --> Surgeon["Surgeon<br/>refactor<br/>(Tirion, pins read-only)"]
    Surgeon --> V["Verifier<br/>verify_refactor<br/>(guard · suite ×3 · eslint · prettier · tsc)"]
    V --> S["Verifier<br/>sonar_check<br/>(finding gone · nothing new · gate green)"]
    S --> PR["Verifier<br/>open_pr<br/>(draft only)"]
  end
  CP -. rejected .-> Pinner
  V -. rejected: feedback .-> Surgeon
  S -. rejected: feedback .-> Surgeon
  PR --> L
  L --> Scribe["Scribe<br/>morning report"]
```

| Agent | What it does |
| --- | --- |
| **Triage** | Pulls S3776 findings from SonarQube and ranks them: moderately complex functions first (a night's refactor must be provable); very large ones and float-sensitive files (path math) sink to the bottom. |
| **Pinner** | Tirion writes 10–25 characterization tests in `test/nit/<key>.pin.test.js` that assert today's *exact* output — even where it looks wrong ("as-is: …"). Only the pin file may change. Committed on its own. |
| **Verifier** | Accepts pins only if they pass three runs in a row on the unchanged code and pass eslint, prettier and tsc. Judges every refactor (below). Rejections go back to the Pinner or the Surgeon *in the same Tirion session* (`--resume`), up to 3 attempts. |
| **Surgeon** | Tirion refactors the one function so it — and every helper it creates — is at Cognitive Complexity ≤ 15, behaving identically: same output, mutations, side-effect order, exceptions. It may report **needs-human** instead. |
| **Scribe** | Morning report from the ledger (markdown + one-page HTML, optional webhook). Claude Haiku via Tirion writes only the summary and names the hairiest function untangled. |

### The Verifier's checks on a refactor

1. **Diff guard** against the pin commit: only the target file may change — the pins are read-only; no `NOSONAR`/`eslint-disable`/`@ts-ignore`; no deny-listed paths; diff ≤ 500 lines.
2. **Behaviour** — the full suite *including the pins* passes three runs in a row (the first with coverage). A failure that also happens on the untouched base is reported as pre-existing, not blamed on the refactor.
3. **Static checks** — eslint and prettier on the file, the project's `tsc`.
4. **SonarQube, two analyses in parallel:** `nit/<key>` (long-lived) is diffed against a baseline analysis of the base commit made in the same environment — the complexity finding must be gone and **no new issue** may appear (an extracted helper that is itself too complex counts); `nit-gate/<key>` (short-lived) gets the real **"Sonar way" quality gate** on the change, with coverage from the suite.
5. **Draft PR** on the fork, never upstream, looked up by branch first. The PR body explains how behaviour was protected.

If the Surgeon can't get a refactor through in 3 attempts, the branch is **reset to the pinned state** and the target is reported as `reverted`, with the reasons.

## Crash-safe by construction

Nit uses [Omega](https://github.com/future-agi/omega) as a library. Each attempt at a target is one `AgentWorkflowRunner` workflow made only of tool steps:

- **Checkpoint after every step**, written atomically from Omega's `onEvent` hook before the next step may start.
- **Durable tool journal** (`FileOmegaDurableTaskJournalStore`): completed tool calls are replayed on resume, never re-executed.
- **Idempotent tools**: the worktree is reset to a recorded commit (base, accepted pins, or the previous attempt) before work; accepted pins are never rewritten; PRs are found by branch.
- **Ledger** as the single source of truth (queue, status, attempts, pin and refactor commits, costs, rejections, results), written atomically; per-shift checkpoints and journals under `.state/shifts/<shiftId>/`.
- **Supervisor** `scripts/night-shift.sh` restarts a dead shift; it resumes from the ledger.

`kill -9` it at any point and start it again: the run log shows `shift.resumed … Resumed at target 12/40 (…), attempt 2, step=verify`, and nothing finished runs again.

## Budgets and honesty

- **Draft PRs only. Nit never merges.**
- Max 3 attempts per target, per-target and per-shift spend caps (estimated), a hard wall-clock limit; whatever is left when a budget runs out is reported as `skipped` with the reason.
- Rate limits back off (1 → 30 min); transient GitHub/scanner errors are retried inside the step.
- `needs-human` and `reverted` are honest outcomes, not failures to hide.
- Secrets are redacted from the console and the committed run log.
- When the queue is done before the shift ends (`NIT_DUTY_HOURS`), the crew patrols SonarQube every 30 minutes; idle patrols are logged as such.

## Run it

Requires Node ≥ 22.18, [Tirion](https://github.com/SonarSource/tirion) (logged in), `gh` (logged in), a SonarQube Cloud token, and the target next to this repo:

```bash
git clone https://github.com/Anurag-S1ngh/svgo ../targets/svgo
cd ../targets/svgo && pnpm install
pnpm add -D @vitest/coverage-v8@4.1.10 && git checkout -- package.json pnpm-lock.yaml   # local only: coverage for the gate
cd - && npm install
echo "<sonar token>" > ~/.sonar-token && chmod 600 ~/.sonar-token
```

One-time SonarQube setup for the target project: make `nit/*` branches long-lived (`sonar.branch.longLivedBranches.regex=(branch|release)-.*|nit/.*`).

```bash
npm test                   # 136 tests: guard, SonarQube diff, retries/revert, pull-the-plug, evidence, controls, doctor, plan, audit, report, packets, demo, watchdog, webhooks…
npm run start:stub         # whole pipeline with fake side effects
npm run demo                # 60-second offline demo: stub shift → audit + seal → report; artifacts in .demo/ (no keys/network)
npm run demo:crash          # same, but kill -9 mid-step, restart from the checkpoint, resume and audit
npm run doctor              # preflight the live setup before spending anything
NIT_MAX_FINDINGS=2 npm run start:live        # two real refactors
NIT_DUTY_HOURS=6.5 npm run night-shift       # the real thing, supervised
```

## Operate & verify

Every attempt that passes the Gatekeeper also records its evidence in the ledger: the guarded refactor diff (capped, with truncation noted), diffstat, changed files, line coverage parsed from vitest's lcov report and the accepted pin cases (plus the SonarQube verdict and commits). New reports show the diff inside each PR's proof drawer.

```bash
npm run doctor              # preflight: Node, budgets, Tirion, gh + fork, SonarQube token/API/long-lived branches, target, worktrees, state lock, npx, webhook
NIT_MODE=live npm run plan            # read-only queue: ranked targets, skips branches with an open PR, estimates spend from the last ledger
NIT_MODE=live npm run plan -- --write    # also writes runs/plan.md (add --json for machines)
npm run audit               # verify a shift: log ↔ ledger ↔ report fingerprint/cards ↔ GitHub drafts ↔ SonarQube branches & gates
npm run audit -- shift-2026-12-17T16-15-14-797Z-49033b88   # archived shift (log-only ledger check)
npm run audit -- --offline  # skip GitHub/SonarQube
npm run audit -- --all      # audit every committed shift in runs/ (summary table; exit 1 if any fails)
npm run audit -- --write    # save runs/<shiftId>.audit.json, stamp the report footer seal; with --all: every shift (then `npm run index` for the history pills)
npm run cost                # spend breakdown: cap use, per PR, outcomes, attempts, strategies, top targets (--json)
npm run report              # regenerate the current report from ledger + log (deterministic: no model call, no webhook; old seal removed → re-run audit --write + index)
npm run packet -- <key>     # reviewer-ready markdown packet for one opened PR (strategy, proof, SonarQube delta, coverage, captured diff, checklist)
npm run packet -- --all --write   # write runs/<shiftId>.review-packets.md for every opened PR (--json for machines)
npm run retry -- <key...>   # retry failed/skipped/reverted targets (also --failed | --skipped | --reverted, --key k1,k2); --attempts N --max-lines N --budget USD --strategy slug --note text; one restart for all selected keys
npm run retry -- <key> --strategy extract-helpers   # pass a short lowercase slug to the Surgeon as operator guidance for the retry
npm run cancel -- <key...>  # park unfinished targets as operator-skipped (--reason text); no PR, resumable
npm run live                # browser dashboard: SSE live updates + Pause/Unpause/Stop + per-item Skip/Retry buttons (POST /api/control)
npm run watchdog            # sidecar: sets PAUSE + alerts if no shift event for NIT_WATCHDOG_STALL_MIN (45) min; --once / --json for cron
npm run gc                  # prune leftover worktrees, scanner/coverage/PR caches, finished-shift checkpoints, stale lock (--dry-run lists only)
npm run status              # progress, spend, current target, pause/stop flags (--json)
npm run pause               # hold before the next target/attempt (in-place; resumable)
npm run unpause             # release the hold
npm run stop                # graceful stop: finishes the in-flight attempt, writes the report, exits 0; the shift stays resumable
npm run live                # browser dashboard: SSE live updates + localhost-only Pause/Unpause/Stop buttons (POST /api/control)
```

- **Lock**: `.state/shift.pid` names the live process; a second shift on the same state dir refuses to start, and a stale lock left by `kill -9` is ignored and replaced.
- **Graceful stop vs kill -9**: `npm run stop` (or `SIGTERM`/`SIGINT`) stops before the next attempt, records `stoppedReason`, writes the report with the unfinished targets still listed and leaves the ledger resumable — `npm run start` / `npm run night-shift` picks up where it stopped. `kill -9` still works: the supervisor restarts and resumes from checkpoints.
- **Verified seal**: `npm run audit -- --write` writes `runs/<shiftId>.audit.json` (schema, log SHA-256, verdict, checks, timestamp) and stamps the verdict into the report footer (`✓ Audited · PASS — … · attestation`); `runs/index.html` shows an `audited ✓` pill per shift and links the JSON. Re-auditing replaces the seal; a failure stamps `✗ Audit failed` in coral.
- **Demo & crash harness**: `npm run demo` runs an isolated stub shift under `.demo/night`, audits offline, seals the report and builds the history index; `npm run demo:crash` kills the shift with `SIGKILL` after its first checkpoint, restarts it, resumes and audits (`.demo/crash`). Both are offline, need no API keys, and never touch the real `.state/` or `runs/`.
- **Report regeneration**: `npm run report` rebuilds the current shift's HTML + Markdown from the ledger and run log with the deterministic renderer only (no model call, no webhook delivery). The run log is untouched; the old attestation is removed and the report starts with the unsealed placeholder, so re-run `npm run audit -- --write` and `npm run index` afterwards.
- **Review packets**: `npm run packet -- <key>` prints a reviewer-ready markdown brief for one opened PR; `--all --write` writes one indexed file for the whole shift. Packets are built only from ledger facts: strategy/summary, proof test run counts, SonarQube delta and gate, coverage, captured diff (with truncation noted), rejection history, a tailored reviewer checklist and the local re-run command. Legacy ledgers without captured evidence still render (with a GitHub pointer).
- **Retry selectors & strategy**: `retry` accepts `<key...>`, `--key k1,k2`, `--failed`, `--skipped` or `--reverted`; all selected keys are requeued (history kept) and resumed in one shift restart. `--strategy` passes a short lowercase slug to the Surgeon as operator guidance for that retry and records it on the entry. `npm run cancel -- <key...>` parks unfinished entries as operator-skipped (`finding.skipped`, agent `operator`, audit invalidated) without opening a PR.
- **Circuit breaker & budget alert**: before starting new work the shift checks `NIT_MAX_CONSECUTIVE_FAILURES` (default 3) consecutive failed/reverted targets; when tripped it resets the streak, logs `circuit.open`, writes a PAUSE sentinel with the reason, pings the webhook and waits. Separately, once spend reaches `NIT_BUDGET_ALERT_PERCENT` (default 80%) of the shift cap it logs `budget.alert` and pauses once (`budgetAlertedAt`); unpausing continues toward the 100% hard stop. A finished queue or an imminent hard stop does not leave a stray pause.
- **Webhook lifecycle**: the configured webhook gets the morning report plus short pings for `started`, `paused`, `resumed`, `alert` (circuit breaker, budget alert, watchdog stall), `finished` and `stopped`. Delivery failures are logged as `webhook.failed` and never stop the shift.
- **Watchdog**: `npm run watchdog` loops every `NIT_WATCHDOG_INTERVAL_S` (or `--once` for cron/systemd; `--json` prints the tick). If a live lock exists and the newest non-watchdog log event is older than `NIT_WATCHDOG_STALL_MIN`, it sets PAUSE, appends one `watchdog.stall`, pings the webhook and remembers the stalled event in `.state/watchdog.json` (no repeat alerts). A fresh shift event logs `watchdog.recovered` and releases the watchdog's own PAUSE; operator/circuit pauses are reported as `paused`, never as stalls. It never kills the shift process — keep the stall threshold above the patrol interval.
- **Live dashboard actions**: besides Pause/Unpause/Stop, the dashboard lists failed/reverted items with Retry buttons and offers Skip for the current item. `POST /api/control` (localhost only) validates the key and state, then queues it in `.state/SKIP` / `.state/RETRY`. The running shift consumes requests before the next attempt/finding: Skip marks the entry `skipped` (agent `operator`), Retry applies the same reset as `npm run retry` in place (keeps `retryHistory`, clears checkpoints/journals, logs `finding.requeued` with note `dashboard`). An in-flight attempt always finishes first; markers are cleared when a shift closes or a new one starts.
- **Retry**: only `failed`, `skipped` or `reverted` entries (a PR already opened is never retried); the previous cycle moves to `retryHistory`, its checkpoints/journals, rejections and per-finding cost reset, `finding.requeued` is logged and the shift resumes in place with the requested caps.
- **gc**: refuses while a live shift holds the lock, clears stale locks, and never touches the ledger, run logs/reports, the SonarQube baseline, or PAUSE/STOP sentinels (an unfinished shift's checkpoint dir is kept).
- **Audit checks** (six): log integrity (JSONL, no secrets); ledger ↔ terminal events / restarts / cost / finish counts; HTML run-log fingerprint + PR card/link count vs the log and Markdown; **evidence** proof consistency in the ledger (captured diff, diffstat and changed files agree, coverage is well-formed, suite has 3 green runs, SonarQube verdict says finding gone / gate OK / 0 new issues; legacy ledgers without proof fields are skipped); each PR present on the fork as a draft on `nit/<key>`, with a warning if GitHub's changed/additions/deletions counts drift from the ledger diffstat; and SonarQube: finding gone on `nit/<key>`, gate OK on `nit-gate/<key>`, non-PR targets still open on main. Warnings (e.g. a human merged a draft after the report, or pushed to the branch) still pass; hard mismatches exit 1.

## Configuration

Read from the environment in `src/config.js` (see `.env.example`).

| Variable | Default | Meaning |
| --- | --- | --- |
| `NIT_MODE` | `stub` | `stub` fakes every side effect; `live` uses Tirion, vitest, the target's linters, SonarQube Cloud and GitHub. |
| `NIT_TARGET_DIR` / `NIT_GITHUB_REPO` | `../targets/svgo` / `Anurag-S1ngh/svgo` | Target checkout / where draft PRs go (the fork). |
| `NIT_STATE_DIR` / `NIT_RUNS_DIR` | `.state` / `runs` | Ledger, checkpoints, journal, worktrees / committed run logs and reports. |
| `SONAR_URL`, `SONAR_ORGANIZATION`, `SONAR_PROJECT`, `SONAR_TOKEN` | SonarQube Cloud, `anurag-s1ngh`, `Anurag-S1ngh_svgo`, `~/.sonar-token` | SonarQube connection. |
| `NIT_RULES` | `javascript:S3776,typescript:S3776` | Rules Triage asks for. |
| `NIT_SCAN_SOURCES` / `NIT_SCAN_TESTS` | `lib,plugins` / `test` | What SonarQube analyses. |
| `NIT_MAX_ATTEMPTS` | `3` | Attempts per target, shared by pinning and refactoring. |
| `NIT_MAX_USD_PER_TARGET` / `NIT_MAX_USD_PER_SHIFT` | `3` / `60` | Spend caps (estimated model cost). |
| `NIT_MAX_HOURS` | `10` | Hard stop for new work. |
| `NIT_DUTY_HOURS` / `NIT_PATROL_MINUTES` | `0` / `30` | Stay on patrol until this long after the start. |
| `NIT_MAX_CONSECUTIVE_FAILURES` | `3` | Circuit breaker: auto-pause before new work after this many consecutive failed/reverted targets (`0` disables). |
| `NIT_BUDGET_ALERT_PERCENT` | `80` | Auto-pause once spend reaches this % of the shift cap (`0` disables). |
| `NIT_WATCHDOG_STALL_MIN` / `NIT_WATCHDOG_INTERVAL_S` | `45` / `30` | Watchdog stall threshold (minutes; keep above patrol) and poll interval (seconds). |
| `NIT_MAX_SOURCE_LINES` | `500` | Diff guard cap for a refactor. |
| `NIT_TIRION_TIMEOUT_S` | `1200` | Wall-clock limit for one Tirion run. |
| `NIT_WEBHOOK_URL` | unset | Discord/Slack-compatible webhook: morning report + lifecycle pings (started, paused, resumed, alerts, finished, stopped). |
| `NIT_FINDINGS_FILE`, `NIT_MAX_FINDINGS` | unset, `0` | Use a local findings file / cap the queue. |
| `NIT_STUB_STEP_MS`, `NIT_STUB_REJECT` | `1500`, unset | Stub mode only: step duration, forced refactor rejections (`key:n`). |

## What's on disk

| Path | What it holds |
| --- | --- |
| `.state/ledger.json` | Queue and per-target status (`ranked → pinning → pinned → refactoring → verified → pr_opened`, or `reverted` / `skipped` / `failed`), attempts, pin and refactor commits, costs, rejections, results, evidence (diff, diffstat, changed files, coverage, pin cases). |
| `.state/shift.pid`, `.state/PAUSE`, `.state/STOP` | Live-process lock, pause sentinel (whose text carries the reason), graceful-stop sentinel used by `npm run status\|pause\|unpause\|stop`. |
| `.state/SKIP`, `.state/RETRY` | Per-key operator queues consumed by the running shift (live dashboard Skip / Retry buttons). |
| `.state/watchdog.json` | Watchdog stall memory (prevents duplicate stall alerts; removed on recovery). |
| `.state/shifts/<shiftId>/checkpoints/<key>.a<n>.json`, `…/journal/<key>.a<n>.json` | Omega checkpoint and durable tool journal per attempt. |
| `.state/worktrees/<key>/` | The target's git worktree (branch `nit/<key>`). |
| `.state/sonar/baseline.json` | Baseline issue counts per base commit. |
| `runs/index.html` | Shift history page generated by `npm run index` (lists every committed report, newest first). |
| `runs/<shiftId>.jsonl`, `runs/<shiftId>.report.md` / `.html` | Run log and morning report (committed); HTML footer carries the audit seal once stamped. |
| `runs/<shiftId>.audit.json` | Machine-readable audit attestation written by `npm run audit -- --write` (committed). |
| `runs/<shiftId>.review-packets.md` / `.packet-<key>.md` | Reviewer packets written by `npm run packet -- --all --write` / `--write` (optional). |
| `.demo/` | Offline demo artifacts from `npm run demo` / `demo:crash` (gitignored). |

## Built with

- **[Tirion](https://github.com/SonarSource/tirion)** — Sonar's coding agent: the Pinner and the Surgeon are headless Tirion runs (`--format jsonl --access workspace`), resumed with the Verifier's feedback; the Scribe uses it with Claude Haiku.
- **[Omega](https://github.com/future-agi/omega)** (`@future-agi/omega-core`) — workflows, checkpoints, durable tool journal.
- **[SonarQube Cloud](https://sonarcloud.io)** — finds the complex functions, judges every refactor (baseline diff + quality gate), and keeps this repo's own gate green. Tirion's built-in SonarQube checks (Vortex) and AI Code Assurance aren't available on our plan, so the Verifier calls the SonarQube Web API directly.
