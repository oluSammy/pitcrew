import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	dedupeConsecutive,
	extractFailureWindows,
	preprocessJobLog,
	splitSections,
	stripAnsi,
	stripTimestamps,
} from "../src/intake/logs.ts";

// Built with fromCharCode so no raw control characters live in this file.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);

const fixture = readFileSync(
	new URL("./fixtures/job-log-npm-test-failure.txt", import.meta.url),
	"utf8",
);

describe("stripAnsi", () => {
	it("removes color codes", () => {
		expect(stripAnsi(`${ESC}[31mred${ESC}[0m plain`)).toBe("red plain");
	});

	it("removes cursor-movement sequences", () => {
		expect(stripAnsi(`${ESC}[2K${ESC}[1Gprogress`)).toBe("progress");
	});

	it("removes OSC title sequences", () => {
		expect(stripAnsi(`${ESC}]0;my title${BEL}text`)).toBe("text");
	});

	it("leaves plain text untouched", () => {
		expect(stripAnsi("nothing [0m to strip")).toBe("nothing [0m to strip");
	});
});

describe("stripTimestamps", () => {
	it("removes the ISO prefix GitHub adds to each line", () => {
		expect(
			stripTimestamps(["2026-07-01T12:00:05.0000000Z npm test failed"]),
		).toEqual(["npm test failed"]);
	});

	it("leaves lines without a prefix untouched", () => {
		expect(stripTimestamps(["no timestamp here"])).toEqual([
			"no timestamp here",
		]);
	});
});

describe("dedupeConsecutive", () => {
	it("collapses runs of three or more with an annotation", () => {
		expect(dedupeConsecutive(["a", "b", "b", "b", "b", "b", "c"])).toEqual([
			"a",
			"b",
			"[repeated ×5]",
			"c",
		]);
	});

	it("preserves pairs", () => {
		expect(dedupeConsecutive(["a", "a", "b"])).toEqual(["a", "a", "b"]);
	});
});

describe("splitSections", () => {
	it("names sections from group markers and captures ungrouped lines", () => {
		const sections = splitSections([
			"preamble",
			"##[group]Run npm test",
			"output",
			"##[endgroup]",
			"trailing",
		]);
		expect(sections).toEqual([
			{ name: "(ungrouped)", startLine: 0, endLine: 1 },
			{ name: "Run npm test", startLine: 1, endLine: 4 },
			{ name: "(ungrouped)", startLine: 4, endLine: 5 },
		]);
	});

	it("closes an unclosed group at end of input", () => {
		const sections = splitSections(["##[group]Run build", "compiling"]);
		expect(sections).toEqual([{ name: "Run build", startLine: 0, endLine: 2 }]);
	});
});

describe("extractFailureWindows", () => {
	it("builds a window around an error marker", () => {
		const lines = [
			...Array.from({ length: 50 }, (_, i) => `line ${i}`),
			"##[error]Process completed with exit code 1.",
			...Array.from({ length: 20 }, (_, i) => `after ${i}`),
		];
		const windows = extractFailureWindows(lines, [], []);
		expect(windows).toHaveLength(1);
		const window = windows[0];
		expect(window?.reason).toBe("error-marker");
		expect(window?.startLine).toBe(50 - 30);
		expect(window?.endLine).toBe(50 + 1 + 10);
	});

	it("merges overlapping error windows", () => {
		const lines = [
			...Array.from({ length: 40 }, (_, i) => `line ${i}`),
			"##[error]first",
			"##[error]second",
			...Array.from({ length: 20 }, (_, i) => `after ${i}`),
		];
		const windows = extractFailureWindows(lines, [], []);
		expect(windows).toHaveLength(1);
	});

	it("takes the tail of a failing step's section", () => {
		const lines = [
			"##[group]Run npm test",
			...Array.from({ length: 100 }, (_, i) => `test output ${i}`),
			"##[endgroup]",
		];
		const sections = splitSections(lines);
		const windows = extractFailureWindows(lines, sections, ["Run npm test"]);
		expect(windows).toHaveLength(1);
		const window = windows[0];
		expect(window?.reason).toBe("failing-step-tail");
		expect(window?.stepName).toBe("Run npm test");
		expect(window && window.endLine - window.startLine).toBe(60);
	});

	it("falls back to the log tail when nothing else matches", () => {
		const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
		const windows = extractFailureWindows(lines, [], []);
		expect(windows).toHaveLength(1);
		expect(windows[0]?.reason).toBe("log-tail");
		expect(windows[0]?.startLine).toBe(200);
	});

	it("returns nothing for an empty log", () => {
		expect(extractFailureWindows([], [], [])).toEqual([]);
	});

	it("caps total window lines at the per-job budget", () => {
		// 30 well-separated error markers → 30 windows of 41 lines each,
		// far over the 600-line budget.
		const lines: string[] = [];
		for (let i = 0; i < 30; i++) {
			lines.push(...Array.from({ length: 60 }, (_, k) => `filler ${i}-${k}`));
			lines.push(`##[error]failure ${i}`);
		}
		const windows = extractFailureWindows(lines, [], []);
		const total = windows.reduce(
			(sum, w) => sum + (w.endLine - w.startLine),
			0,
		);
		expect(total).toBeLessThanOrEqual(600);
		expect(windows[0]?.reason).toBe("error-marker");
	});
});

describe("preprocessJobLog", () => {
	const processed = preprocessJobLog(fixture, ["Run npm test"]);
	const lines = processed.text.split("\n");

	it("strips timestamps and ANSI from the text", () => {
		expect(processed.text).not.toMatch(/2026-07-01T/);
		expect(processed.text).not.toContain(ESC);
		expect(processed.text).toContain("> pitcrew@0.1.0 test");
	});

	it("collapses the repeated npm warning", () => {
		expect(processed.text).toContain("[repeated ×5]");
	});

	it("finds the step sections", () => {
		expect(processed.sections.map((s) => s.name)).toContain("Run npm test");
	});

	it("extracts a failure window containing the assertion error", () => {
		const errorWindow = processed.failureWindows.find(
			(w) => w.reason === "error-marker",
		);
		expect(errorWindow?.text).toContain("AssertionError: expected 3 to be 4");
	});

	it("keeps section and window indexes consistent with the text", () => {
		expect(processed.totalLines).toBe(lines.length);
		for (const window of processed.failureWindows) {
			expect(window.text).toBe(
				lines.slice(window.startLine, window.endLine).join("\n"),
			);
		}
		for (const section of processed.sections) {
			expect(section.endLine).toBeGreaterThan(section.startLine);
			expect(section.endLine).toBeLessThanOrEqual(lines.length);
		}
	});
});
