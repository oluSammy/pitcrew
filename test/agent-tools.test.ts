import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createDirectoryRepoFiles,
	type RepoFiles,
	unavailableRepoFiles,
} from "../src/agent/repo-files.ts";
import { readPatch } from "../src/agent/tools/diff.ts";
import { listRepoFiles, readRepoFile } from "../src/agent/tools/files.ts";
import { readLogLines, searchLogs } from "../src/agent/tools/logs.ts";
import { createRunCommandTool } from "../src/agent/tools/sandbox.ts";
import { tail, truncate } from "../src/agent/tools/types.ts";
import type { ContextBundle, ProcessedLog } from "../src/intake/types.ts";
import type { ReproductionResult } from "../src/sandbox/types.ts";
import { testBundle } from "./helpers/bundle.ts";
import { commandResult, FakeSandboxRunner } from "./helpers/sandbox.ts";

const logLines = [
	"setting up job",
	"installing dependencies",
	"running tests",
	"FAIL test/foo.test.ts",
	"AssertionError: expected 1 to be 2",
	"done",
];

const processedLog: ProcessedLog = {
	totalLines: logLines.length,
	text: logLines.join("\n"),
	sections: [
		{ name: "Set up job", startLine: 0, endLine: 2 },
		{ name: "Run npm test", startLine: 2, endLine: 6 },
	],
	failureWindows: [],
};

function bundleWithLog(): ContextBundle {
	const bundle = testBundle();
	const job = bundle.failedJobs[0];
	if (!job) {
		throw new Error("testBundle has no failed job");
	}
	job.log = processedLog;
	return bundle;
}

const reproduction: ReproductionResult = {
	kind: "reproduced",
	recipeId: "npm-ci-test",
	image: "node:22-bookworm",
	steps: [],
	reason: "failing command exited 1: npm test",
};

describe("searchLogs", () => {
	it("returns matches with line numbers, context, and section names", () => {
		const result = searchLogs(bundleWithLog(), { pattern: "AssertionError" });

		expect(result).toContain('[job "test", section "Run npm test"]');
		expect(result).toContain("> 4: AssertionError: expected 1 to be 2");
		expect(result).toContain("  3: FAIL test/foo.test.ts");
	});

	it("caps the number of matches and reports the total", () => {
		const result = searchLogs(bundleWithLog(), {
			pattern: "\\w",
			maxMatches: 2,
		});

		expect(result).toContain("6 matches, showing first 2:");
	});

	it("rejects an invalid regex with a helpful message", () => {
		expect(() => searchLogs(bundleWithLog(), { pattern: "([" })).toThrow(
			/invalid regular expression/,
		);
	});

	it("reports zero matches explicitly", () => {
		expect(searchLogs(bundleWithLog(), { pattern: "nothingburger" })).toBe(
			"no matches for /nothingburger/i",
		);
	});

	it("fails clearly when no job has a log", () => {
		expect(() => searchLogs(testBundle(), { pattern: "x" })).toThrow(
			/no failed job has a log/,
		);
	});

	it("fails clearly for an unknown job name", () => {
		expect(() =>
			searchLogs(bundleWithLog(), { pattern: "x", jobName: "deploy" }),
		).toThrow(/no failed job named "deploy"/);
	});
});

describe("readLogLines", () => {
	it("returns a numbered slice", () => {
		const result = readLogLines(bundleWithLog(), { startLine: 3, endLine: 5 });

		expect(result).toBe(
			"3: FAIL test/foo.test.ts\n4: AssertionError: expected 1 to be 2",
		);
	});

	it("clamps out-of-range requests", () => {
		const result = readLogLines(bundleWithLog(), {
			startLine: 4,
			endLine: 999,
		});

		expect(result).toContain("5: done");
	});

	it("rejects an empty range", () => {
		expect(() =>
			readLogLines(bundleWithLog(), { startLine: 100, endLine: 200 }),
		).toThrow(/empty range/);
	});
});

describe("readPatch", () => {
	const bundle = testBundle(undefined, {
		diff: {
			baseKind: "last-green",
			baseSha: "aaa",
			baseRunId: 1,
			note: null,
			files: [
				{
					filename: "src/a.ts",
					status: "modified",
					additions: 1,
					deletions: 1,
					patch: "@@ -1 +1 @@\n-old\n+new",
				},
				{
					filename: "big.bin",
					status: "modified",
					additions: 0,
					deletions: 0,
					patch: null,
				},
			],
			totalCommits: 1,
			truncated: false,
		},
	});

	it("returns the patch with file metadata", () => {
		const result = readPatch(bundle, { filename: "src/a.ts" });

		expect(result).toContain("src/a.ts (status modified, +1/-1)");
		expect(result).toContain("+new");
	});

	it("explains a null patch", () => {
		expect(readPatch(bundle, { filename: "big.bin" })).toContain(
			"no patch available for big.bin",
		);
	});

	it("lists changed files for an unknown filename", () => {
		expect(() => readPatch(bundle, { filename: "nope.ts" })).toThrow(
			/changed files: src\/a.ts, big.bin/,
		);
	});

	it("reports an empty diff", () => {
		expect(() => readPatch(testBundle(), { filename: "a" })).toThrow(
			/diff contains no files/,
		);
	});
});

describe("file tools over a real directory", () => {
	let root: string;
	let outside: string;
	let repoFiles: RepoFiles;

	beforeAll(async () => {
		outside = await mkdtemp(join(tmpdir(), "pitcrew-outside-"));
		await writeFile(join(outside, "secret.txt"), "secret");
		root = await mkdtemp(join(tmpdir(), "pitcrew-root-"));
		await writeFile(join(root, "readme.md"), "alpha\nbeta\ngamma");
		await mkdir(join(root, "src"));
		await writeFile(join(root, "src", "a.ts"), "code");
		await symlink(join(outside, "secret.txt"), join(root, "sneaky"));
		repoFiles = createDirectoryRepoFiles(async () => root);
	});

	afterAll(async () => {
		await rm(root, { recursive: true, force: true });
		await rm(outside, { recursive: true, force: true });
	});

	it("reads a file and slices by line range", async () => {
		expect(await readRepoFile(repoFiles, { path: "readme.md" })).toBe(
			"alpha\nbeta\ngamma",
		);
		expect(
			await readRepoFile(repoFiles, {
				path: "readme.md",
				startLine: 1,
				endLine: 2,
			}),
		).toBe("1: beta");
	});

	it("lists a directory with dir suffixes", async () => {
		expect(await listRepoFiles(repoFiles, {})).toEqual(
			["readme.md", "sneaky", "src/"].join("\n"),
		);
	});

	it("rejects .. traversal", async () => {
		await expect(
			readRepoFile(repoFiles, { path: "../outside" }),
		).rejects.toThrow(/escapes the repository/);
	});

	it("rejects symlinks that escape the root", async () => {
		await expect(readRepoFile(repoFiles, { path: "sneaky" })).rejects.toThrow(
			/escapes the repository/,
		);
	});

	it("unavailableRepoFiles degrades with a readable error", async () => {
		const files = unavailableRepoFiles({ owner: "a", repo: "b", ref: "c" });
		await expect(readRepoFile(files, { path: "x" })).rejects.toThrow(
			/not available/,
		);
	});
});

describe("createRunCommandTool", () => {
	it("denies non-allowlisted commands without starting the sandbox", async () => {
		const sandbox = new FakeSandboxRunner([]);
		const tool = createRunCommandTool({
			bundle: bundleWithLog(),
			reproduction,
			sandbox,
		});

		await expect(tool.handler.execute({ command: "rm -rf /" })).rejects.toThrow(
			/denied by sandbox policy/,
		);
		expect(sandbox.startCalls).toHaveLength(0);
	});

	it("starts the sandbox lazily once, at the failing SHA and repro image", async () => {
		const sandbox = new FakeSandboxRunner([
			commandResult("npm ci", 0),
			commandResult("npm test", 1),
		]);
		const tool = createRunCommandTool({
			bundle: bundleWithLog(),
			reproduction,
			sandbox,
		});

		const first = await tool.handler.execute({ command: "npm ci" });
		const second = await tool.handler.execute({ command: "npm test" });

		expect(sandbox.startCalls).toEqual([
			{
				owner: "acme",
				repo: "widgets",
				ref: "bad000",
				image: "node:22-bookworm",
			},
		]);
		expect(first).toContain("npm ci → exit code 0");
		expect(second).toContain("npm test → exit code 1");
	});

	it("falls back to the default image when reproduction has none", async () => {
		const sandbox = new FakeSandboxRunner([commandResult("npm ci", 0)]);
		const tool = createRunCommandTool({
			bundle: bundleWithLog(),
			reproduction: { ...reproduction, image: null },
			sandbox,
		});

		await tool.handler.execute({ command: "npm ci" });

		expect(sandbox.startCalls[0]?.image).toBe("node:20-bookworm");
	});

	it("degrades to an error result when the sandbox cannot start", async () => {
		const sandbox = new FakeSandboxRunner([]);
		sandbox.startError = new Error("no docker daemon");
		const tool = createRunCommandTool({
			bundle: bundleWithLog(),
			reproduction,
			sandbox,
		});

		await expect(tool.handler.execute({ command: "npm ci" })).rejects.toThrow(
			/sandbox unavailable: no docker daemon/,
		);
	});

	it("dispose stops a started sandbox exactly once", async () => {
		const sandbox = new FakeSandboxRunner([commandResult("npm ci", 0)]);
		const tool = createRunCommandTool({
			bundle: bundleWithLog(),
			reproduction,
			sandbox,
		});

		await tool.handler.execute({ command: "npm ci" });
		await tool.dispose();
		await tool.dispose();

		expect(sandbox.stopCalls).toBe(1);
	});

	it("dispose is a no-op when the sandbox never started", async () => {
		const sandbox = new FakeSandboxRunner([]);
		const tool = createRunCommandTool({
			bundle: bundleWithLog(),
			reproduction,
			sandbox,
		});

		await tool.dispose();

		expect(sandbox.stopCalls).toBe(0);
	});
});

describe("truncate and tail", () => {
	it("truncate keeps the head with a marker", () => {
		const result = truncate("abcdefghij", 4);

		expect(result).toContain("abcd");
		expect(result).toContain("6 chars omitted");
	});

	it("tail keeps the end with a marker", () => {
		const result = tail("abcdefghij", 4);

		expect(result).toContain("ghij");
		expect(result).toContain("first 6 chars omitted");
	});

	it("both pass short text through unchanged", () => {
		expect(truncate("short", 100)).toBe("short");
		expect(tail("short", 100)).toBe("short");
	});
});
