import type { GitHubApi } from "./github/api.ts";
import { assembleContext } from "./intake/intake.ts";
import type { ContextBundle } from "./intake/types.ts";
import { reproduceFailure } from "./sandbox/reproduce.ts";
import type { SandboxRunner } from "./sandbox/runner.ts";
import type { ReproductionResult } from "./sandbox/types.ts";
import type { FailureEvent, PipelineOutcome, RepoConfig } from "./types.ts";

// Everything the pipeline needs from the outside world, injected by the
// caller. The CLI passes an Octokit-backed client authenticated with a PAT;
// the GitHub App will pass one using installation tokens; tests pass a fake.
// The pipeline itself never reads env vars or talks HTTP directly.
export interface PipelineDeps {
	github: GitHubApi;
	sandbox: SandboxRunner;
}

// Observation points for callers (CLI summaries, bundle dumps); these grow
// into Stage 6 tracing. Each hook fires when its stage completes, letting the
// caller see intermediate state without polluting the PipelineOutcome
// contract, which only reports the final outward action.
export interface PipelineHooks {
	onContextBundle?: (bundle: ContextBundle) => void | Promise<void>;
	onReproductionResult?: (result: ReproductionResult) => void | Promise<void>;
}

/**
 * The core pipeline: intake → reproduce → diagnose → fix & verify → act.
 *
 * Every entry point (CLI manual trigger, poller, GitHub App webhook, eval
 * harness) is a thin caller of this function. See PROJECT-PROPOSAL.md §4.2.
 *
 * @param event  Pointer to one failed workflow run (owner/repo/runId).
 * @param config Per-repo policy (mode, thresholds, ignore list).
 * @param deps   Injected external services — see PipelineDeps.
 * @param hooks  Optional observers for intermediate stage results.
 */
export async function runPipeline(
	event: FailureEvent,
	config: RepoConfig,
	deps: PipelineDeps,
	hooks: PipelineHooks = {},
): Promise<PipelineOutcome> {
	// Stage 1 — Intake & context assembly (logs, diff, history).
	// "skipped" is a normal outcome (ignored workflow, run didn't fail),
	// not an error — only unexpected API failures throw.
	const intake = await assembleContext(event, config, deps.github);
	if (intake.kind === "skipped") {
		return { kind: "skipped", reason: intake.reason };
	}
	await hooks.onContextBundle?.(intake.bundle);

	// Stage 2 — Sandboxed reproduction. Operational failures are represented
	// as "cannot-run", allowing Stage 3 to degrade to log-only diagnosis.
	const reproduction = await reproduceFailure(deps.sandbox, {
		bundle: intake.bundle,
		recipeOverride: config.reproRecipe,
		imageOverride: config.reproImage,
	});
	await hooks.onReproductionResult?.(reproduction);

	// Stage 3 — Agentic diagnosis → structured Verdict
	// Stage 4 — Fix & verify (gated on confidence + config.mode)
	// Stage 5 — Action gate (PR / comment / dry-run)
	// Stage 6 — Trace + record outcome
	return {
		kind: "skipped",
		reason: `intake + sandbox reproduction complete (sandbox: ${reproduction.kind} — ${reproduction.reason}); pipeline stages 3–6 not implemented yet`,
	};
}
