import type Anthropic from "@anthropic-ai/sdk";
import type { AgentModel } from "./model.ts";
import { DiagnosisError } from "./model.ts";
import type { ToolRegistry } from "./tools/types.ts";

// The hand-rolled agent loop (proposal §7): model call → tool calls → results
// → repeat, until the agent calls the designated final tool with valid input.
// Generic over the final result so a future investigator is just this loop
// with a different prompt, tool subset, and final report tool.

export interface FinalTool<TFinal> {
	definition: Anthropic.Tool;
	parse(input: unknown): { value: TFinal } | { error: string };
}

export interface AgentBudget {
	/** Maximum model calls before the loop forces a final answer. */
	maxTurns: number;
	/** Maximum accumulated input+output tokens before forcing. */
	maxTotalTokens: number;
}

export interface AgentUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
}

export interface AgentLoopConfig<TFinal> {
	system: string;
	initialUserMessage: string;
	/** Executable tools. The final tool is separate and never executed. */
	tools: ToolRegistry;
	finalTool: FinalTool<TFinal>;
	budget: AgentBudget;
	maxTokensPerCall?: number;
}

export interface AgentLoopResult<TFinal> {
	value: TFinal;
	turns: number;
	toolCalls: number;
	usage: AgentUsage;
	/** True when the final answer was forced by budget exhaustion. */
	budgetExhausted: boolean;
}

const DEFAULT_MAX_TOKENS_PER_CALL = 16_000;
const NUDGE_MESSAGE =
	"Continue your investigation, and when you are done, finish by calling the final tool exactly once.";
const BUDGET_MESSAGE =
	"Your investigation budget is exhausted. Submit your best-effort final answer now, with confidence calibrated to the evidence you actually gathered.";

function isToolUse(
	block: Anthropic.ContentBlock,
): block is Anthropic.ToolUseBlock {
	return block.type === "tool_use";
}

export async function runAgentLoop<TFinal>(
	model: AgentModel,
	config: AgentLoopConfig<TFinal>,
): Promise<AgentLoopResult<TFinal>> {
	const finalName = config.finalTool.definition.name;
	const toolDefinitions = [
		...[...config.tools.values()].map((handler) => handler.definition),
		config.finalTool.definition,
	];
	const messages: Anthropic.MessageParam[] = [
		{ role: "user", content: config.initialUserMessage },
	];
	const usage: AgentUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
	};
	let turns = 0;
	let toolCalls = 0;
	let budgetExhausted = false;
	let forcedAttempts = 0;

	while (true) {
		// Budget gate: past the limits, every remaining call is a forced finish.
		if (
			!budgetExhausted &&
			(turns >= config.budget.maxTurns ||
				usage.inputTokens + usage.outputTokens >= config.budget.maxTotalTokens)
		) {
			budgetExhausted = true;
			messages.push({ role: "user", content: BUDGET_MESSAGE });
		}
		if (budgetExhausted && forcedAttempts >= 2) {
			throw new DiagnosisError(
				`no valid final answer after ${forcedAttempts} forced attempts (budget exhausted at ${turns} turns)`,
			);
		}

		const response = await model.create({
			system: config.system,
			messages,
			tools: toolDefinitions,
			maxTokens: config.maxTokensPerCall ?? DEFAULT_MAX_TOKENS_PER_CALL,
			toolChoice: budgetExhausted
				? { type: "tool", name: finalName }
				: undefined,
		});
		turns++;
		if (budgetExhausted) {
			forcedAttempts++;
		}
		usage.inputTokens += response.usage.input_tokens;
		usage.outputTokens += response.usage.output_tokens;
		usage.cacheReadInputTokens += response.usage.cache_read_input_tokens ?? 0;
		usage.cacheCreationInputTokens +=
			response.usage.cache_creation_input_tokens ?? 0;

		if (response.stop_reason === "refusal") {
			throw new DiagnosisError(
				`model refused to continue${response.stop_details ? `: ${response.stop_details.explanation ?? response.stop_details.category ?? ""}` : ""}`,
			);
		}

		// The final tool wins over anything else in the same turn.
		const finalUse = response.content
			.filter(isToolUse)
			.find((block) => block.name === finalName);
		if (finalUse) {
			const parsed = config.finalTool.parse(finalUse.input);
			if ("value" in parsed) {
				return {
					value: parsed.value,
					turns,
					toolCalls,
					usage,
					budgetExhausted,
				};
			}
			messages.push({ role: "assistant", content: response.content });
			messages.push({
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: finalUse.id,
						content: parsed.error,
						is_error: true,
					},
				],
			});
			continue;
		}

		const toolUses = response.content.filter(isToolUse);
		if (response.stop_reason === "tool_use" && toolUses.length > 0) {
			messages.push({ role: "assistant", content: response.content });
			const results: Anthropic.ToolResultBlockParam[] = [];
			// Sequential on purpose: sandbox commands must not interleave.
			for (const use of toolUses) {
				toolCalls++;
				const handler = config.tools.get(use.name);
				if (!handler) {
					results.push({
						type: "tool_result",
						tool_use_id: use.id,
						content: `unknown tool: ${use.name}`,
						is_error: true,
					});
					continue;
				}
				try {
					results.push({
						type: "tool_result",
						tool_use_id: use.id,
						content: await handler.execute(use.input),
					});
				} catch (error) {
					results.push({
						type: "tool_result",
						tool_use_id: use.id,
						content: error instanceof Error ? error.message : String(error),
						is_error: true,
					});
				}
			}
			messages.push({ role: "user", content: results });
			continue;
		}

		// end_turn or max_tokens without a final answer: nudge and keep going.
		messages.push({ role: "assistant", content: response.content });
		messages.push({ role: "user", content: NUDGE_MESSAGE });
	}
}
