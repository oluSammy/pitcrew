import type { ContextBundle } from "../../intake/types.ts";
import type { SandboxRunner } from "../../sandbox/runner.ts";
import type { ReproductionResult } from "../../sandbox/types.ts";
import type { RepoFiles } from "../repo-files.ts";
import { buildDiffTools } from "./diff.ts";
import { buildFileTools } from "./files.ts";
import { buildLogTools } from "./logs.ts";
import { createRunCommandTool } from "./sandbox.ts";
import type { ToolRegistry } from "./types.ts";

export interface DiagnosisToolContext {
	bundle: ContextBundle;
	reproduction: ReproductionResult;
	sandbox: SandboxRunner;
	repoFiles: RepoFiles;
	commandTimeoutMs?: number;
}

export interface DiagnosisTools {
	registry: ToolRegistry;
	/** Release lazily-acquired resources (sandbox container, checkout dir). */
	dispose(): Promise<void>;
}

export function buildDiagnosisTools(
	context: DiagnosisToolContext,
): DiagnosisTools {
	const runCommand = createRunCommandTool(context);
	const handlers = [
		...buildLogTools(context.bundle),
		...buildDiffTools(context.bundle),
		...buildFileTools(context.repoFiles),
		runCommand.handler,
	];
	const registry: ToolRegistry = new Map(
		handlers.map((handler) => [handler.definition.name, handler]),
	);

	return {
		registry,
		async dispose() {
			await runCommand.dispose();
			await context.repoFiles.dispose().catch(() => undefined);
		},
	};
}
