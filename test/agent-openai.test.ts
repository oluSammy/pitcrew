import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../src/agent/model.ts";
import { fromOpenAIResponse, toOpenAIRequest } from "../src/agent/openai.ts";
import { assistantText, assistantToolUse } from "./helpers/agent.ts";

function completionWith(
	message: Partial<OpenAI.Chat.Completions.ChatCompletion.Choice["message"]>,
	options: {
		finishReason?: OpenAI.Chat.Completions.ChatCompletion.Choice["finish_reason"];
		usage?: Partial<OpenAI.Completions.CompletionUsage>;
	} = {},
): OpenAI.Chat.Completions.ChatCompletion {
	return {
		id: "chatcmpl-1",
		object: "chat.completion",
		created: 0,
		model: "gpt-5-mini",
		choices: [
			{
				index: 0,
				finish_reason: options.finishReason ?? "stop",
				logprobs: null,
				message: {
					role: "assistant",
					content: null,
					refusal: null,
					...message,
				},
			},
		],
		usage: {
			prompt_tokens: 100,
			completion_tokens: 20,
			total_tokens: 120,
			...options.usage,
		},
	};
}

const baseRequest: ModelRequest = {
	system: "be helpful",
	messages: [{ role: "user", content: "digest" }],
	tools: [
		{
			name: "search_logs",
			description: "search",
			input_schema: { type: "object", properties: {} },
		},
		{
			name: "submit_verdict",
			description: "final",
			strict: true,
			input_schema: { type: "object", properties: {}, required: [] },
		},
	],
	maxTokens: 1000,
};

describe("toOpenAIRequest", () => {
	it("maps system, tools, strict, and max tokens", () => {
		const request = toOpenAIRequest(baseRequest, "gpt-5-mini");

		expect(request.model).toBe("gpt-5-mini");
		expect(request.max_completion_tokens).toBe(1000);
		expect(request.messages[0]).toEqual({
			role: "system",
			content: "be helpful",
		});
		expect(request.tools).toHaveLength(2);
		const [search, submit] = request.tools ?? [];
		expect(search).toEqual({
			type: "function",
			function: {
				name: "search_logs",
				description: "search",
				parameters: { type: "object", properties: {} },
			},
		});
		expect(
			submit && "function" in submit ? submit.function.strict : undefined,
		).toBe(true);
	});

	it("translates assistant tool_use turns and user tool_result turns", () => {
		const request = toOpenAIRequest(
			{
				...baseRequest,
				messages: [
					{ role: "user", content: "digest" },
					{
						role: "assistant",
						content: [
							assistantText("looking"),
							assistantToolUse("t1", "search_logs", { pattern: "FAIL" }),
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "t1",
								content: "3 matches",
							},
						],
					},
				],
			},
			"gpt-5-mini",
		);

		expect(request.messages.slice(1)).toEqual([
			{ role: "user", content: "digest" },
			{
				role: "assistant",
				content: "looking",
				tool_calls: [
					{
						id: "t1",
						type: "function",
						function: {
							name: "search_logs",
							arguments: '{"pattern":"FAIL"}',
						},
					},
				],
			},
			{ role: "tool", tool_call_id: "t1", content: "3 matches" },
		]);
	});

	it("prefixes error tool results and maps forced tool choice", () => {
		const request = toOpenAIRequest(
			{
				...baseRequest,
				messages: [
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "t1",
								content: "boom",
								is_error: true,
							},
						],
					},
				],
				toolChoice: { type: "tool", name: "submit_verdict" },
			},
			"gpt-5-mini",
		);

		expect(request.messages[1]).toEqual({
			role: "tool",
			tool_call_id: "t1",
			content: "ERROR: boom",
		});
		expect(request.tool_choice).toEqual({
			type: "function",
			function: { name: "submit_verdict" },
		});
	});
});

describe("fromOpenAIResponse", () => {
	it("maps tool calls to tool_use blocks with parsed input", () => {
		const message = fromOpenAIResponse(
			completionWith(
				{
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: {
								name: "search_logs",
								arguments: '{"pattern":"FAIL"}',
							},
						},
					],
				},
				{ finishReason: "tool_calls" },
			),
		);

		expect(message.stop_reason).toBe("tool_use");
		expect(message.content).toEqual([
			{
				type: "tool_use",
				id: "call_1",
				name: "search_logs",
				input: { pattern: "FAIL" },
				caller: { type: "direct" },
			},
		]);
	});

	it("wraps malformed tool arguments instead of crashing", () => {
		const message = fromOpenAIResponse(
			completionWith(
				{
					tool_calls: [
						{
							id: "call_1",
							type: "function",
							function: { name: "search_logs", arguments: "{oops" },
						},
					],
				},
				{ finishReason: "tool_calls" },
			),
		);

		const block = message.content[0];
		expect(block?.type === "tool_use" && block.input).toEqual({
			malformed_arguments: "{oops",
		});
	});

	it("maps text, finish reasons, and usage (incl. cached tokens)", () => {
		const message = fromOpenAIResponse(
			completionWith(
				{ content: "hello" },
				{
					finishReason: "stop",
					usage: {
						prompt_tokens: 500,
						completion_tokens: 50,
						total_tokens: 550,
						prompt_tokens_details: { cached_tokens: 400 },
					},
				},
			),
		);

		expect(message.stop_reason).toBe("end_turn");
		expect(message.content).toEqual([
			{ type: "text", text: "hello", citations: null },
		]);
		expect(message.usage.input_tokens).toBe(500);
		expect(message.usage.output_tokens).toBe(50);
		expect(message.usage.cache_read_input_tokens).toBe(400);
	});

	it("maps length and content_filter finish reasons", () => {
		expect(
			fromOpenAIResponse(completionWith({}, { finishReason: "length" }))
				.stop_reason,
		).toBe("max_tokens");
		expect(
			fromOpenAIResponse(
				completionWith({}, { finishReason: "content_filter" }),
			).stop_reason,
		).toBe("refusal");
	});
});
