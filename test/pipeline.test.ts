import { describe, expect, it } from "vitest";
import type { DiagnosisResult } from "../src/agent/diagnose.ts";
import type { GitHubApi } from "../src/github/api.ts";
import { runPipeline } from "../src/pipeline.ts";
import type { SandboxRunner } from "../src/sandbox/runner.ts";
import type { ReproductionResult } from "../src/sandbox/types.ts";
import type { Verdict } from "../src/types.ts";
import { defaultRepoConfig } from "../src/types.ts";
import {
	assistantToolUse,
	FakeAgentModel,
	messageWith,
} from "./helpers/agent.ts";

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

const verdict: Verdict = {
	classification: "regression",
	confidence: 0.9,
	rootCause: "a broken assertion",
	failingTest: "test/example.test.ts > fails",
	introducedBy: "bad000",
	fixProposed: true,
	fixSummary: "revert the assertion",
	suggestedOwner: null,
};

describe("runPipeline", () => {
	it("without a model: reproduces, emits the hook, and skips diagnosis", async () => {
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
			expect(outcome.reason).toContain("diagnosis skipped: no model");
		}
	});

	it("with a model: diagnoses, fires onVerdict, and reports a dry run", async () => {
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t1", "submit_verdict", verdict)], {
				stopReason: "tool_use",
			}),
		]);
		let observed: DiagnosisResult | undefined;

		const outcome = await runPipeline(
			{ owner: "acme", repo: "widgets", runId: 100 },
			defaultRepoConfig,
			{ github, sandbox, model },
			{
				onVerdict: (result) => {
					observed = result;
				},
			},
		);

		expect(outcome).toEqual({ kind: "dry-run", verdict });
		expect(observed?.verdict).toEqual(verdict);
		expect(observed?.usage.inputTokens).toBeGreaterThan(0);
		// The first request carries the context digest from Stage 1.
		const first = model.requests[0];
		expect(first?.messages[0]?.content).toContain("acme/widgets");
	});
});
