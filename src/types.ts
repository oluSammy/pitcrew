import { z } from "zod";

export const classificationSchema = z.enum([
	"regression",
	"flaky",
	"dependency",
	"environment",
	"infra",
	"config",
]);

export type Classification = z.infer<typeof classificationSchema>;

// The structured verdict the diagnosis synthesizer must produce.
// See PROJECT-PROPOSAL.md §4.2 Stage 3.
export const verdictSchema = z.object({
	classification: classificationSchema,
	confidence: z.number().min(0).max(1),
	rootCause: z.string(),
	failingTest: z.string().nullable(),
	introducedBy: z.string().nullable(),
	fixProposed: z.boolean(),
	fixSummary: z.string().nullable(),
	suggestedOwner: z.string().nullable(),
});

export type Verdict = z.infer<typeof verdictSchema>;

export interface FailureEvent {
	owner: string;
	repo: string;
	runId: number;
	// Optional guard: when set, intake verifies it matches the run's head SHA.
	headSha?: string;
}

// Per-repo policy loaded from .github/pitcrew.yml, with safe defaults.
// See PROJECT-PROPOSAL.md §4.4.
export interface RepoConfig {
	mode: "comment-only" | "pr" | "dry-run";
	maxDiffLines: number;
	confidenceThreshold: number;
	ignoreWorkflows: string[];
	reproRecipe?: string;
	reproImage?: string;
}

export const defaultRepoConfig: RepoConfig = {
	mode: "comment-only",
	maxDiffLines: 100,
	confidenceThreshold: 0.8,
	ignoreWorkflows: [],
};

export type PipelineOutcome =
	| { kind: "fix-pr"; prUrl: string; verdict: Verdict }
	| { kind: "diagnosis-comment"; commentUrl: string; verdict: Verdict }
	| { kind: "dry-run"; verdict: Verdict }
	| { kind: "skipped"; reason: string };
