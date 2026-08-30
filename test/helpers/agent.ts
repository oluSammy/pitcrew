import type Anthropic from "@anthropic-ai/sdk";
import type { AgentModel, ModelRequest } from "../../src/agent/model.ts";

export function fakeUsage(
	inputTokens = 100,
	outputTokens = 50,
	cacheRead = 0,
	cacheCreation = 0,
): Anthropic.Usage {
	return {
		input_tokens: inputTokens,
		output_tokens: outputTokens,
		cache_read_input_tokens: cacheRead,
		cache_creation_input_tokens: cacheCreation,
		cache_creation: null,
		inference_geo: null,
		output_tokens_details: null,
		server_tool_use: null,
		service_tier: null,
	};
}

export function assistantText(text: string): Anthropic.TextBlock {
	return { type: "text", text, citations: null };
}

export function assistantToolUse(
	id: string,
	name: string,
	input: unknown,
): Anthropic.ToolUseBlock {
	return { type: "tool_use", id, name, input, caller: { type: "direct" } };
}

export function messageWith(
	content: Anthropic.ContentBlock[],
	options: {
		stopReason?: Anthropic.Message["stop_reason"];
		usage?: Anthropic.Usage;
	} = {},
): Anthropic.Message {
	return {
		id: "msg_fake",
		type: "message",
		role: "assistant",
		model: "claude-opus-5",
		content,
		container: null,
		stop_details: null,
		stop_reason: options.stopReason ?? "end_turn",
		stop_sequence: null,
		usage: options.usage ?? fakeUsage(),
	};
}

/**
 * Scripted AgentModel: returns queued responses in call order and records
 * every request so tests can assert on messages, tools, and tool_choice.
 */
export class FakeAgentModel implements AgentModel {
	requests: ModelRequest[] = [];

	constructor(private readonly responses: Anthropic.Message[]) {}

	async create(request: ModelRequest): Promise<Anthropic.Message> {
		this.requests.push(request);
		const response = this.responses[this.requests.length - 1];
		if (!response) {
			throw new Error(
				`FakeAgentModel exhausted after ${this.requests.length - 1} responses`,
			);
		}
		return response;
	}
}
