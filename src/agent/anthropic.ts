import Anthropic from "@anthropic-ai/sdk";
import type { AgentModel } from "./model.ts";

export interface AnthropicModelOptions {
	/** Defaults to the SDK's environment resolution (ANTHROPIC_API_KEY). */
	apiKey?: string;
	model?: string;
	effort?: "low" | "medium" | "high" | "xhigh" | "max";
}

export const DEFAULT_MODEL = "claude-opus-5";

/**
 * The production AgentModel: a thin adapter over the Anthropic SDK, the only
 * file that imports it. Deliberately dumb (like octokit.ts/docker.ts): model
 * choice, effort, and caching live here so the loop stays model-agnostic.
 * Thinking is adaptive by default on claude-opus-5, so no thinking config is
 * sent; the SDK retries transient failures itself.
 */
export function createAnthropicAgentModel(
	options: AnthropicModelOptions = {},
): AgentModel {
	const client = new Anthropic(
		options.apiKey ? { apiKey: options.apiKey } : undefined,
	);
	const model = options.model ?? DEFAULT_MODEL;
	const effort = options.effort ?? "high";

	return {
		async create(request) {
			return client.messages.create({
				model,
				max_tokens: request.maxTokens,
				output_config: { effort },
				// A cache breakpoint on the frozen system prompt: every turn
				// re-sends a growing prefix, so later turns read it for ~10% of
				// the input price.
				system: [
					{
						type: "text",
						text: request.system,
						cache_control: { type: "ephemeral" },
					},
				],
				tools: request.tools,
				messages: request.messages,
				...(request.toolChoice ? { tool_choice: request.toolChoice } : {}),
			});
		},
	};
}
