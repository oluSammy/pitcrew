import { z } from "zod";

// The Stage 1 output contract: everything later stages need, in one bundle.
// Bundles are also snapshotted to disk (pitcrew run --out) and become
// pitcrew-bench fixtures — hence zod, so fixture loads validate on parse.

// A small, prompt-ready excerpt of a log. `reason` says how it was found:
// context around a ##[error] marker, the tail of a failed step's section,
// or the end of the log as a last resort. See logs.ts extractFailureWindows.
export const failureWindowSchema = z.object({
	reason: z.enum(["error-marker", "failing-step-tail", "log-tail"]),
	stepName: z.string().nullable(),
	// Line ranges index into ProcessedLog.text.split("\n"); end is exclusive.
	startLine: z.number(),
	endLine: z.number(),
	text: z.string(),
});

export type FailureWindow = z.infer<typeof failureWindowSchema>;

export const logSectionSchema = z.object({
	name: z.string(),
	startLine: z.number(),
	endLine: z.number(),
});

export type LogSection = z.infer<typeof logSectionSchema>;

export const processedLogSchema = z.object({
	totalLines: z.number(),
	// Full processed log — the Stage 3 log-search tool queries this text;
	// it never enters an LLM context whole.
	text: z.string(),
	sections: z.array(logSectionSchema),
	failureWindows: z.array(failureWindowSchema),
});

export type ProcessedLog = z.infer<typeof processedLogSchema>;

export const failedJobSchema = z.object({
	jobId: z.number(),
	name: z.string(),
	conclusion: z.string(),
	failedSteps: z.array(
		z.object({
			number: z.number(),
			name: z.string(),
			conclusion: z.string(),
		}),
	),
	log: processedLogSchema.nullable(),
	logError: z.string().nullable(),
});

export type FailedJob = z.infer<typeof failedJobSchema>;

export const diffFileSchema = z.object({
	filename: z.string(),
	status: z.string(),
	additions: z.number(),
	deletions: z.number(),
	patch: z.string().nullable(),
});

export const contextBundleSchema = z.object({
	bundleVersion: z.literal(1),
	capturedAt: z.string(),
	repo: z.object({
		owner: z.string(),
		repo: z.string(),
	}),
	run: z.object({
		runId: z.number(),
		name: z.string(),
		workflowPath: z.string(),
		conclusion: z.string(),
		headSha: z.string(),
		headBranch: z.string().nullable(),
		event: z.string(),
		runAttempt: z.number(),
		htmlUrl: z.string(),
	}),
	failedJobs: z.array(failedJobSchema),
	diff: z.object({
		baseKind: z.enum(["last-green", "parent-fallback", "none"]),
		baseSha: z.string().nullable(),
		baseRunId: z.number().nullable(),
		note: z.string().nullable(),
		files: z.array(diffFileSchema),
		totalCommits: z.number(),
		truncated: z.boolean(),
	}),
	workflowYaml: z.string().nullable(),
	recentCommits: z.array(
		z.object({
			sha: z.string(),
			author: z.string().nullable(),
			message: z.string(),
			date: z.string().nullable(),
		}),
	),
});

export type ContextBundle = z.infer<typeof contextBundleSchema>;
