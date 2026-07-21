import type { ContextBundle } from "../intake/types.ts";
import { checkCommand } from "./allowlist.ts";
import { selectRecipe } from "./recipes.ts";
import type { SandboxRunner } from "./runner.ts";
import type {
	CommandResult,
	ReproductionResult,
	SandboxHandle,
} from "./types.ts";

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

export interface ReproduceOptions {
	bundle: ContextBundle;
	recipeOverride?: string;
	imageOverride?: string;
	commandTimeoutMs?: number;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function cannotRun(
	reason: string,
	recipeId: string | null,
	image: string | null,
	steps: CommandResult[] = [],
): ReproductionResult {
	return { kind: "cannot-run", recipeId, image, steps, reason };
}

/**
 * Stage 2 orchestration. Expected operational failures are data, not thrown
 * exceptions, so diagnosis can always degrade to log-only analysis.
 */
export async function reproduceFailure(
	runner: SandboxRunner,
	options: ReproduceOptions,
): Promise<ReproductionResult> {
	const recipe = selectRecipe(options.bundle, options.recipeOverride);
	if (!recipe) {
		const reason = options.recipeOverride
			? `unknown reproduction recipe "${options.recipeOverride}"`
			: "no reproduction recipe matched the failed step names";
		return cannotRun(reason, options.recipeOverride ?? null, null);
	}

	const image = options.imageOverride ?? recipe.image;
	const timeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	const steps: CommandResult[] = [];
	let handle: SandboxHandle | undefined;
	let result: ReproductionResult;

	try {
		handle = await runner.start({
			owner: options.bundle.repo.owner,
			repo: options.bundle.repo.repo,
			ref: options.bundle.run.headSha,
			image,
		});

		for (const command of [...recipe.setupCommands, recipe.command]) {
			const decision = checkCommand(command);
			if (!decision.allowed) {
				result = cannotRun(
					`command denied by sandbox policy: ${decision.reason}`,
					recipe.id,
					image,
					steps,
				);
				return result;
			}

			const step = await runner.exec(handle, command, { timeoutMs });
			steps.push(step);

			if (step.timedOut) {
				result = cannotRun(
					`command timed out after ${timeoutMs}ms: ${command}`,
					recipe.id,
					image,
					steps,
				);
				return result;
			}

			const isMainCommand = command === recipe.command;
			if (!isMainCommand && step.exitCode !== 0) {
				result = cannotRun(
					`setup command failed with exit code ${step.exitCode}: ${command}`,
					recipe.id,
					image,
					steps,
				);
				return result;
			}

			if (isMainCommand) {
				result =
					step.exitCode === 0
						? {
								kind: "not-reproduced",
								recipeId: recipe.id,
								image,
								steps,
								reason: `failing command passed in the sandbox: ${command}`,
							}
						: {
								kind: "reproduced",
								recipeId: recipe.id,
								image,
								steps,
								reason: `failing command exited ${step.exitCode}: ${command}`,
							};
				return result;
			}
		}

		result = cannotRun(
			"recipe did not contain a main command",
			recipe.id,
			image,
			steps,
		);
		return result;
	} catch (error) {
		result = cannotRun(
			`sandbox execution failed: ${errorMessage(error)}`,
			recipe.id,
			image,
			steps,
		);
		return result;
	} finally {
		if (handle) {
			try {
				await runner.stop(handle);
			} catch {
				// A teardown failure must not hide the reproduction evidence.
				// The Docker adapter also performs best-effort cleanup itself.
			}
		}
	}
}
