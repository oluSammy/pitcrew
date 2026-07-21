import { describe, expect, it } from "vitest";
import type { ContextBundle } from "../src/intake/types.ts";
import { RECIPES, selectRecipe } from "../src/sandbox/recipes.ts";

function bundleWithStep(stepName: string): ContextBundle {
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
	};
}

describe("selectRecipe", () => {
	it.each([
		["Run npm test", "npm-ci-test"],
		["Run npm run test", "npm-ci-test"],
		["Run npm run build", "npm-ci-build"],
		["Run yarn test", "yarn-test"],
		["Run pnpm run test", "pnpm-test"],
	])("maps %s to %s", (stepName, expectedRecipe) => {
		expect(selectRecipe(bundleWithStep(stepName))?.id).toBe(expectedRecipe);
	});

	it("matches across multiple failed jobs", () => {
		const bundle = bundleWithStep("Compile native code");
		const firstJob = bundle.failedJobs[0];
		if (!firstJob) {
			throw new Error("test fixture must contain a failed job");
		}
		bundle.failedJobs.push({
			...firstJob,
			jobId: 2,
			failedSteps: [
				{ number: 3, name: "Run npm run build", conclusion: "failure" },
			],
		});
		expect(selectRecipe(bundle)?.id).toBe("npm-ci-build");
	});

	it("returns undefined when no recipe matches", () => {
		expect(selectRecipe(bundleWithStep("Run cargo test"))).toBeUndefined();
	});

	it("uses a valid explicit override regardless of step names", () => {
		expect(
			selectRecipe(bundleWithStep("Run cargo test"), "pnpm-test")?.id,
		).toBe("pnpm-test");
	});

	it("returns undefined for an invalid explicit override", () => {
		expect(
			selectRecipe(bundleWithStep("Run npm test"), "does-not-exist"),
		).toBeUndefined();
	});

	it("keeps every built-in recipe command-compatible with a default image", () => {
		for (const recipe of RECIPES) {
			expect(recipe.image).toMatch(/^node:/);
			expect(recipe.command).not.toBe("");
		}
	});
});
