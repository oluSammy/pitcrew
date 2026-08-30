import type { ContextBundle } from "../../src/intake/types.ts";

/**
 * Canonical minimal bundle for unit tests: one failed job with one failed
 * step and no log. `stepName` drives recipe selection; `overrides` shallowly
 * replaces top-level bundle fields for tests that need richer context.
 */
export function testBundle(
	stepName = "Run npm test",
	overrides: Partial<ContextBundle> = {},
): ContextBundle {
	return {
		bundleVersion: 1,
		capturedAt: "2026-07-21T00:00:00.000Z",
		repo: { owner: "acme", repo: "widgets" },
		run: {
			runId: 100,
			name: "CI",
			workflowPath: ".github/workflows/ci.yml",
			conclusion: "failure",
			headSha: "bad000",
			headBranch: "main",
			event: "push",
			runAttempt: 1,
			htmlUrl: "https://github.com/acme/widgets/actions/runs/100",
		},
		failedJobs: [
			{
				jobId: 1,
				name: "test",
				conclusion: "failure",
				failedSteps: [{ number: 2, name: stepName, conclusion: "failure" }],
				log: null,
				logError: null,
			},
		],
		diff: {
			baseKind: "parent-fallback",
			baseSha: null,
			baseRunId: null,
			note: null,
			files: [],
			totalCommits: 1,
			truncated: false,
		},
		workflowYaml: null,
		recentCommits: [],
		...overrides,
	};
}
