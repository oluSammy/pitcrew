import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { checkoutRepository } from "../sandbox/checkout.ts";

// Host-side, read-only view of the repository at the failing SHA, for the
// diagnosis agent's file tools. Kept separate from the sandbox so source
// reading works even when Docker is unavailable (log-only diagnosis) and the
// container allowlist never needs cat/ls.

export interface RepoFilesTarget {
	owner: string;
	repo: string;
	ref: string;
}

export interface RepoFiles {
	/** UTF-8 content of one file, addressed relative to the repo root. */
	readFile(path: string): Promise<string>;
	/** Entries of one directory; directories are suffixed with "/". */
	listFiles(dirPath: string): Promise<string[]>;
	/** Remove any temporary checkout. Safe to call multiple times. */
	dispose(): Promise<void>;
}

export type RepoFilesFactory = (target: RepoFilesTarget) => RepoFiles;

/**
 * Fallback for callers with no checkout capability: the file tools stay
 * registered but every use degrades to a readable error, keeping diagnosis
 * log-only instead of failing.
 */
export const unavailableRepoFiles: RepoFilesFactory = () => ({
	async readFile() {
		throw new Error("repository files are not available in this run");
	},
	async listFiles() {
		throw new Error("repository files are not available in this run");
	},
	async dispose() {},
});

/**
 * RepoFiles over a directory on disk. Contents are untrusted: every path is
 * confined to the root, including through symlinks. Exported separately from
 * the checkout wiring so the confinement logic is testable without git.
 */
export function createDirectoryRepoFiles(
	root: () => Promise<string>,
	cleanup: () => Promise<void> = async () => {},
): RepoFiles {
	// Confine `path` to the root: reject lexical escapes up front, then
	// re-check after resolving symlinks (the repo may contain hostile ones).
	const confine = async (path: string): Promise<string> => {
		const rootDir = await root();
		const resolved = resolve(rootDir, path);
		if (resolved !== rootDir && !resolved.startsWith(rootDir + sep)) {
			throw new Error(`path escapes the repository: ${path}`);
		}
		const [realResolved, realRoot] = await Promise.all([
			realpath(resolved),
			realpath(rootDir),
		]);
		if (realResolved !== realRoot && !realResolved.startsWith(realRoot + sep)) {
			throw new Error(`path escapes the repository: ${path}`);
		}
		return realResolved;
	};

	return {
		async readFile(path) {
			return readFile(await confine(path), "utf8");
		},

		async listFiles(dirPath) {
			const entries = await readdir(await confine(dirPath), {
				withFileTypes: true,
			});
			return entries
				.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
				.sort();
		},

		dispose: cleanup,
	};
}

/**
 * RepoFiles backed by the same host-side git checkout the Docker sandbox
 * uses. The clone is lazy (first read) and removed on dispose.
 */
export function createCheckoutRepoFiles(token: string): RepoFilesFactory {
	return (target) => {
		let tempDir: string | undefined;
		let checkoutDir: Promise<string> | undefined;

		return createDirectoryRepoFiles(
			() => {
				checkoutDir ??= (async () => {
					tempDir = await mkdtemp(join(tmpdir(), "pitcrew-files-"));
					return checkoutRepository(token, target, tempDir);
				})();
				return checkoutDir;
			},
			async () => {
				if (tempDir) {
					await rm(tempDir, { recursive: true, force: true });
					tempDir = undefined;
					checkoutDir = undefined;
				}
			},
		);
	};
}
