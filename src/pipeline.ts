import type { FailureEvent, PipelineOutcome, RepoConfig } from "./types.ts";

// The core pipeline: intake → reproduce → diagnose → fix & verify → act.
// Every entry point (CLI manual trigger, poller, GitHub App webhook, eval
// harness) is a thin caller of this function. See PROJECT-PROPOSAL.md §4.2.
export async function runPipeline(
	event: FailureEvent,
	config: RepoConfig,
): Promise<PipelineOutcome> {
	// Stage 1 — Intake & context assembly (logs, diff, history)
	// Stage 2 — Sandboxed reproduction
	// Stage 3 — Agentic diagnosis → structured Verdict
	// Stage 4 — Fix & verify (gated on confidence + config.mode)
	// Stage 5 — Action gate (PR / comment / dry-run)
	// Stage 6 — Trace + record outcome
	throw new Error(
		`Pipeline not implemented yet (event: ${event.owner}/${event.repo}#${event.runId}, mode: ${config.mode})`,
	);
}
