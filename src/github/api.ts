// Narrow port over the GitHub REST API. Intake code depends on this
// interface, never on Octokit directly — tests inject a hand-written fake,
// and production wires in the Octokit adapter from ./octokit.ts.

export interface WorkflowRunInfo {
	runId: number;
	name: string;
	workflowId: number;
	workflowPath: string;
	conclusion: string | null;
	headSha: string;
	headBranch: string | null;
	event: string;
	runAttempt: number;
	runNumber: number;
	runStartedAt: string | null;
	htmlUrl: string;
}

export interface JobStepInfo {
	number: number;
	name: string;
	conclusion: string | null;
}

export interface JobInfo {
	jobId: number;
	name: string;
	conclusion: string | null;
	steps: JobStepInfo[];
}

export interface DiffFile {
	filename: string;
	status: string;
	additions: number;
	deletions: number;
	patch: string | null;
}

export interface CompareResult {
	files: DiffFile[];
	totalCommits: number;
	truncated: boolean;
}

export interface CommitInfo {
	sha: string;
	author: string | null;
	message: string;
	date: string | null;
}

export interface GitHubApi {
	/** Metadata for a single workflow run. The one fatal-if-missing fetch. */
	getWorkflowRun(
		owner: string,
		repo: string,
		runId: number,
	): Promise<WorkflowRunInfo>;
	/** All jobs of a run's latest attempt, with their steps. */
	listJobsForRun(
		owner: string,
		repo: string,
		runId: number,
	): Promise<JobInfo[]>;
	/** One job's raw log as plain text. Throws once the log has expired. */
	getJobLog(owner: string, repo: string, jobId: number): Promise<string>;
	/** Recent successful runs of a workflow on a branch, newest first. */
	listSuccessfulRuns(
		owner: string,
		repo: string,
		workflowId: number,
		branch: string,
	): Promise<WorkflowRunInfo[]>;
	/** The changed files between two SHAs (base...head). */
	compareCommits(
		owner: string,
		repo: string,
		baseSha: string,
		headSha: string,
	): Promise<CompareResult>;
	/** A single commit's own changed files — the diff fallback. */
	getCommitDiff(
		owner: string,
		repo: string,
		sha: string,
	): Promise<CompareResult>;
	/** A repo file's decoded content at a specific ref. */
	getFileContent(
		owner: string,
		repo: string,
		path: string,
		ref: string,
	): Promise<string>;
	/** The last `count` commits reachable from a branch or SHA. */
	listRecentCommits(
		owner: string,
		repo: string,
		ref: string,
		count: number,
	): Promise<CommitInfo[]>;
}

// The one error type intake code handles. `status` carries the HTTP code
// (404 = not found, 410 = log expired, ...) so callers can decide whether a
// failure is degradable; null means the error wasn't an HTTP response.
export class GitHubApiError extends Error {
	constructor(
		message: string,
		readonly status: number | null,
	) {
		super(message);
		this.name = "GitHubApiError";
	}
}
