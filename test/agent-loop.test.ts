import { describe, expect, it } from "vitest";
import { runAgentLoop } from "../src/agent/loop.ts";
import { DiagnosisError } from "../src/agent/model.ts";
import type { ToolHandler, ToolRegistry } from "../src/agent/tools/types.ts";
import { submitVerdictTool } from "../src/agent/verdict.ts";
import type { Verdict } from "../src/types.ts";
import {
	assistantText,
	assistantToolUse,
	FakeAgentModel,
	fakeUsage,
	messageWith,
} from "./helpers/agent.ts";

const verdict: Verdict = {
	classification: "regression",
	confidence: 0.85,
	rootCause: "assertion flipped",
	failingTest: "test/foo.test.ts > breaks",
	introducedBy: "abc123",
	fixProposed: false,
	fixSummary: null,
	suggestedOwner: null,
};

function echoTool(log: unknown[] = []): ToolHandler {
	return {
		definition: {
			name: "echo",
			description: "echoes",
			input_schema: { type: "object" },
		},
		execute: async (input) => {
			log.push(input);
			return `echo: ${JSON.stringify(input)}`;
		},
	};
}

function registryOf(...handlers: ToolHandler[]): ToolRegistry {
	return new Map(handlers.map((h) => [h.definition.name, h]));
}

function loopConfig(tools: ToolRegistry) {
	return {
		system: "system prompt",
		initialUserMessage: "digest",
		tools,
		finalTool: submitVerdictTool(),
		budget: { maxTurns: 10, maxTotalTokens: 1_000_000 },
	};
}

const submitTurn = messageWith(
	[assistantToolUse("final", "submit_verdict", verdict)],
	{ stopReason: "tool_use" },
);

describe("runAgentLoop", () => {
	it("dispatches a tool call, feeds the result back, and returns the verdict", async () => {
		const inputs: unknown[] = [];
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t1", "echo", { q: "hi" })], {
				stopReason: "tool_use",
			}),
			submitTurn,
		]);

		const result = await runAgentLoop(
			model,
			loopConfig(registryOf(echoTool(inputs))),
		);

		expect(result.value).toEqual(verdict);
		expect(result.turns).toBe(2);
		expect(result.toolCalls).toBe(1);
		expect(result.budgetExhausted).toBe(false);
		expect(inputs).toEqual([{ q: "hi" }]);
		// Second request: digest, assistant turn, then ONE user message with the result.
		const second = model.requests[1];
		expect(second?.messages).toHaveLength(3);
		const toolResults = second?.messages[2]?.content;
		expect(toolResults).toEqual([
			{
				type: "tool_result",
				tool_use_id: "t1",
				content: 'echo: {"q":"hi"}',
			},
		]);
	});

	it("executes parallel tool calls and returns all results in one user message", async () => {
		const model = new FakeAgentModel([
			messageWith(
				[
					assistantToolUse("t1", "echo", { n: 1 }),
					assistantToolUse("t2", "echo", { n: 2 }),
				],
				{ stopReason: "tool_use" },
			),
			submitTurn,
		]);

		const result = await runAgentLoop(
			model,
			loopConfig(registryOf(echoTool())),
		);

		expect(result.toolCalls).toBe(2);
		const results = model.requests[1]?.messages[2]?.content;
		expect(Array.isArray(results)).toBe(true);
		if (Array.isArray(results)) {
			expect(results.map((r) => "tool_use_id" in r && r.tool_use_id)).toEqual([
				"t1",
				"t2",
			]);
		}
	});

	it("returns is_error for an unknown tool and keeps going", async () => {
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t1", "nope", {})], {
				stopReason: "tool_use",
			}),
			submitTurn,
		]);

		const result = await runAgentLoop(
			model,
			loopConfig(registryOf(echoTool())),
		);

		expect(result.value).toEqual(verdict);
		const results = model.requests[1]?.messages[2]?.content;
		expect(results).toEqual([
			{
				type: "tool_result",
				tool_use_id: "t1",
				content: "unknown tool: nope",
				is_error: true,
			},
		]);
	});

	it("converts a throwing handler into an is_error result", async () => {
		const boom: ToolHandler = {
			definition: {
				name: "boom",
				description: "",
				input_schema: { type: "object" },
			},
			execute: async () => {
				throw new Error("backend unavailable");
			},
		};
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t1", "boom", {})], {
				stopReason: "tool_use",
			}),
			submitTurn,
		]);

		const result = await runAgentLoop(model, loopConfig(registryOf(boom)));

		expect(result.value).toEqual(verdict);
		const results = model.requests[1]?.messages[2]?.content;
		expect(results).toEqual([
			{
				type: "tool_result",
				tool_use_id: "t1",
				content: "backend unavailable",
				is_error: true,
			},
		]);
	});

	it("rejects an invalid verdict with zod issues, then accepts a corrected one", async () => {
		const model = new FakeAgentModel([
			messageWith(
				[
					assistantToolUse("bad", "submit_verdict", {
						classification: "regression",
					}),
				],
				{ stopReason: "tool_use" },
			),
			submitTurn,
		]);

		const result = await runAgentLoop(model, loopConfig(registryOf()));

		expect(result.value).toEqual(verdict);
		const retryResults = model.requests[1]?.messages[2]?.content;
		expect(Array.isArray(retryResults)).toBe(true);
		if (Array.isArray(retryResults)) {
			const block = retryResults[0];
			expect(block && "is_error" in block && block.is_error).toBe(true);
			expect(block && "content" in block ? block.content : "").toContain(
				"invalid verdict",
			);
		}
	});

	it("nudges after an end_turn without a verdict", async () => {
		const model = new FakeAgentModel([
			messageWith([assistantText("thinking out loud")], {
				stopReason: "end_turn",
			}),
			submitTurn,
		]);

		const result = await runAgentLoop(model, loopConfig(registryOf()));

		expect(result.value).toEqual(verdict);
		const nudge = model.requests[1]?.messages[2];
		expect(nudge?.role).toBe("user");
		expect(nudge?.content).toContain("final tool");
	});

	it("forces a final answer when maxTurns is exhausted", async () => {
		const chatter = () =>
			messageWith([assistantToolUse("t", "echo", {})], {
				stopReason: "tool_use",
			});
		const model = new FakeAgentModel([chatter(), chatter(), submitTurn]);

		const result = await runAgentLoop(model, {
			...loopConfig(registryOf(echoTool())),
			budget: { maxTurns: 2, maxTotalTokens: 1_000_000 },
		});

		expect(result.value).toEqual(verdict);
		expect(result.budgetExhausted).toBe(true);
		const forced = model.requests[2];
		expect(forced?.toolChoice).toEqual({
			type: "tool",
			name: "submit_verdict",
		});
		const lastMessage = forced?.messages[forced.messages.length - 1];
		expect(lastMessage?.content).toContain("budget");
	});

	it("forces a final answer when the token budget is exhausted", async () => {
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t", "echo", {})], {
				stopReason: "tool_use",
				usage: fakeUsage(90_000, 20_000),
			}),
			submitTurn,
		]);

		const result = await runAgentLoop(model, {
			...loopConfig(registryOf(echoTool())),
			budget: { maxTurns: 10, maxTotalTokens: 100_000 },
		});

		expect(result.budgetExhausted).toBe(true);
		expect(model.requests[1]?.toolChoice).toEqual({
			type: "tool",
			name: "submit_verdict",
		});
	});

	it("throws DiagnosisError when forced attempts keep failing", async () => {
		const invalid = () =>
			messageWith([assistantToolUse("bad", "submit_verdict", {})], {
				stopReason: "tool_use",
			});
		const model = new FakeAgentModel([invalid(), invalid(), invalid()]);

		await expect(
			runAgentLoop(model, {
				...loopConfig(registryOf()),
				budget: { maxTurns: 0, maxTotalTokens: 1_000_000 },
			}),
		).rejects.toThrow(DiagnosisError);
		expect(model.requests).toHaveLength(2);
	});

	it("accumulates usage across calls", async () => {
		const model = new FakeAgentModel([
			messageWith([assistantToolUse("t", "echo", {})], {
				stopReason: "tool_use",
				usage: fakeUsage(100, 10, 40, 7),
			}),
			messageWith([assistantToolUse("final", "submit_verdict", verdict)], {
				stopReason: "tool_use",
				usage: fakeUsage(200, 20, 60, 3),
			}),
		]);

		const result = await runAgentLoop(
			model,
			loopConfig(registryOf(echoTool())),
		);

		expect(result.usage).toEqual({
			inputTokens: 300,
			outputTokens: 30,
			cacheReadInputTokens: 100,
			cacheCreationInputTokens: 10,
		});
	});

	it("throws DiagnosisError on a refusal", async () => {
		const model = new FakeAgentModel([
			messageWith([], { stopReason: "refusal" }),
		]);

		await expect(runAgentLoop(model, loopConfig(registryOf()))).rejects.toThrow(
			DiagnosisError,
		);
	});
});
