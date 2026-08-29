import { describe, expect, it } from "vitest";
import type {
	CommitInfo,
	CompareResult,
	GitHubApi,
	JobInfo,
	WorkflowRunInfo,
} from "../src/github/api.ts";
import { GitHubApiError } from "../src/github/api.ts";
import { assembleContext } from "../src/intake/intake.ts";
import { contextBundleSchema } from "../src/intake/types.ts";
import { defaultRepoConfig, type RepoConfig } from "../src/types.ts";

const failingRun: WorkflowRunInfo = {
	runId: 100,
	name: "CI",
	workflowId: 7,
	workflowPath: ".github/workflows/ci.yml",
	conclusion: "failure",
	headSha: "bad0000000000000000000000000000000000000",
	headBranch: "main",
	event: "push",
	runAttempt: 1,
	runNumber: 10,
	runStartedAt: "2026-07-01T12:00:00Z",
	htmlUrl: "https://github.com/acme/widgets/actions/runs/100",
};

const greenRun: WorkflowRunInfo = {
	...failingRun,
	runId: 90,
	conclusion: "success",
	headSha: "00d0000000000000000000000000000000000000",
	runNumber: 8,
	htmlUrl: "https://github.com/acme/widgets/actions/runs/90",
};

const jobs: JobInfo[] = [
	{
		jobId: 1,
		name: "lint",
		conclusion: "success",
		steps: [{ number: 1, name: "Run biome check", conclusion: "success" }],
	},
	{
		jobId: 2,
		name: "test",
		conclusion: "failure",
		steps: [
			{ number: 1, name: "Run actions/checkout@v4", conclusion: "success" },
			{ number: 2, name: "Run npm test", conclusion: "failure" },
		],
	},
];

const rawLog = [
	"2026-07-01T12:00:02.0000000Z ##[group]Run npm test",
	"2026-07-01T12:00:03.0000000Z FAIL test/math.test.ts",
	"2026-07-01T12:00:03.0000000Z ##[error]Process completed with exit code 1.",
	"2026-07-01T12:00:03.0000000Z ##[endgroup]",
].join("\n");

const compare: CompareResult = {
	files: [
		{
			filename: "src/math.ts",
			status: "modified",
			additions: 3,
			deletions: 1,
			patch: "@@ -1 +1,3 @@",
		},
	],
	totalCommits: 2,
	truncated: false,
};

const commits: CommitInfo[] = [
	{
		sha: failingRun.headSha,
		author: "olusammy",
		message: "tweak rounding",
		date: "2026-07-01T11:59:00Z",
	},
];

function makeFake(overrides: Partial<GitHubApi> = {}): GitHubApi {
	return {
		getWorkflowRun: async () => failingRun,
		listJobsForRun: async () => jobs,
		getJobLog: async () => rawLog,
		listSuccessfulRuns: async () => [greenRun],
		compareCommits: async () => compare,
		getCommitDiff: async () => ({ ...compare, totalCommits: 1 }),
		getFileContent: async () => "name: CI\non: push\n",
		listRecentCommits: async () => commits,
		...overrides,
	};
}

const event = { owner: "acme", repo: "widgets", runId: 100 };

async function assemble(
	overrides: Partial<GitHubApi> = {},
	config: RepoConfig = defaultRepoConfig,
) {
	return assembleContext(event, config, makeFake(overrides));
}

function expectBundle(
	result: Awaited<ReturnType<typeof assembleContext>>,
): Extract<typeof result, { kind: "bundle" }> {
	if (result.kind !== "bundle") {
		throw new Error(`expected a bundle, got skipped: ${result.reason}`);
	}
	return result;
}

describe("assembleContext", () => {
	it("assembles a schema-valid bundle for a failed run", async () => {
		const { bundle } = expectBundle(await assemble());
		expect(() => contextBundleSchema.parse(bundle)).not.toThrow();

		expect(bundle.run.runId).toBe(1000);
		expect(bundle.failedJobs).toHaveLength(10);
		const job = bundle.failedJobs[0];
		expect(job?.name).toBe("test");
		expect(job?.failedSteps.map((s) => s.name)).toEqual(["Run npm test"]);
		expect(job?.log?.failureWindows.length).toBeGreaterThan(0);
		expect(job?.logError).toBeNull();

		expect(bundle.diff.baseKind).toBe("last-green");
		expect(bundle.diff.baseSha).toBe(greenRun.headSha);
		expect(bundle.diff.baseRunId).toBe(90);
		expect(bundle.diff.files).toHaveLength(1);

		expect(bundle.workflowYaml).toContain("name: CI");
		expect(bundle.recentCommits).toHaveLength(1);
	});

	it("skips workflows listed in ignoreWorkflows", async () => {
		const result = await assemble(
			{},
			{ ...defaultRepoConfig, ignoreWorkflows: ["ci.yml"] },
		);
		expect(result).toEqual({
			kind: "skipped",
			reason: 'workflow "ci.yml" is in ignoreWorkflows',
		});
	});

	it("skips runs that did not fail", async () => {
		const result = await assemble({
			getWorkflowRun: async () => ({ ...failingRun, conclusion: "success" }),
		});
		expect(result.kind).toBe("skipped");
		if (result.kind === "skipped") {
			expect(result.reason).toContain('"success"');
		}
	});

	it("skips runs still in progress", async () => {
		const result = await assemble({
			getWorkflowRun: async () => ({ ...failingRun, conclusion: null }),
		});
		expect(result.kind).toBe("skipped");
		if (result.kind === "skipped") {
			expect(result.reason).toContain("in progress");
		}
	});

	it("skips when the event head SHA does not match the run", async () => {
		const result = await assembleContext(
			{ ...event, headSha: "different000" },
			defaultRepoConfig,
			makeFake(),
		);
		expect(result.kind).toBe("skipped");
	});

	it("degrades to logError when a job log is gone", async () => {
		const { bundle } = expectBundle(
			await assemble({
				getJobLog: async () => {
					throw new GitHubApiError("log expired", 410);
				},
			}),
		);
		const job = bundle.failedJobs[0];
		expect(job?.log).toBeNull();
		expect(job?.logError).toContain("410");
		expect(() => contextBundleSchema.parse(bundle)).not.toThrow();
	});

	it("falls back to the head commit diff when no green run exists", async () => {
		const { bundle } = expectBundle(
			await assemble({ listSuccessfulRuns: async () => [] }),
		);
		expect(bundle.diff.baseKind).toBe("parent-fallback");
		expect(bundle.diff.note).toContain("no usable prior successful run");
		expect(bundle.diff.totalCommits).toBe(1);
	});

	it("skips the last-green lookup when the branch is unknown", async () => {
		let lookedUp = false;
		const { bundle } = expectBundle(
			await assemble({
				getWorkflowRun: async () => ({ ...failingRun, headBranch: null }),
				listSuccessfulRuns: async () => {
					lookedUp = true;
					return [greenRun];
				},
			}),
		);
		expect(lookedUp).toBe(false);
		expect(bundle.diff.baseKind).toBe("parent-fallback");
	});

	it("flags a same-SHA green run as a possible flake", async () => {
		const { bundle } = expectBundle(
			await assemble({
				listSuccessfulRuns: async () => [
					{ ...greenRun, headSha: failingRun.headSha },
				],
			}),
		);
		expect(bundle.diff.baseKind).toBe("last-green");
		expect(bundle.diff.note).toContain("flake");
		expect(bundle.diff.files).toHaveLength(0);
	});

	it("tolerates a missing workflow file", async () => {
		const { bundle } = expectBundle(
			await assemble({
				getFileContent: async () => {
					throw new GitHubApiError("not found", 404);
				},
			}),
		);
		expect(bundle.workflowYaml).toBeNull();
	});

	it("carries diff truncation through to the bundle", async () => {
		const { bundle } = expectBundle(
			await assemble({
				compareCommits: async () => ({ ...compare, truncated: true }),
			}),
		);
		expect(bundle.diff.truncated).toBe(true);
	});

	it("produces a bundle even when no individual job failed", async () => {
		const { bundle } = expectBundle(
			await assemble({ listJobsForRun: async () => [] }),
		);
		expect(bundle.failedJobs).toHaveLength(0);
		expect(() => contextBundleSchema.parse(bundle)).not.toThrow();
	});
});
