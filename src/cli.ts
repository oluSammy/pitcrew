#!/usr/bin/env node
import { Command } from "commander";
import { runPipeline } from "./pipeline.ts";
import { defaultRepoConfig } from "./types.ts";

const program = new Command();

program
	.name("pitcrew")
	.description("Autonomous CI-failure triage & fix agent")
	.version("0.1.0");

program
	.command("run")
	.description("Triage a single failed workflow run")
	.argument("<repo>", "target repository as owner/repo")
	.requiredOption("--run-id <id>", "failed workflow run id")
	.option("--sha <sha>", "head SHA of the failing run")
	.action(async (repoArg: string, opts: { runId: string; sha?: string }) => {
		const [owner, repo] = repoArg.split("/");
		if (!owner || !repo) {
			throw new Error(`Expected owner/repo, got "${repoArg}"`);
		}
		const outcome = await runPipeline(
			{ owner, repo, runId: Number(opts.runId), headSha: opts.sha ?? "" },
			defaultRepoConfig,
		);
		console.log(JSON.stringify(outcome, null, 2));
	});

program
	.command("watch")
	.description("Poll a repository for failed workflow runs")
	.argument("<repo>", "target repository as owner/repo")
	.action(async (repoArg: string) => {
		program.error(`watch mode not implemented yet (repo: ${repoArg})`);
	});

await program.parseAsync();
