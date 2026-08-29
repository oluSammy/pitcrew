import type { FailureWindow, LogSection, ProcessedLog } from "./types.ts";

// make CI logs usable
// Pre-processing keeps raw CI logs out of LLM contexts: strip noise, index
// the structure, and pull out small failure-relevant windows. Stage 3 gets a
// search tool over the processed text, plus the windows verbatim.

const ERROR_CONTEXT_BEFORE = 30;
const ERROR_CONTEXT_AFTER = 10;
const STEP_TAIL_LINES = 60;
const FALLBACK_TAIL_LINES = 100;
const MAX_WINDOW_LINES_PER_JOB = 600;
const MIN_TRIMMED_WINDOW_LINES = 5;
const DEDUPE_MIN_RUN = 3;

// CSI (colors, cursor movement) and OSC (terminal titles) escape sequences.
const ANSI_PATTERN =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matching ANSI escapes is the point
	/\u001B(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g;

// GitHub prefixes every job-log line with an ISO-8601 timestamp.
const TIMESTAMP_PREFIX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /;

/** Remove terminal escape sequences (colors, cursor moves, titles). */
export function stripAnsi(text: string): string {
	return text.replace(ANSI_PATTERN, "");
}

/**
 * Remove the leading timestamp from each line. Only strips when the prefix
 * actually matches, so lines without one pass through unchanged.
 */
export function stripTimestamps(lines: string[]): string[] {
	return lines.map((line) => line.replace(TIMESTAMP_PREFIX, ""));
}

/**
 * Collapse runs of 3+ identical lines into one copy plus a "[repeated ×N]"
 * marker. Targets progress spinners and retry loops that bloat CI logs;
 * pairs are left alone since a mere double isn't noise.
 */
export function dedupeConsecutive(lines: string[]): string[] {
	const result: string[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		let runEnd = i + 1;
		while (runEnd < lines.length && lines[runEnd] === line) {
			runEnd++;
		}
		const runLength = runEnd - i;
		if (runLength >= DEDUPE_MIN_RUN) {
			result.push(line, `[repeated ×${runLength}]`);
		} else {
			for (let k = 0; k < runLength; k++) {
				result.push(line);
			}
		}
		i = runEnd;
	}
	return result;
}

/**
 * Index the log's structure using GitHub's ##[group]/##[endgroup] markers
 * (roughly one group per step). Sections are navigational metadata — line
 * ranges into the processed text, no copied content. Lines outside any
 * group land in synthetic "(ungrouped)" sections so every line belongs
 * somewhere.
 */
export function splitSections(lines: string[]): LogSection[] {
	const sections: LogSection[] = [];
	let current: { name: string; startLine: number } | null = null;

	// Push the open section (if non-empty) and reset.
	const close = (endLine: number) => {
		if (current && endLine > current.startLine) {
			sections.push({ ...current, endLine });
		}
		current = null;
	};

	for (const [i, line] of lines.entries()) {
		if (line.startsWith("##[group]")) {
			// A new group implicitly closes the previous one, which also
			// flattens nested groups.
			close(i);
			current = { name: line.slice("##[group]".length), startLine: i };
		} else if (line.startsWith("##[endgroup]")) {
			close(i + 1);
		} else if (current === null) {
			current = { name: "(ungrouped)", startLine: i };
		}
	}
	// An unclosed group (e.g. a truncated log) is closed at end of input.
	close(lines.length);
	return sections;
}

interface Interval {
	start: number;
	end: number;
}

// Merge overlapping/adjacent line ranges so nearby ##[error] markers
// produce one window instead of several near-duplicates.
function mergeIntervals(intervals: Interval[]): Interval[] {
	const sorted = [...intervals].sort((a, b) => a.start - b.start);
	const merged: Interval[] = [];
	for (const interval of sorted) {
		const last = merged[merged.length - 1];
		if (last && interval.start <= last.end) {
			last.end = Math.max(last.end, interval.end);
		} else {
			merged.push({ ...interval });
		}
	}
	return merged;
}

// True when `interval` lies entirely inside one of `covered` — used to skip
// step-tail windows already captured by an error window.
function isCovered(interval: Interval, covered: Interval[]): boolean {
	return covered.some(
		(c) => c.start <= interval.start && interval.end <= c.end,
	);
}

/**
 * Pull out the small, failure-relevant excerpts that Stage 3 will put in
 * the LLM prompt (the full log never goes in whole). Three sources, most
 * specific first:
 *
 * 1. "error-marker": context around each ##[error] line — 30 lines before
 *    (the output leading up to the failure) and 10 after.
 * 2. "failing-step-tail": the last 60 lines of each failed step's section,
 *    unless an error window already covers them.
 * 3. "log-tail": last resort when neither exists — the end of the log,
 *    since failures usually die at the bottom.
 *
 * A 600-line-per-job budget caps the total; see the loop at the end.
 */
export function extractFailureWindows(
	lines: string[],
	sections: LogSection[],
	failedStepNames: string[],
): FailureWindow[] {
	const toWindow = (
		interval: Interval,
		reason: FailureWindow["reason"],
		stepName: string | null,
	): FailureWindow => ({
		reason,
		stepName,
		startLine: interval.start,
		endLine: interval.end,
		text: lines.slice(interval.start, interval.end).join("\n"),
	});

	const errorIntervals = mergeIntervals(
		lines.flatMap((line, i) =>
			line.startsWith("##[error]")
				? [
						{
							start: Math.max(0, i - ERROR_CONTEXT_BEFORE),
							end: Math.min(lines.length, i + 1 + ERROR_CONTEXT_AFTER),
						},
					]
				: [],
		),
	);

	const candidates: FailureWindow[] = errorIntervals.map((interval) =>
		toWindow(interval, "error-marker", null),
	);

	for (const stepName of failedStepNames) {
		// Last matching section wins: re-run steps append later groups.
		const section = [...sections]
			.reverse()
			.find((s) => s.name === stepName || s.name === `Run ${stepName}`);
		if (!section) {
			continue;
		}
		const interval = {
			start: Math.max(section.startLine, section.endLine - STEP_TAIL_LINES),
			end: section.endLine,
		};
		if (!isCovered(interval, errorIntervals)) {
			candidates.push(toWindow(interval, "failing-step-tail", stepName));
		}
	}

	if (candidates.length === 0 && lines.length > 0) {
		candidates.push(
			toWindow(
				{
					start: Math.max(0, lines.length - FALLBACK_TAIL_LINES),
					end: lines.length,
				},
				"log-tail",
				null,
			),
		);
	}

	// Enforce the per-job budget: error windows are most specific, keep them
	// first; trim a window's head (the tail holds the failure) or drop it.
	const budgeted: FailureWindow[] = [];
	let remaining = MAX_WINDOW_LINES_PER_JOB;
	for (const window of candidates) {
		const size = window.endLine - window.startLine;
		if (size <= remaining) {
			budgeted.push(window);
			remaining -= size;
		} else if (remaining >= MIN_TRIMMED_WINDOW_LINES) {
			const startLine = window.endLine - remaining;
			budgeted.push({
				...window,
				startLine,
				text: lines.slice(startLine, window.endLine).join("\n"),
			});
			remaining = 0;
		}
	}
	return budgeted;
}

/**
 * The full preprocessing pipeline for one job's raw log:
 * strip ANSI → split lines → strip timestamps → dedupe → index sections →
 * extract failure windows.
 */
export function preprocessJobLog(
	raw: string,
	failedStepNames: string[],
): ProcessedLog {
	// Order matters: sections and windows are computed on the *final* line
	// array so their line indexes agree with text.split("\n") — consumers
	// (and tests) rely on that invariant.
	const lines = dedupeConsecutive(stripTimestamps(stripAnsi(raw).split("\n")));
	const sections = splitSections(lines);
	return {
		totalLines: lines.length,
		text: lines.join("\n"),
		sections,
		failureWindows: extractFailureWindows(lines, sections, failedStepNames),
	};
}
