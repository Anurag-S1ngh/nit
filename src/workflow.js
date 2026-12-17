import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  FileOmegaDurableTaskJournalStore,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep
} from "@future-agi/omega-core";
import { liveOrScripted } from "@future-agi/omega-core/testing";
import { createTools } from "./agents/tools.js";
import { writeJsonAtomic } from "./store.js";

/** Step id → the agent that owns it and the ledger status it leaves the finding in. */
export const STEPS = {
  pin: { agent: "pinner", status: "pinning_done" },
  check_pins: { agent: "verifier", status: "pinned" },
  refactor: { agent: "surgeon", status: "refactored" },
  verify: { agent: "verifier", status: "verified" },
  scan: { agent: "verifier", status: "scanned" },
  open_pr: { agent: "verifier", status: "pr_opened" }
};

const ARGS = { key: "{{input.key}}", attempt: "{{input.attempt}}" };

/** One target's journey: Pinner → Verifier → Surgeon → Verifier (tests → SonarQube → draft PR). One step per superstep. */
export function findingWorkflow() {
  return defineWorkflow({
    id: "nit-target",
    name: "Nit: safely refactor one complex function",
    steps: [
      inputStep(),
      toolStep("pin", "pin_behaviour", { arguments: ARGS }),
      toolStep("check_pins", "check_pins", { arguments: ARGS }),
      toolStep("refactor", "refactor", { arguments: ARGS }),
      toolStep("verify", "verify_refactor", { arguments: ARGS }),
      toolStep("scan", "sonar_check", { arguments: ARGS }),
      toolStep("open_pr", "open_pr", { arguments: ARGS }),
      outputStep("result", { inputFrom: "nodes.open_pr.content" })
    ]
  }).workflow;
}

/** Each attempt at a finding is its own workflow run, with its own checkpoint and tool journal. */
const runName = (key, attempt) => `${key.replaceAll(/[^\w-]/g, "_")}.a${attempt}`;
export const checkpointPath = (config, key, attempt = 1) => join(config.checkpointDir, `${runName(key, attempt)}.json`);

export function readCheckpoint(config, key, attempt = 1) {
  const file = checkpointPath(config, key, attempt);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

/**
 * The runner for one finding. onEvent is awaited by Omega before the next superstep starts, so each
 * checkpoint is on disk (atomically) before any further side effect can happen.
 */
export function createRunner(config, findingsByKey, { key, attempt = 1, onStepDone, ctx }) {
  const tools = new ToolRegistry();
  for (const definition of createTools(config, findingsByKey, ctx)) tools.register(definition);
  // Every step is a tool step, so no model is ever called; the runtime still wants a registry.
  const model = liveOrScripted({ scripted: { id: "nit-no-model", turns: [() => { throw new Error("Nit workflows never call a model"); }] }, maxCalls: 1 });
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });

  const seen = new Set(readCheckpoint(config, key, attempt)?.checkpoint.completedNodeIds ?? []);
  const onEvent = async (event) => {
    if (event.kind !== "workflow.checkpointed") return;
    writeJsonAtomic(checkpointPath(config, key, attempt), { key, attempt, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
    for (const nodeId of event.checkpoint.completedNodeIds) {
      if (seen.has(nodeId)) continue;
      seen.add(nodeId);
      if (STEPS[nodeId]) await onStepDone(nodeId, event.checkpoint);
    }
  };
  // Durable tool journal: a tool call that completed is recorded, so a resume replays its result
  // instead of calling the tool (Tirion, GitHub, SonarQube) a second time.
  const journal = {
    store: new FileOmegaDurableTaskJournalStore(join(config.journalDir, `${runName(key, attempt)}.json`)),
    runId: `nit-${runName(key, attempt)}`
  };
  return new AgentWorkflowRunner({ runtime, agents: [], onEvent, journal });
}

/** Run one attempt's workflow, or resume it from its saved checkpoint after a crash. */
export async function runFinding(config, findingsByKey, finding, { attempt = 1, onStepDone, ctx }) {
  const workflow = findingWorkflow();
  const saved = readCheckpoint(config, finding.key, attempt);
  if (saved?.checkpoint.phase === "finished") {
    // Killed after the workflow finished but before the ledger caught up: nothing left to run.
    return { resumed: true, alreadyFinished: true, output: { status: "succeeded", output: finishedOutput(saved.checkpoint) } };
  }
  if (saved?.checkpoint.phase === "failed") {
    // Killed after a rejection was recorded but before the shift acted on it.
    return { resumed: true, alreadyFinished: true, output: { status: "failed", statusReason: saved.checkpoint.statusReason ?? "failed" } };
  }
  const runner = createRunner(config, findingsByKey, { key: finding.key, attempt, onStepDone, ctx });
  if (saved) {
    return { resumed: true, output: await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint }) };
  }
  return { resumed: false, output: await runner.run(workflow, { input: { key: finding.key, attempt: String(attempt) } }) };
}

function finishedOutput(checkpoint) {
  const nodes = checkpoint.state?.nodes ?? {};
  return nodes.result?.content ?? nodes.open_pr?.content ?? null;
}

/** Which step a resumed finding will pick up at, for the log ("resumed at step=scan"). */
export function nextStepOf(config, key, attempt = 1) {
  const saved = readCheckpoint(config, key, attempt);
  return saved?.checkpoint.nextNodeIds?.[0] ?? "pin";
}

/** Why an attempt failed: Omega keeps the thrown error on the failed step in the checkpoint. */
export function failureReason(config, key, attempt, output) {
  if (output?.statusReason && output.statusReason !== "failed") return output.statusReason;
  const steps = readCheckpoint(config, key, attempt)?.checkpoint.state?.steps ?? [];
  const failed = steps.findLast((step) => step.status === "failed");
  const message = errorText(failed?.error);
  return message ? `${failed.nodeId}: ${message}` : output?.statusReason ?? output?.status ?? "failed";
}

function errorText(error) {
  if (!error) return null;
  if (typeof error === "string") return error;
  return error.message ?? JSON.stringify(error);
}
