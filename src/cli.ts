#!/usr/bin/env node
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { createAnthropicAgentModel, DEFAULT_MODEL } from "./agent/anthropic.ts";
import type { DiagnosisResult } from "./agent/diagnose.ts";
import { createOpenAIAgentModel, DEFAULT_OPENAI_MODEL } from "./agent/openai.ts";
import { createCheckoutRepoFiles } from "./agent/repo-files.ts";
import { createGitHubClient } from "./github/octokit.ts";
import type { ContextBundle } from "./intake/types.ts";
import { runPipeline } from "./pipeline.ts";
import { createDockerSandboxRunner } from "./sandbox/docker.ts";
import type { ReproductionResult } from "./sandbox/types.ts";
import { defaultRepoConfig } from "./types.ts";

const program = new Command();

program
	.name("pitcrew")
	.description("Autonomous CI-failure triage & fix agent")
	.version("0.1.0");

/**
 * Format a ContextBundle as the human-readable intake report printed after
 * Stage 1: the run, each failed job with its failing steps and log stats,
 * diff provenance, workflow YAML status, and commit count.
 */
function summarizeBundle(bundle: ContextBundle): string {
	const lines: string[] = [
		`Run: ${bundle.run.name} (#${bundle.run.runId}, attempt ${bundle.run.runAttempt})`,
		`  ${bundle.run.htmlUrl}`,
		`  conclusion=${bundle.run.conclusion} branch=${bundle.run.headBranch ?? "(none)"} sha=${bundle.run.headSha.slice(0, 12)}`,
		`Failed jobs: ${bundle.failedJobs.length}`,
	];
	for (const job of bundle.failedJobs) {
		const steps = job.failedSteps.map((step) => step.name).join(", ");
		lines.push(`  ✗ ${job.name} — failed steps: ${steps || "(none)"}`);
		lines.push(
			job.log
				? `    log: ${job.log.totalLines} lines, ${job.log.sections.length} sections, ${job.log.failureWindows.length} failure windows`
				: `    log unavailable: ${job.logError ?? "unknown"}`,
		);
	}
	const truncatedNote = bundle.diff.truncated ? ", truncated" : "";
	lines.push(
		`Diff: base=${bundle.diff.baseKind} — ${bundle.diff.files.length} files, ${bundle.diff.totalCommits} commits${truncatedNote}`,
	);
	if (bundle.diff.note) {
		lines.push(`  note: ${bundle.diff.note}`);
	}
	lines.push(
		`Workflow YAML: ${bundle.workflowYaml ? `${bundle.run.workflowPath} fetched` : "unavailable"}`,
		`Recent commits: ${bundle.recentCommits.length}`,
	);
	return lines.join("\n");
}

// Anthropic first-party rates per million tokens, used only for the printed
// estimate. Unknown models simply skip the dollar line.
const MODEL_PRICES: Record<string, { input: number; output: number }> = {
	"claude-opus-5": { input: 5, output: 25 },
};

function summarizeVerdict(result: DiagnosisResult, model: string): string {
	const { verdict, usage } = result;
	const lines = [
		`Verdict: ${verdict.classification} (confidence ${verdict.confidence.toFixed(2)}${result.budgetExhausted ? ", budget exhausted" : ""})`,
		`  root cause: ${verdict.rootCause}`,
		`  failing test: ${verdict.failingTest ?? "(none identified)"}`,
		`  introduced by: ${verdict.introducedBy ?? "(unknown)"}`,
		`  suggested owner: ${verdict.suggestedOwner ?? "(unknown)"}`,
		verdict.fixProposed
			? `  fix proposed: ${verdict.fixSummary ?? "(no summary)"}`
			: "  fix proposed: no",
	];
	const totalTokens = usage.inputTokens + usage.outputTokens;
	let costNote = "";
	const prices = MODEL_PRICES[model];
	if (prices) {
		const dollars =
			(usage.inputTokens / 1_000_000) * prices.input +
			(usage.outputTokens / 1_000_000) * prices.output;
		costNote = `, est. $${dollars.toFixed(2)}`;
	}
	lines.push(
		`  agent: ${result.turns} turns, ${result.toolCalls} tool calls, ${totalTokens} tokens (${usage.cacheReadInputTokens} cached)${costNote}`,
	);
	return lines.join("\n");
}

function summarizeReproduction(result: ReproductionResult): string {
	const lines = [
		`Sandbox: ${result.kind}`,
		`  recipe=${result.recipeId ?? "(none)"} image=${result.image ?? "(none)"}`,
	];
	for (const step of result.steps) {
		lines.push(
			`  ${step.timedOut ? "TIMEOUT" : `exit=${step.exitCode ?? "unknown"}`} ${step.command} (${step.durationMs}ms)`,
		);
	}
	lines.push(`  ${result.reason}`);
	return lines.join("\n");
}

program
	.command("run")
	.description("Triage a single failed workflow run")
	.argument("<repo>", "target repository as owner/repo")
	.requiredOption("--run-id <id>", "failed workflow run id")
	.option("--sha <sha>", "head SHA of the failing run")
	.option("--out <dir>", "dump the assembled context bundle as JSON")
	.option("--recipe <id>", "override the reproduction recipe")
	.option("--image <tag>", "override the reproduction container image")
	.option("--no-diagnose", "stop after reproduction; skip the diagnosis agent")
	.option(
		"--provider <name>",
		"model provider for the diagnosis agent (anthropic | openai)",
		"anthropic",
	)
	.option(
		"--model <id>",
		`model for the diagnosis agent (default: ${DEFAULT_MODEL} / ${DEFAULT_OPENAI_MODEL} per provider)`,
	)
	.action(
		async (
			repoArg: string,
			opts: {
				runId: string;
				sha?: string;
				out?: string;
				recipe?: string;
				image?: string;
				diagnose: boolean;
				provider: string;
				model?: string;
			},
		) => {
			const [owner, repo] = repoArg.split("/");
			if (!owner || !repo) {
				throw new Error(`Expected owner/repo, got "${repoArg}"`);
			}
			if (opts.provider !== "anthropic" && opts.provider !== "openai") {
				program.error(
					`unknown provider "${opts.provider}" — expected "anthropic" or "openai"`,
				);
			}
			const model =
				opts.model ??
				(opts.provider === "openai" ? DEFAULT_OPENAI_MODEL : DEFAULT_MODEL);
			// program.error() prints and exits, so `token` is a plain string
			// past this line.
			const token =
				process.env.GITHUB_TOKEN ??
				program.error(
					"GITHUB_TOKEN is not set — copy .env.example to .env and add a fine-grained PAT",
				);
			const keyName =
				opts.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
			if (opts.diagnose && !process.env[keyName]) {
				program.error(
					`${keyName} is not set — add it to .env, or pass --no-diagnose to stop after reproduction`,
				);
			}
			// The CLI is a thin caller: it builds the event, injects the
			// GitHub client, and observes via hooks. All triage logic lives
			// behind runPipeline.
			const outcome = await runPipeline(
				{ owner, repo, runId: Number(opts.runId), headSha: opts.sha },
				{
					...defaultRepoConfig,
					reproRecipe: opts.recipe,
					reproImage: opts.image,
				},
				{
					github: createGitHubClient(token),
					sandbox: createDockerSandboxRunner(token),
					...(opts.diagnose
						? {
								model:
									opts.provider === "openai"
										? createOpenAIAgentModel({ model })
										: createAnthropicAgentModel({ model }),
								repoFiles: createCheckoutRepoFiles(token),
							}
						: {}),
				},
				{
					// Fires when Stage 1 completes; how to present the bundle
					// (print, dump to disk) is the CLI's business, not the
					// pipeline's.
					onContextBundle: async (bundle) => {
						console.log(summarizeBundle(bundle));
						if (opts.out) {
							// Dumped bundles are the pitcrew-bench fixture format.
							await mkdir(opts.out, { recursive: true });
							const file = join(
								opts.out,
								`${owner}-${repo}-run${bundle.run.runId}.json`,
							);
							await writeFile(file, JSON.stringify(bundle, null, "\t"));
							console.log(`Bundle written to ${file}`);
						}
					},
					onReproductionResult: async (result) => {
						console.log(summarizeReproduction(result));
						if (opts.out) {
							const file = join(
								opts.out,
								`${owner}-${repo}-run${opts.runId}.repro.json`,
							);
							await writeFile(file, JSON.stringify(result, null, "\t"));
							console.log(`Reproduction written to ${file}`);
						}
					},
					onVerdict: async (result) => {
						console.log(summarizeVerdict(result, model));
						if (opts.out) {
							const file = join(
								opts.out,
								`${owner}-${repo}-run${opts.runId}.verdict.json`,
							);
							await writeFile(file, JSON.stringify(result, null, "\t"));
							console.log(`Verdict written to ${file}`);
						}
					},
				},
			);
			console.log(JSON.stringify(outcome, null, 2));
		},
	);

program
	.command("watch")
	.description("Poll a repository for failed workflow runs")
	.argument("<repo>", "target repository as owner/repo")
	.action(async (repoArg: string) => {
		program.error(`watch mode not implemented yet (repo: ${repoArg})`);
	});

await program.parseAsync();
