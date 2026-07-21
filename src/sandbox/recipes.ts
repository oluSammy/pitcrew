import type { ContextBundle } from "../intake/types.ts";
import type { ReproRecipe } from "./types.ts";

const NODE_IMAGE = "node:20-bookworm";

export const RECIPES: readonly ReproRecipe[] = [
	{
		id: "npm-ci-test",
		image: NODE_IMAGE,
		setupCommands: ["npm ci"],
		command: "npm test",
		stepPatterns: [/\bnpm\s+(?:run\s+)?test\b/i],
	},
	{
		id: "npm-ci-build",
		image: NODE_IMAGE,
		setupCommands: ["npm ci"],
		command: "npm run build",
		stepPatterns: [/\bnpm\s+run\s+build\b/i],
	},
	{
		id: "yarn-test",
		image: NODE_IMAGE,
		setupCommands: ["corepack enable", "yarn install --frozen-lockfile"],
		command: "yarn test",
		stepPatterns: [/\byarn\s+(?:run\s+)?test\b/i],
	},
	{
		id: "pnpm-test",
		image: NODE_IMAGE,
		setupCommands: ["corepack enable", "pnpm install --frozen-lockfile"],
		command: "pnpm test",
		stepPatterns: [/\bpnpm\s+(?:run\s+)?test\b/i],
	},
];

export function getRecipe(recipeId: string): ReproRecipe | undefined {
	return RECIPES.find((recipe) => recipe.id === recipeId);
}

/**
 * Select a fixed reproduction recipe from GitHub's failed-step display names.
 * Explicit overrides are resolved by id and intentionally do not fall back to
 * heuristics when invalid: a typo should be reported, not silently ignored.
 */
export function selectRecipe(
	bundle: ContextBundle,
	overrideId?: string,
): ReproRecipe | undefined {
	if (overrideId) {
		return getRecipe(overrideId);
	}

	const failedStepNames = bundle.failedJobs.flatMap((job) =>
		job.failedSteps.map((step) => step.name),
	);
	return RECIPES.find((recipe) =>
		recipe.stepPatterns.some((pattern) =>
			failedStepNames.some((name) => pattern.test(name)),
		),
	);
}
