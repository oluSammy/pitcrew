import type { DiagnosisBudget, DiagnosisResult } from "./agent/diagnose.ts";
import { diagnose } from "./agent/diagnose.ts";
import type { AgentModel } from "./agent/model.ts";
import type { RepoFilesFactory } from "./agent/repo-files.ts";
import { unavailableRepoFiles } from "./agent/repo-files.ts";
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
	// Absent model → Stage 3 is skipped. This is the one switch behind
	// --no-diagnose, missing API keys, and intake-only callers.
	model?: AgentModel;
	repoFiles?: RepoFilesFactory;
	diagnosisBudget?: DiagnosisBudget;
}

// Observation points for callers (CLI summaries, bundle dumps); these grow
// into Stage 6 tracing. Each hook fires when its stage completes, letting the
// caller see intermediate state without polluting the PipelineOutcome
// contract, which only reports the final outward action.
export interface PipelineHooks {
	onContextBundle?: (bundle: ContextBundle) => void | Promise<void>;
	onReproductionResult?: (result: ReproductionResult) => void | Promise<void>;
	onVerdict?: (result: DiagnosisResult) => void | Promise<void>;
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

	// Stage 3 — Agentic diagnosis → structured Verdict.
	if (!deps.model) {
		return {
			kind: "skipped",
			reason: `intake + sandbox reproduction complete (sandbox: ${reproduction.kind} — ${reproduction.reason}); diagnosis skipped: no model configured`,
		};
	}
	const diagnosis = await diagnose(deps.model, {
		bundle: intake.bundle,
		reproduction,
		sandbox: deps.sandbox,
		repoFiles: deps.repoFiles ?? unavailableRepoFiles,
		budget: deps.diagnosisBudget,
	});
	await hooks.onVerdict?.(diagnosis);

	// Stage 4 — Fix & verify (gated on confidence + config.mode)
	// Stage 5 — Action gate (PR / comment / dry-run)
	// Stage 6 — Trace + record outcome
	// Until stages 4–5 exist, every run is effectively a dry run: report the
	// verdict, take no outward action. Stage 5 will branch on config.mode.
	return { kind: "dry-run", verdict: diagnosis.verdict };
}
