import { describe, expect, it } from "vitest";
import type { GitHubApi } from "../src/github/api.ts";
import { runPipeline } from "../src/pipeline.ts";
import type { SandboxRunner } from "../src/sandbox/runner.ts";
import type { ReproductionResult } from "../src/sandbox/types.ts";
import { defaultRepoConfig } from "../src/types.ts";

const github: GitHubApi = {
	getWorkflowRun: async () => ({
		runId: 100,
		name: "CI",
		workflowId: 1,
		workflowPath: ".github/workflows/ci.yml",
		conclusion: "failure",
		headSha: "bad000",
		headBranch: "main",
		event: "push",
		runAttempt: 1,
		runNumber: 2,
		runStartedAt: "2026-07-21T00:00:00Z",
		htmlUrl: "https://github.com/acme/widgets/actions/runs/100",
	}),
	listJobsForRun: async () => [
		{
			jobId: 1,
			name: "test",
			conclusion: "failure",
			steps: [{ number: 1, name: "Run npm test", conclusion: "failure" }],
		},
	],
	getJobLog: async () => "##[group]Run npm test\nFAIL\n##[endgroup]",
	listSuccessfulRuns: async () => [],
	compareCommits: async () => ({
		files: [],
		totalCommits: 0,
		truncated: false,
	}),
	getCommitDiff: async () => ({
		files: [],
		totalCommits: 1,
		truncated: false,
	}),
	getFileContent: async () => "name: CI",
	listRecentCommits: async () => [],
};

const sandbox: SandboxRunner = {
	start: async () => ({ id: "sandbox-1" }),
	exec: async (_handle, command) => ({
		command,
		exitCode: command === "npm test" ? 1 : 0,
		stdout: "",
		stderr: "",
		durationMs: 1,
		timedOut: false,
	}),
	stop: async () => undefined,
};

describe("runPipeline Stage 2", () => {
	it("reproduces a failure, emits the hook, and reports stage completion", async () => {
		let observed: ReproductionResult | undefined;

		const outcome = await runPipeline(
			{ owner: "acme", repo: "widgets", runId: 100 },
			defaultRepoConfig,
			{ github, sandbox },
			{
				onReproductionResult: (result) => {
					observed = result;
				},
			},
		);

		expect(observed?.kind).toBe("reproduced");
		expect(outcome.kind).toBe("skipped");
		if (outcome.kind === "skipped") {
			expect(outcome.reason).toContain("sandbox: reproduced");
			expect(outcome.reason).toContain("stages 3–6 not implemented");
		}
	});
});
