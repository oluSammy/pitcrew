import { z } from "zod";
import type { ContextBundle } from "../../intake/types.ts";
import type { ToolHandler } from "./types.ts";
import { parseToolInput, toolInputSchema, truncate } from "./types.ts";

const PATCH_RESULT_CAP = 10_000;

const readPatchInput = z.object({
	filename: z
		.string()
		.describe("A changed file's path, exactly as listed in the diff summary"),
});

/** Core of read_patch, exported for direct unit testing. */
export function readPatch(
	bundle: ContextBundle,
	input: z.infer<typeof readPatchInput>,
): string {
	const file = bundle.diff.files.find((f) => f.filename === input.filename);
	if (!file) {
		const available = bundle.diff.files.map((f) => f.filename);
		throw new Error(
			available.length === 0
				? "the diff contains no files"
				: `"${input.filename}" is not in the diff; changed files: ${available.join(", ")}`,
		);
	}
	if (file.patch === null) {
		return `no patch available for ${file.filename} (status ${file.status}, +${file.additions}/-${file.deletions} — likely binary or too large)`;
	}
	return truncate(
		`${file.filename} (status ${file.status}, +${file.additions}/-${file.deletions})\n${file.patch}`,
		PATCH_RESULT_CAP,
	);
}

export function buildDiffTools(bundle: ContextBundle): ToolHandler[] {
	return [
		{
			definition: {
				name: "read_patch",
				description:
					"Read the unified diff patch for one file changed between the last-green base and the failing commit. The list of changed files is in the context digest.",
				input_schema: toolInputSchema(readPatchInput),
			},
			execute: async (input) =>
				readPatch(bundle, parseToolInput(readPatchInput, input)),
		},
	];
}
