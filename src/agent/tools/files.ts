import { z } from "zod";
import type { RepoFiles } from "../repo-files.ts";
import type { ToolHandler } from "./types.ts";
import { parseToolInput, toolInputSchema, truncate } from "./types.ts";

const FILE_RESULT_CAP = 10_000;
const LIST_RESULT_CAP = 4_000;

const readFileInput = z.object({
	path: z.string().describe("File path relative to the repository root"),
	startLine: z
		.number()
		.int()
		.min(0)
		.optional()
		.describe("First line to include (0-based)"),
	endLine: z.number().int().min(0).optional().describe("End line (exclusive)"),
});

const listFilesInput = z.object({
	path: z
		.string()
		.optional()
		.describe("Directory path relative to the repository root (default: root)"),
});

/** Core of read_file, exported for direct unit testing. */
export async function readRepoFile(
	repoFiles: RepoFiles,
	input: z.infer<typeof readFileInput>,
): Promise<string> {
	const content = await repoFiles.readFile(input.path);
	if (input.startLine === undefined && input.endLine === undefined) {
		return truncate(content, FILE_RESULT_CAP);
	}
	const lines = content.split("\n");
	const start = Math.max(0, input.startLine ?? 0);
	const end = Math.min(lines.length, input.endLine ?? lines.length);
	if (end <= start) {
		throw new Error(`empty range: ${input.path} has ${lines.length} lines`);
	}
	const body = lines
		.slice(start, end)
		.map((text, offset) => `${start + offset}: ${text}`)
		.join("\n");
	return truncate(body, FILE_RESULT_CAP);
}

/** Core of list_files, exported for direct unit testing. */
export async function listRepoFiles(
	repoFiles: RepoFiles,
	input: z.infer<typeof listFilesInput>,
): Promise<string> {
	const entries = await repoFiles.listFiles(input.path ?? ".");
	if (entries.length === 0) {
		return "(empty directory)";
	}
	return truncate(entries.join("\n"), LIST_RESULT_CAP);
}

export function buildFileTools(repoFiles: RepoFiles): ToolHandler[] {
	return [
		{
			definition: {
				name: "read_file",
				description:
					"Read a source file from the repository at the failing commit, optionally sliced to a line range (0-based, end exclusive).",
				input_schema: toolInputSchema(readFileInput),
			},
			execute: async (input) =>
				readRepoFile(repoFiles, parseToolInput(readFileInput, input)),
		},
		{
			definition: {
				name: "list_files",
				description:
					"List a directory of the repository at the failing commit. Directories are suffixed with /.",
				input_schema: toolInputSchema(listFilesInput),
			},
			execute: async (input) =>
				listRepoFiles(repoFiles, parseToolInput(listFilesInput, input)),
		},
	];
}
