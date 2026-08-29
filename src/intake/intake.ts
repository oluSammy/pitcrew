// the orchestrator that assembles the bundle
import type {
	CompareResult,
	GitHubApi,
	JobInfo,
	WorkflowRunInfo,
} from "../github/api.ts";
import { GitHubApiError } from "../github/api.ts";
import type { FailureEvent, RepoConfig } from "../types.ts";
import { preprocessJobLog } from "./logs.ts";
import type { ContextBundle, FailedJob } from "./types.ts";

export type IntakeResult =
	| { kind: "bundle"; bundle: ContextBundle }
	| { kind: "skipped"; reason: string };

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out"]);
const RECENT_COMMIT_COUNT = 20;

// Runs, jobs, and steps all share the same conclusion vocabulary; anything
// else ("success", "cancelled", "skipped", or null = still running) is not
// worth triaging.
function isFailed(conclusion: string | null): conclusion is string {
	return conclusion !== null && FAILED_CONCLUSIONS.has(conclusion);
}

// ".github/workflows/ci.yml" → "ci.yml", the name users put in the
// ignoreWorkflows config.
function workflowFileName(workflowPath: string): string {
	return workflowPath.split("/").at(-1) ?? workflowPath;
}

/**
 * Download one failed job's raw log and pre-process it (see logs.ts). The
 * failed step names are passed along so the preprocessor knows which log
 * sections deserve failure windows.
 */
async function fetchJobLog(
	github: GitHubApi,
	owner: string,
	repo: string,
	job: JobInfo,
): Promise<Pick<FailedJob, "log" | "logError">> {
	try {
		const raw = await github.getJobLog(owner, repo, job.jobId);
		const failedStepNames = job.steps
			.filter((step) => isFailed(step.conclusion))
			.map((step) => step.name);
		return { log: preprocessJobLog(raw, failedStepNames), logError: null };
	} catch (error) {
		// Logs expire (90-day default retention) — degrade, don't abort.
		if (error instanceof GitHubApiError) {
			return { log: null, logError: `${error.status}: ${error.message}` };
		}
		throw error;
	}
}

/**
 * Build "what changed since CI last worked" — the most valuable input to
 * diagnosis. Three strategies, best first:
 *
 * 1. "last-green": compare the newest successful run of this workflow on
 *    this branch against the failing SHA. A green run on the *same* SHA is
 *    recorded as flake evidence instead of a diff.
 * 2. "parent-fallback": no green run exists (new branch, fork PR) or the
 *    compare failed (force-push) — use the head commit's own diff.
 * 3. "none": nothing worked; empty diff with an explanatory note.
 *
 * baseKind records which strategy produced the diff, i.e. how much Stage 3
 * should trust it.
 */
async function assembleDiff(
	github: GitHubApi,
	owner: string,
	repo: string,
	run: WorkflowRunInfo,
): Promise<ContextBundle["diff"]> {
	const emptyCompare: CompareResult = {
		files: [],
		totalCommits: 0,
		truncated: false,
	};

	let lastGreen: WorkflowRunInfo | undefined;
	if (run.headBranch !== null) {
		try {
			const greens = await github.listSuccessfulRuns(
				owner,
				repo,
				run.workflowId,
				run.headBranch,
			);
			lastGreen = greens.find((green) => green.runNumber < run.runNumber);
		} catch (error) {
			if (!(error instanceof GitHubApiError)) {
				throw error;
			}
		}
	}

	if (lastGreen) {
		if (lastGreen.headSha === run.headSha) {
			return {
				baseKind: "last-green",
				baseSha: lastGreen.headSha,
				baseRunId: lastGreen.runId,
				note: "a prior run of this workflow succeeded on the same SHA — possible flake",
				...emptyCompare,
			};
		}
		try {
			const compare = await github.compareCommits(
				owner,
				repo,
				lastGreen.headSha,
				run.headSha,
			);
			return {
				baseKind: "last-green",
				baseSha: lastGreen.headSha,
				baseRunId: lastGreen.runId,
				note: null,
				...compare,
			};
		} catch (error) {
			// Base SHA can be unreachable (force-push); fall through to fallback.
			if (!(error instanceof GitHubApiError)) {
				throw error;
			}
		}
	}

	try {
		const compare = await github.getCommitDiff(owner, repo, run.headSha);
		return {
			baseKind: "parent-fallback",
			baseSha: null,
			baseRunId: null,
			note: `no usable prior successful run of this workflow on branch ${run.headBranch ?? "(unknown)"}; using the head commit's own diff`,
			...compare,
		};
	} catch (error) {
		if (!(error instanceof GitHubApiError)) {
			throw error;
		}
		return {
			baseKind: "none",
			baseSha: null,
			baseRunId: null,
			note: `could not assemble any diff: ${error.message}`,
			...emptyCompare,
		};
	}
}

/**
 * Stage 1 of the pipeline: given a pointer to a failed workflow run, fetch
 * everything later stages need and assemble it into a ContextBundle.
 *
 * Error philosophy: fatal at the core, degradable at the edges. If the run
 * itself can't be fetched nothing is possible, so that throws; a missing
 * log, diff, or YAML just leaves a gap (with a recorded reason) in an
 * otherwise usable bundle.
 *
 * @param event  Which run to triage; headSha, when present, acts as a guard.
 * @param config Per-repo policy; only ignoreWorkflows matters here.
 * @param github GitHub port — the Octokit adapter in production, a fake in
 *               tests.
 */
export async function assembleContext(
	event: FailureEvent,
	config: RepoConfig,
	github: GitHubApi,
): Promise<IntakeResult> {
	const { owner, repo } = event;
	const run = await github.getWorkflowRun(owner, repo, event.runId);

	// Three early-exit gates. Each returns "skipped" — a normal, reportable
	// outcome — rather than throwing.

	// Gate 1: repo owners can exempt workflows (by file name or display
	// name) via config.
	const fileName = workflowFileName(run.workflowPath);
	if (
		config.ignoreWorkflows.includes(fileName) ||
		config.ignoreWorkflows.includes(run.name)
	) {
		return {
			kind: "skipped",
			reason: `workflow "${fileName}" is in ignoreWorkflows`,
		};
	}

	// Gate 2: only triage runs that actually failed.
	if (!isFailed(run.conclusion)) {
		return {
			kind: "skipped",
			reason:
				run.conclusion === null
					? `run ${run.runId} is still in progress`
					: `run ${run.runId} concluded "${run.conclusion}", not a failure`,
		};
	}

	// Gate 3: if the caller said which SHA it expects, don't diagnose a
	// different commit (stale trigger, re-pointed run).
	if (event.headSha && event.headSha !== run.headSha) {
		return {
			kind: "skipped",
			reason: `head SHA mismatch: event has ${event.headSha}, run has ${run.headSha}`,
		};
	}

	// Everything after this only spends effort on the jobs that failed.
	const jobs = await github.listJobsForRun(owner, repo, event.runId);
	const failedJobInfos = jobs.filter((job) => isFailed(job.conclusion));

	// The four context sources are independent of each other, so they fetch
	// concurrently: per-job logs, the diff, the workflow YAML ("dynamic"
	// means the workflow isn't a repo file), and recent branch history.
	// The .catch handlers turn expected API misses into gaps, not crashes.
	const [jobLogs, diff, workflowYaml, recentCommits] = await Promise.all([
		Promise.all(
			failedJobInfos.map((job) => fetchJobLog(github, owner, repo, job)),
		),
		assembleDiff(github, owner, repo, run),
		run.workflowPath === "dynamic"
			? Promise.resolve(null)
			: github
					.getFileContent(owner, repo, run.workflowPath, run.headSha)
					.catch((error: unknown) => {
						if (error instanceof GitHubApiError) {
							return null;
						}
						throw error;
					}),
		github
			.listRecentCommits(
				owner,
				repo,
				run.headBranch ?? run.headSha,
				RECENT_COMMIT_COUNT,
			)
			.catch((error: unknown) => {
				if (error instanceof GitHubApiError) {
					return [];
				}
				throw error;
			}),
	]);

	// A run can fail with zero failed jobs (e.g. a workflow-file error);
	// the bundle is still valid — the YAML and diff carry the signal.
	const failedJobs: FailedJob[] = failedJobInfos.map((job, i) => ({
		jobId: job.jobId,
		name: job.name,
		conclusion: job.conclusion ?? "failure",
		failedSteps: job.steps
			.filter((step) => isFailed(step.conclusion))
			.map((step) => ({
				number: step.number,
				name: step.name,
				conclusion: step.conclusion ?? "failure",
			})),
		log: jobLogs[i]?.log ?? null,
		logError: jobLogs[i]?.logError ?? null,
	}));

	return {
		kind: "bundle",
		bundle: {
			bundleVersion: 1,
			capturedAt: new Date().toISOString(),
			repo: { owner, repo },
			run: {
				runId: run.runId,
				name: run.name,
				workflowPath: run.workflowPath,
				conclusion: run.conclusion,
				headSha: run.headSha,
				headBranch: run.headBranch,
				event: run.event,
				runAttempt: run.runAttempt,
				htmlUrl: run.htmlUrl,
			},
			failedJobs,
			diff,
			workflowYaml,
			recentCommits,
		},
	};
}
