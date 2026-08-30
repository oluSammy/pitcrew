import { describe, expect, it } from "vitest";
import { diagnose } from "../src/agent/diagnose.ts";
import { DiagnosisError } from "../src/agent/model.ts";
import { renderContextDigest } from "../src/agent/prompts.ts";
import type { RepoFiles, RepoFilesFactory } from "../src/agent/repo-files.ts";
import type { ContextBundle, ProcessedLog } from "../src/intake/types.ts";
import type { ReproductionResult } from "../src/sandbox/types.ts";
import type { Verdict } from "../src/types.ts";
import {
	assistantToolUse,
	FakeAgentModel,
	messageWith,
} from "./helpers/agent.ts";
import { testBundle } from "./helpers/bundle.ts";
import { commandResult, FakeSandboxRunner } from "./helpers/sandbox.ts";

const verdict: Verdict = {
	classification: "regression",
	confidence: 0.9,
	rootCause: "the assertion was flipped",
	failingTest: "test/foo.test.ts > breaks",
	introducedBy: "bad000",
	fixProposed: true,
	fixSummary: "flip it back",
	suggestedOwner: "acme-dev",
};

const reproduction: ReproductionResult = {
	kind: "reproduced",
	recipeId: "npm-ci-test",
	image: "node:20-bookworm",
	steps: [
		{
			command: "npm test",
			exitCode: 1,
			stdout: "1 failed test",
			stderr: "AssertionError",
			durationMs: 900,
			timedOut: false,
		},
	],
	reason: "failing command exited 1: npm test",
};

class TrackingRepoFiles implements RepoFiles {
	reads: string[] = [];
	disposed = 0;

	async readFile(path: string): Promise<string> {
		this.reads.push(path);
		return "file content";
	}

	async listFiles(): Promise<string[]> {
		return ["a.ts"];
	}

	async dispose(): Promise<void> {
		this.disposed++;
	}
}

function factoryOf(files: RepoFiles): RepoFilesFactory {
	return () => files;
}

describe("diagnose", () => {
	it("runs the loop over the digest and returns verdict plus stats", async () => {
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t1", "read_file", { path: "a.ts" })], {
				stopReason: "tool_use",
			}),
			messageWith([assistantToolUse("t2", "submit_verdict", verdict)], {
				stopReason: "tool_use",
			}),
		]);
		const repoFiles = new TrackingRepoFiles();
		const sandbox = new FakeSandboxRunner([]);

		const result = await diagnose(model, {
			bundle: testBundle(),
			reproduction,
			sandbox,
			repoFiles: factoryOf(repoFiles),
		});

		expect(result.verdict).toEqual(verdict);
		expect(result.turns).toBe(2);
		expect(result.toolCalls).toBe(1);
		expect(repoFiles.reads).toEqual(["a.ts"]);
		// Sandbox never used → never started, never stopped.
		expect(sandbox.startCalls).toHaveLength(0);
		expect(sandbox.stopCalls).toBe(0);
		// Resources released.
		expect(repoFiles.disposed).toBe(1);
		// First request carries the frozen system prompt and the digest.
		const first = model.requests[0];
		expect(first?.system).toContain("triage engineer");
		expect(first?.messages[0]?.content).toContain("acme/widgets");
		expect(first?.messages[0]?.content).toContain(
			"Sandbox reproduction: reproduced",
		);
	});

	it("disposes resources even when the loop throws", async () => {
		const model = new FakeAgentModel([
			messageWith([], { stopReason: "refusal" }),
		]);
		const repoFiles = new TrackingRepoFiles();

		await expect(
			diagnose(model, {
				bundle: testBundle(),
				reproduction,
				sandbox: new FakeSandboxRunner([]),
				repoFiles: factoryOf(repoFiles),
			}),
		).rejects.toThrow(DiagnosisError);
		expect(repoFiles.disposed).toBe(1);
	});

	it("stops a sandbox the agent started via run_command", async () => {
		const sandbox = new FakeSandboxRunner([commandResult("npm ci", 0)]);
		const model = new FakeAgentModel([
			messageWith(
				[assistantToolUse("t1", "run_command", { command: "npm ci" })],
				{
					stopReason: "tool_use",
				},
			),
			messageWith([assistantToolUse("t2", "submit_verdict", verdict)], {
				stopReason: "tool_use",
			}),
		]);

		await diagnose(model, {
			bundle: testBundle(),
			reproduction,
			sandbox,
			repoFiles: factoryOf(new TrackingRepoFiles()),
		});

		expect(sandbox.startCalls).toHaveLength(1);
		expect(sandbox.stopCalls).toBe(1);
	});
});

describe("renderContextDigest", () => {
	const log: ProcessedLog = {
		totalLines: 3,
		text: "a\nFAIL\nb",
		sections: [{ name: "Run npm test", startLine: 0, endLine: 3 }],
		failureWindows: [
			{
				reason: "error-marker",
				stepName: null,
				startLine: 0,
				endLine: 3,
				text: "a\nFAIL\nb",
			},
		],
	};

	function richBundle(): ContextBundle {
		return testBundle(undefined, {
			failedJobs: [
				{
					jobId: 1,
					name: "test",
					conclusion: "failure",
					failedSteps: [{ number: 2, name: "Test", conclusion: "failure" }],
					log,
					logError: null,
				},
			],
			diff: {
				baseKind: "last-green",
				baseSha: "aaa111",
				baseRunId: 7,
				note: null,
				files: [
					{
						filename: "src/a.ts",
						status: "modified",
						additions: 2,
						deletions: 1,
						patch: "@@",
					},
				],
				totalCommits: 3,
				truncated: false,
			},
			workflowYaml: "name: CI",
			recentCommits: [
				{
					sha: "bad000",
					author: "acme-dev",
					message: "break things",
					date: null,
				},
			],
		});
	}

	it("inlines run metadata, failure windows, diff summary, commits, YAML, and repro", () => {
		const digest = renderContextDigest(richBundle(), reproduction);

		expect(digest).toContain("acme/widgets");
		expect(digest).toContain('<ci-log job="test" lines="0-3"');
		expect(digest).toContain("FAIL");
		expect(digest).toContain("- src/a.ts (modified, +2/-1)");
		expect(digest).toContain("bad000 acme-dev: break things");
		expect(digest).toContain('<file path=".github/workflows/ci.yml">');
		expect(digest).toContain("Sandbox reproduction: reproduced");
		expect(digest).toContain("npm test → exit 1");
		// Patch contents stay behind tools.
		expect(digest).not.toContain("@@");
	});

	it("caps oversized failure windows", () => {
		const bundle = richBundle();
		const job = bundle.failedJobs[0];
		const window = log.failureWindows[0];
		if (job?.log && window) {
			job.log = {
				...job.log,
				failureWindows: [{ ...window, text: "x".repeat(10_000) }],
			};
		}

		const digest = renderContextDigest(bundle, reproduction);

		expect(digest).toContain("chars omitted");
	});

	it("notes an unavailable log instead of a window", () => {
		const bundle = testBundle();
		const job = bundle.failedJobs[0];
		if (job) {
			job.logError = "410: expired";
		}

		const digest = renderContextDigest(bundle, reproduction);

		expect(digest).toContain("Log unavailable: 410: expired");
	});
});
