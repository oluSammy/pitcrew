export interface ReproRecipe {
	id: string;
	image: string;
	setupCommands: string[];
	command: string;
	stepPatterns: RegExp[];
}

export interface SandboxHandle {
	id: string;
}

export interface CommandResult {
	command: string;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	durationMs: number;
	timedOut: boolean;
}

export type ReproductionOutcomeKind =
	| "reproduced"
	| "not-reproduced"
	| "cannot-run";

export interface ReproductionResult {
	kind: ReproductionOutcomeKind;
	recipeId: string | null;
	image: string | null;
	steps: CommandResult[];
	reason: string;
}
