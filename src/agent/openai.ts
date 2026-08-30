import type Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { AgentModel, ModelRequest } from "./model.ts";

// AgentModel adapter for OpenAI. The port speaks Anthropic message shapes
// (its lingua franca), so this file is a two-way translation: ModelRequest →
// chat-completions params, completion → a synthesized Anthropic.Message. The
// loop, tools, and prompts never know which provider ran.

export const DEFAULT_OPENAI_MODEL = "gpt-5-mini";

export interface OpenAIModelOptions {
	/** Defaults to the SDK's environment resolution (OPENAI_API_KEY). */
	apiKey?: string;
	model?: string;
}

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ChatTool = OpenAI.Chat.Completions.ChatCompletionFunctionTool;

function textOf(
	content: string | Anthropic.ToolResultBlockParam["content"],
): string {
	if (typeof content === "string") {
		return content;
	}
	return (content ?? [])
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("\n");
}

function translateMessage(message: Anthropic.MessageParam): ChatMessage[] {
	if (typeof message.content === "string") {
		return message.role === "user"
			? [{ role: "user", content: message.content }]
			: [{ role: "assistant", content: message.content }];
	}

	if (message.role === "assistant") {
		const text: string[] = [];
		const toolCalls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] =
			[];
		for (const block of message.content) {
			if (block.type === "text") {
				text.push(block.text);
			} else if (block.type === "tool_use") {
				toolCalls.push({
					id: block.id,
					type: "function",
					function: {
						name: block.name,
						arguments: JSON.stringify(block.input ?? {}),
					},
				});
			}
		}
		return [
			{
				role: "assistant",
				content: text.length > 0 ? text.join("\n") : null,
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			},
		];
	}

	// User turns: tool_result blocks become individual `tool` messages (they
	// must directly follow the assistant tool_calls turn); plain text becomes
	// a user message.
	const results: ChatMessage[] = [];
	const text: string[] = [];
	for (const block of message.content) {
		if (block.type === "tool_result") {
			results.push({
				role: "tool",
				tool_call_id: block.tool_use_id,
				content:
					(block.is_error ? "ERROR: " : "") + textOf(block.content ?? ""),
			});
		} else if (block.type === "text") {
			text.push(block.text);
		}
	}
	if (text.length > 0) {
		results.push({ role: "user", content: text.join("\n") });
	}
	return results;
}

/** Pure request translation, exported for unit tests. */
export function toOpenAIRequest(
	request: ModelRequest,
	model: string,
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming {
	const tools: ChatTool[] = request.tools.map((tool) => ({
		type: "function",
		function: {
			name: tool.name,
			description: tool.description ?? "",
			parameters: tool.input_schema as Record<string, unknown>,
			...(tool.strict === true ? { strict: true } : {}),
		},
	}));

	return {
		model,
		max_completion_tokens: request.maxTokens,
		messages: [
			{ role: "system", content: request.system },
			...request.messages.flatMap(translateMessage),
		],
		...(tools.length > 0 ? { tools } : {}),
		...(request.toolChoice?.type === "tool"
			? {
					tool_choice: {
						type: "function" as const,
						function: { name: request.toolChoice.name },
					},
				}
			: {}),
	};
}

function parseArguments(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		// Surface the malformed payload instead of crashing: the final tool's
		// zod parse (or the tool's input validation) turns it into a readable
		// is_error the model can correct.
		return { malformed_arguments: raw };
	}
}

/** Pure response translation, exported for unit tests. */
export function fromOpenAIResponse(
	completion: OpenAI.Chat.Completions.ChatCompletion,
): Anthropic.Message {
	const choice = completion.choices[0];
	if (!choice) {
		throw new Error("OpenAI returned no choices");
	}

	const content: Anthropic.ContentBlock[] = [];
	if (choice.message.content) {
		content.push({
			type: "text",
			text: choice.message.content,
			citations: null,
		});
	}
	for (const call of choice.message.tool_calls ?? []) {
		if (call.type !== "function") {
			continue;
		}
		content.push({
			type: "tool_use",
			id: call.id,
			name: call.function.name,
			input: parseArguments(call.function.arguments),
			caller: { type: "direct" },
		});
	}

	const stopReason: Anthropic.Message["stop_reason"] =
		choice.finish_reason === "tool_calls" || choice.finish_reason === "function_call"
			? "tool_use"
			: choice.finish_reason === "length"
				? "max_tokens"
				: choice.finish_reason === "content_filter"
					? "refusal"
					: "end_turn";

	return {
		id: completion.id,
		type: "message",
		role: "assistant",
		model: completion.model,
		content,
		container: null,
		stop_details: null,
		stop_reason: stopReason,
		stop_sequence: null,
		usage: {
			input_tokens: completion.usage?.prompt_tokens ?? 0,
			output_tokens: completion.usage?.completion_tokens ?? 0,
			cache_read_input_tokens:
				completion.usage?.prompt_tokens_details?.cached_tokens ?? 0,
			cache_creation_input_tokens: 0,
			cache_creation: null,
			inference_geo: null,
			output_tokens_details: null,
			server_tool_use: null,
			service_tier: null,
		},
	};
}

/**
 * The OpenAI-backed AgentModel. Thin like the Anthropic adapter: client
 * ownership and model choice live here; OpenAI's prompt caching is automatic,
 * so the Anthropic adapter's explicit cache breakpoint has no equivalent.
 */
export function createOpenAIAgentModel(
	options: OpenAIModelOptions = {},
): AgentModel {
	const client = new OpenAI(
		options.apiKey ? { apiKey: options.apiKey } : undefined,
	);
	const model = options.model ?? DEFAULT_OPENAI_MODEL;

	return {
		async create(request) {
			const completion = await client.chat.completions.create(
				toOpenAIRequest(request, model),
			);
			return fromOpenAIResponse(completion);
		},
	};
}
