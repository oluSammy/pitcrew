import { Octokit, RequestError } from "octokit";
import type {
	CommitInfo,
	CompareResult,
	GitHubApi,
	JobInfo,
	WorkflowRunInfo,
} from "./api.ts";
import { GitHubApiError } from "./api.ts";

// GitHub caps compare responses at 300 files; past that the list is silently
// partial, so we surface it as `truncated` instead of paginating.
const COMPARE_FILES_CAP = 300;

// Octokit's RequestError never escapes this module; intake code only ever
// sees GitHubApiError.
function translateError(error: unknown): never {
	if (error instanceof RequestError) {
		throw new GitHubApiError(error.message, error.status ?? null);
	}
	throw error;
}

type RunData = {
	id: number;
	name?: string | null;
	workflow_id: number;
	path?: string;
	conclusion: string | null;
	head_sha: string;
	head_branch: string | null;
	event: string;
	run_attempt?: number;
	run_number: number;
	run_started_at?: string | null;
	html_url: string;
};

function toRunInfo(run: RunData): WorkflowRunInfo {
	return {
		runId: run.id,
		name: run.name ?? "(unnamed workflow)",
		workflowId: run.workflow_id,
		workflowPath: run.path ?? "dynamic",
		conclusion: run.conclusion,
		headSha: run.head_sha,
		headBranch: run.head_branch,
		event: run.event,
		runAttempt: run.run_attempt ?? 1,
		runNumber: run.run_number,
		runStartedAt: run.run_started_at ?? null,
		htmlUrl: run.html_url,
	};
}

type CompareFiles =
	| {
			filename: string;
			status: string;
			additions: number;
			deletions: number;
			patch?: string;
	  }[]
	| undefined;

function toCompareResult(
	files: CompareFiles,
	totalCommits: number,
): CompareResult {
	const mapped = (files ?? []).map((file) => ({
		filename: file.filename,
		status: file.status,
		additions: file.additions,
		deletions: file.deletions,
		patch: file.patch ?? null,
	}));
	return {
		files: mapped,
		totalCommits,
		truncated: mapped.length >= COMPARE_FILES_CAP,
	};
}

/**
 * The production GitHubApi implementation: a thin adapter over Octokit.
 * Each method is deliberately dumb — call one endpoint, map the response
 * fields, translate errors. Decision logic belongs in intake, where it can
 * be tested against a fake.
 *
 * @param token Fine-grained PAT (dev mode) or, later, a GitHub App
 *              installation token. Needs Actions:Read + Contents:Read.
 */
export function createGitHubClient(token: string): GitHubApi {
	const octokit = new Octokit({ auth: token });

	return {
		async getWorkflowRun(owner, repo, runId): Promise<WorkflowRunInfo> {
			try {
				const { data } = await octokit.rest.actions.getWorkflowRun({
					owner,
					repo,
					run_id: runId,
				});
				return toRunInfo(data);
			} catch (error) {
				translateError(error);
			}
		},

		async listJobsForRun(owner, repo, runId): Promise<JobInfo[]> {
			try {
				// paginate() follows Link headers, so runs with >100 jobs
				// (big matrices) come back complete. filter: "latest" limits
				// results to the newest attempt when a run was re-run.
				const jobs = await octokit.paginate(
					octokit.rest.actions.listJobsForWorkflowRun,
					{ owner, repo, run_id: runId, filter: "latest", per_page: 100 },
				);
				return jobs.map((job) => ({
					jobId: job.id,
					name: job.name,
					conclusion: job.conclusion,
					steps: (job.steps ?? []).map((step) => ({
						number: step.number,
						name: step.name,
						conclusion: step.conclusion,
					})),
				}));
			} catch (error) {
				translateError(error);
			}
		},

		async getJobLog(owner, repo, jobId): Promise<string> {
			try {
				// Responds 302 to a short-lived signed URL; fetch follows the
				// redirect, so at runtime `data` is the plain-text log even
				// though the generated type says otherwise.
				const { data } =
					await octokit.rest.actions.downloadJobLogsForWorkflowRun({
						owner,
						repo,
						job_id: jobId,
					});
				return typeof data === "string" ? data : String(data);
			} catch (error) {
				translateError(error);
			}
		},

		async listSuccessfulRuns(
			owner,
			repo,
			workflowId,
			branch,
		): Promise<WorkflowRunInfo[]> {
			try {
				// The numeric workflow id is used (not the file path) because
				// dynamically-created runs report their path as "dynamic".
				// One page of 30 is plenty for a last-green lookup.
				const { data } = await octokit.rest.actions.listWorkflowRuns({
					owner,
					repo,
					workflow_id: workflowId,
					branch,
					status: "success",
					per_page: 30,
					exclude_pull_requests: true,
				});
				return data.workflow_runs.map(toRunInfo);
			} catch (error) {
				translateError(error);
			}
		},

		async compareCommits(
			owner,
			repo,
			baseSha,
			headSha,
		): Promise<CompareResult> {
			try {
				const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
					owner,
					repo,
					basehead: `${baseSha}...${headSha}`,
					per_page: 1,
				});
				return toCompareResult(data.files, data.total_commits);
			} catch (error) {
				translateError(error);
			}
		},

		async getCommitDiff(owner, repo, sha): Promise<CompareResult> {
			try {
				const { data } = await octokit.rest.repos.getCommit({
					owner,
					repo,
					ref: sha,
				});
				return toCompareResult(data.files, 1);
			} catch (error) {
				translateError(error);
			}
		},

		async getFileContent(owner, repo, path, ref): Promise<string> {
			try {
				const { data } = await octokit.rest.repos.getContent({
					owner,
					repo,
					path,
					ref,
				});
				// getContent returns an array for directories and other shapes
				// for submodules/symlinks; only a real file has content.
				if (Array.isArray(data) || data.type !== "file") {
					throw new GitHubApiError(`${path} at ${ref} is not a file`, null);
				}
				return Buffer.from(data.content, "base64").toString("utf8");
			} catch (error) {
				if (error instanceof GitHubApiError) {
					throw error;
				}
				translateError(error);
			}
		},

		async listRecentCommits(owner, repo, ref, count): Promise<CommitInfo[]> {
			try {
				const { data } = await octokit.rest.repos.listCommits({
					owner,
					repo,
					sha: ref,
					per_page: count,
				});
				return data.map((commit) => ({
					sha: commit.sha,
					author: commit.author?.login ?? commit.commit.author?.name ?? null,
					message: commit.commit.message.split("\n")[0] ?? "",
					date: commit.commit.author?.date ?? null,
				}));
			} catch (error) {
				translateError(error);
			}
		},
	};
}
