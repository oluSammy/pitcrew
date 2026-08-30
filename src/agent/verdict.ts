import { z } from "zod";
import { type Verdict, verdictSchema } from "../types.ts";
import type { FinalTool } from "./loop.ts";
import { toolInputSchema } from "./tools/types.ts";

export const SUBMIT_VERDICT_TOOL_NAME = "submit_verdict";

/**
 * The diagnosis loop's final tool, single-sourced from verdictSchema so the
 * API contract and the persisted-artifact contract cannot drift. `strict`
 * makes the API validate the input server-side; the zod parse is defense in
 * depth (and what the fake-model tests exercise).
 */
export function submitVerdictTool(): FinalTool<Verdict> {
	return {
		definition: {
			name: SUBMIT_VERDICT_TOOL_NAME,
			description:
				"Submit your final diagnosis verdict. Call exactly once, when your investigation is complete. classification routes downstream behavior; confidence is the probability that classification and rootCause are correct; introducedBy is a full commit SHA from the evidence or null; fixSummary is required when fixProposed is true.",
			strict: true,
			input_schema: toolInputSchema(verdictSchema),
		},
		parse(input) {
			const parsed = verdictSchema.safeParse(input);
			if (!parsed.success) {
				return { error: `invalid verdict: ${z.prettifyError(parsed.error)}` };
			}
			return { value: parsed.data };
		},
	};
}
