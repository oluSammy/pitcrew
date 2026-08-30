import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

// A diagnosis tool: an API-facing definition plus an executor. execute()
// throws on any failure (bad input, unavailable backend) — the loop converts
// throws into is_error tool results, so the agent sees the message and can
// adapt instead of the run dying.
export interface ToolHandler {
	definition: Anthropic.Tool;
	execute(input: unknown): Promise<string>;
}

export type ToolRegistry = Map<string, ToolHandler>;

/** Convert a zod object schema into the Tool input_schema shape. */
export function toolInputSchema(
	schema: z.ZodType,
): Anthropic.Tool["input_schema"] {
	const { $schema: _, ...jsonSchema } = z.toJSONSchema(schema);
	return jsonSchema as Anthropic.Tool["input_schema"];
}

/** Parse tool input, throwing a readable message on schema violations. */
export function parseToolInput<T>(schema: z.ZodType<T>, input: unknown): T {
	const parsed = schema.safeParse(input);
	if (!parsed.success) {
		throw new Error(`invalid tool input: ${z.prettifyError(parsed.error)}`);
	}
	return parsed.data;
}

/** Keep the head of an oversized result, with an explicit marker. */
export function truncate(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	const omitted = text.length - maxChars;
	return `${text.slice(0, maxChars)}\n[truncated by pitcrew — ${omitted} chars omitted; narrow your query]`;
}

/** Keep the tail of an oversized result (failures die at the bottom). */
export function tail(text: string, maxChars: number): string {
	if (text.length <= maxChars) {
		return text;
	}
	const omitted = text.length - maxChars;
	return `[truncated by pitcrew — first ${omitted} chars omitted]\n${text.slice(-maxChars)}`;
}
