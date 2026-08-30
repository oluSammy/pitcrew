import type { ContextBundle } from "../intake/types.ts";
import type { SandboxRunner } from "../sandbox/runner.ts";
import type { ReproductionResult } from "../sandbox/types.ts";
import type { Verdict } from "../types.ts";
import type { AgentBudget, AgentUsage } from "./loop.ts";
import { runAgentLoop } from "./loop.ts";
import type { AgentModel } from "./model.ts";
import { DIAGNOSIS_SYSTEM_PROMPT, renderContextDigest } from "./prompts.ts";
import type { RepoFilesFactory } from "./repo-files.ts";
import { buildDiagnosisTools } from "./tools/index.ts";
import { submitVerdictTool } from "./verdict.ts";

export type DiagnosisBudget = AgentBudget;

// Operator knobs, deliberately not part of RepoConfig: that type mirrors the
// user-facing .github/pitcrew.yml, while budgets belong to whoever pays for
// the tokens. Token-denominated so the core never needs a price table.
export const defaultDiagnosisBudget: DiagnosisBudget = {
	maxTurns: 24,
	maxTotalTokens: 600_000,
};

export interface DiagnoseOptions {
	bundle: ContextBundle;
	reproduction: ReproductionResult;
	sandbox: SandboxRunner;
	repoFiles: RepoFilesFactory;
	budget?: DiagnosisBudget;
	commandTimeoutMs?: number;
}

export interface DiagnosisResult {
	verdict: Verdict;
	turns: number;
	toolCalls: number;
	usage: AgentUsage;
	budgetExhausted: boolean;
}

/**
 * Stage 3 of the pipeline: run the diagnosis agent over the assembled
 * context and reproduction evidence, producing a structured verdict.
 *
 * Milestone A is a single loop with every tool; the Milestone B seam is that
 * an investigator is just runAgentLoop with a narrower prompt, tool subset,
 * and final report tool — this function then becomes the coordinator.
 */
export async function diagnose(
	model: AgentModel,
	options: DiagnoseOptions,
): Promise<DiagnosisResult> {
	const tools = buildDiagnosisTools({
		bundle: options.bundle,
		reproduction: options.reproduction,
		sandbox: options.sandbox,
		repoFiles: options.repoFiles({
			owner: options.bundle.repo.owner,
			repo: options.bundle.repo.repo,
			ref: options.bundle.run.headSha,
		}),
		commandTimeoutMs: options.commandTimeoutMs,
	});

	try {
		const result = await runAgentLoop(model, {
			system: DIAGNOSIS_SYSTEM_PROMPT,
			initialUserMessage: renderContextDigest(
				options.bundle,
				options.reproduction,
			),
			tools: tools.registry,
			finalTool: submitVerdictTool(),
			budget: options.budget ?? defaultDiagnosisBudget,
		});
		return {
			verdict: result.value,
			turns: result.turns,
			toolCalls: result.toolCalls,
			usage: result.usage,
			budgetExhausted: result.budgetExhausted,
		};
	} finally {
		await tools.dispose();
	}
}
