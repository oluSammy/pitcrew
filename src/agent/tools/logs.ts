import { z } from "zod";
import type { ContextBundle, FailedJob } from "../../intake/types.ts";
import type { ToolHandler } from "./types.ts";
import { parseToolInput, toolInputSchema, truncate } from "./types.ts";

// Log tools operate on the pre-processed Stage 1 logs. The full text never
// enters the model's context — only regex matches and explicit slices do.

const SEARCH_RESULT_CAP = 6_000;
const READ_RESULT_CAP = 10_000;
const MAX_PATTERN_CHARS = 200;
const MAX_MATCHES_CAP = 50;
const DEFAULT_MAX_MATCHES = 20;
const CONTEXT_LINES = 2;
const MAX_READ_LINES = 200;

const searchLogsInput = z.object({
	pattern: z
		.string()
		.describe("Case-insensitive regular expression to search for"),
	jobName: z
		.string()
		.optional()
		.describe("Restrict the search to one failed job's log"),
	maxMatches: z
		.number()
		.int()
		.min(1)
		.max(MAX_MATCHES_CAP)
		.optional()
		.describe(`Maximum matches to return (default ${DEFAULT_MAX_MATCHES})`),
});

const readLogLinesInput = z.object({
	jobName: z
		.string()
		.optional()
		.describe("Which failed job's log to read (needed when several exist)"),
	startLine: z.number().int().min(0).describe("First line (0-based)"),
	endLine: z.number().int().min(0).describe("End line (exclusive)"),
});

function jobsWithLogs(bundle: ContextBundle): FailedJob[] {
	return bundle.failedJobs.filter((job) => job.log !== null);
}

function selectJob(bundle: ContextBundle, jobName: string | undefined) {
	const candidates = jobsWithLogs(bundle);
	if (candidates.length === 0) {
		throw new Error("no failed job has a log available");
	}
	if (jobName === undefined) {
		const only = candidates[0];
		if (candidates.length > 1 || !only) {
			throw new Error(
				`several failed jobs have logs — pass jobName: ${candidates.map((j) => `"${j.name}"`).join(", ")}`,
			);
		}
		return only;
	}
	const match = candidates.find((job) => job.name === jobName);
	if (!match) {
		throw new Error(
			`no failed job named "${jobName}" with a log; available: ${candidates.map((j) => `"${j.name}"`).join(", ")}`,
		);
	}
	return match;
}

function sectionNameAt(job: FailedJob, line: number): string {
	const section = job.log?.sections.find(
		(s) => s.startLine <= line && line < s.endLine,
	);
	return section?.name ?? "(unknown section)";
}

/** Core of search_logs, exported for direct unit testing. */
export function searchLogs(
	bundle: ContextBundle,
	input: z.infer<typeof searchLogsInput>,
): string {
	if (input.pattern.length > MAX_PATTERN_CHARS) {
		throw new Error(`pattern is too long (max ${MAX_PATTERN_CHARS} chars)`);
	}
	let regex: RegExp;
	try {
		regex = new RegExp(input.pattern, "i");
	} catch (error) {
		throw new Error(
			`invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const maxMatches = input.maxMatches ?? DEFAULT_MAX_MATCHES;
	const jobs =
		input.jobName === undefined
			? jobsWithLogs(bundle)
			: [selectJob(bundle, input.jobName)];
	if (jobs.length === 0) {
		throw new Error("no failed job has a log available");
	}

	const blocks: string[] = [];
	let matches = 0;
	let totalHits = 0;
	for (const job of jobs) {
		const log = job.log;
		if (!log) {
			continue;
		}
		const lines = log.text.split("\n");
		for (const [i, line] of lines.entries()) {
			if (!regex.test(line)) {
				continue;
			}
			totalHits++;
			if (matches >= maxMatches) {
				continue;
			}
			matches++;
			const start = Math.max(0, i - CONTEXT_LINES);
			const end = Math.min(lines.length, i + CONTEXT_LINES + 1);
			const excerpt = lines
				.slice(start, end)
				.map((text, offset) => {
					const lineNo = start + offset;
					const marker = lineNo === i ? ">" : " ";
					return `${marker} ${lineNo}: ${text}`;
				})
				.join("\n");
			blocks.push(
				`[job "${job.name}", section "${sectionNameAt(job, i)}"]\n${excerpt}`,
			);
		}
	}

	if (totalHits === 0) {
		return `no matches for /${input.pattern}/i`;
	}
	const header =
		totalHits > matches
			? `${totalHits} matches, showing first ${matches}:`
			: `${totalHits} match${totalHits === 1 ? "" : "es"}:`;
	return truncate(`${header}\n\n${blocks.join("\n\n")}`, SEARCH_RESULT_CAP);
}

/** Core of read_log_lines, exported for direct unit testing. */
export function readLogLines(
	bundle: ContextBundle,
	input: z.infer<typeof readLogLinesInput>,
): string {
	const job = selectJob(bundle, input.jobName);
	const log = job.log;
	if (!log) {
		throw new Error(`job "${job.name}" has no log`);
	}
	const lines = log.text.split("\n");
	const start = Math.max(0, Math.min(input.startLine, lines.length));
	const end = Math.min(input.endLine, lines.length, start + MAX_READ_LINES);
	if (end <= start) {
		throw new Error(
			`empty range: log for "${job.name}" has ${lines.length} lines`,
		);
	}
	const body = lines
		.slice(start, end)
		.map((text, offset) => `${start + offset}: ${text}`)
		.join("\n");
	const note =
		input.endLine > end
			? `\n[stopped at line ${end} — ${MAX_READ_LINES}-line limit per call]`
			: "";
	return truncate(`${body}${note}`, READ_RESULT_CAP);
}

export function buildLogTools(bundle: ContextBundle): ToolHandler[] {
	return [
		{
			definition: {
				name: "search_logs",
				description:
					"Search the failed jobs' pre-processed CI logs with a case-insensitive regex. Returns matching lines with line numbers, two lines of context, and the containing log section.",
				input_schema: toolInputSchema(searchLogsInput),
			},
			execute: async (input) =>
				searchLogs(bundle, parseToolInput(searchLogsInput, input)),
		},
		{
			definition: {
				name: "read_log_lines",
				description:
					"Read a specific line range of a failed job's pre-processed CI log (0-based, end exclusive, at most 200 lines per call). Use line numbers from search_logs or the failure windows.",
				input_schema: toolInputSchema(readLogLinesInput),
			},
			execute: async (input) =>
				readLogLines(bundle, parseToolInput(readLogLinesInput, input)),
		},
	];
}
