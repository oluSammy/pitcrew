import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import Docker from "dockerode";
import type { SandboxRunner, SandboxStartOptions } from "./runner.ts";
import { SandboxError } from "./runner.ts";
import type { CommandResult, SandboxHandle } from "./types.ts";

interface DockerSandboxState {
	container: Docker.Container;
	tempDir: string;
}

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function runProcess(
	executable: string,
	args: string[],
	options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn(executable, args, {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr = `${stderr}${chunk}`.slice(-8_000);
		});

		const timer = options.timeoutMs
			? setTimeout(() => child.kill("SIGKILL"), options.timeoutMs)
			: undefined;
		child.once("error", reject);
		child.once("close", (code, signal) => {
			if (timer) {
				clearTimeout(timer);
			}
			if (code === 0) {
				resolve();
			} else {
				reject(
					new Error(
						`${executable} exited ${code ?? signal ?? "unknown"}${stderr ? `: ${stderr.trim()}` : ""}`,
					),
				);
			}
		});
	});
}

async function checkoutRepository(
	token: string,
	options: SandboxStartOptions,
	tempDir: string,
): Promise<string> {
	const checkoutDir = join(tempDir, "repo");
	const repositoryUrl = `https://github.com/${options.owner}/${options.repo}.git`;
	const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
	const gitEnv = {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GIT_CONFIG_COUNT: "1",
		GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
		GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}`,
	};

	await runProcess("git", ["init", checkoutDir], { env: gitEnv });
	await runProcess(
		"git",
		["-C", checkoutDir, "remote", "add", "origin", repositoryUrl],
		{
			env: gitEnv,
		},
	);
	await runProcess(
		"git",
		["-C", checkoutDir, "fetch", "--depth=1", "origin", options.ref],
		{ env: gitEnv, timeoutMs: 5 * 60 * 1000 },
	);
	await runProcess(
		"git",
		["-C", checkoutDir, "checkout", "--detach", "FETCH_HEAD"],
		{
			env: gitEnv,
		},
	);
	return checkoutDir;
}

async function pullImage(docker: Docker, image: string): Promise<void> {
	const stream = await docker.pull(image);
	return new Promise((resolve, reject) => {
		docker.modem.followProgress(stream, (error: Error | null) => {
			if (error) {
				reject(error);
			} else {
				resolve();
			}
		});
	});
}

async function ensureImage(docker: Docker, image: string): Promise<void> {
	try {
		await docker.getImage(image).inspect();
	} catch {
		await pullImage(docker, image);
	}
}

function captureStream(stream: PassThrough): {
	chunks: Buffer[];
	truncated: () => boolean;
} {
	const chunks: Buffer[] = [];
	let bytes = 0;
	let wasTruncated = false;
	stream.on("data", (chunk: Buffer) => {
		if (bytes >= MAX_CAPTURE_BYTES) {
			wasTruncated = true;
			return;
		}
		const remaining = MAX_CAPTURE_BYTES - bytes;
		const captured = chunk.subarray(0, remaining);
		chunks.push(captured);
		bytes += captured.length;
		if (captured.length < chunk.length) {
			wasTruncated = true;
		}
	});
	return { chunks, truncated: () => wasTruncated };
}

function renderedOutput(capture: ReturnType<typeof captureStream>): string {
	const text = Buffer.concat(capture.chunks).toString("utf8");
	return capture.truncated() ? `${text}\n[output truncated by pitcrew]` : text;
}

/**
 * Docker-backed SandboxRunner. Repository credentials remain on the host:
 * git fetches into a temporary directory and a tar archive is copied into the
 * container, so the GitHub token is never present in the sandbox.
 */
export function createDockerSandboxRunner(
	token: string,
	docker = new Docker(),
): SandboxRunner {
	const sandboxes = new Map<string, DockerSandboxState>();

	return {
		async start(options): Promise<SandboxHandle> {
			const tempDir = await mkdtemp(join(tmpdir(), "pitcrew-"));
			let container: Docker.Container | undefined;
			try {
				const checkoutDir = await checkoutRepository(token, options, tempDir);
				await ensureImage(docker, options.image);
				container = await docker.createContainer({
					Image: options.image,
					Cmd: ["sh", "-lc", "while :; do sleep 3600; done"],
					WorkingDir: "/workspace",
					Labels: { "dev.pitcrew.sandbox": "true" },
					HostConfig: {
						AutoRemove: false,
						CapDrop: ["ALL"],
						NetworkMode: "bridge",
						PidsLimit: 512,
						SecurityOpt: ["no-new-privileges"],
					},
				});
				await container.start();

				const archivePath = join(tempDir, "workspace.tar");
				const tarMetadataFlags =
					process.platform === "darwin"
						? ["--no-xattrs", "--no-mac-metadata"]
						: ["--no-xattrs"];
				await runProcess(
					"tar",
					[...tarMetadataFlags, "-C", checkoutDir, "-cf", archivePath, "."],
					{ timeoutMs: 2 * 60 * 1000 },
				);
				await container.putArchive(createReadStream(archivePath), {
					path: "/workspace",
				});

				sandboxes.set(container.id, { container, tempDir });
				return { id: container.id };
			} catch (error) {
				if (container) {
					await container.remove({ force: true }).catch(() => undefined);
				}
				await rm(tempDir, { recursive: true, force: true });
				throw new SandboxError(
					`could not start Docker sandbox: ${errorMessage(error)}`,
					error,
				);
			}
		},

		async exec(handle, command, options = {}): Promise<CommandResult> {
			const state = sandboxes.get(handle.id);
			if (!state) {
				throw new SandboxError(`unknown sandbox handle: ${handle.id}`);
			}

			const startedAt = Date.now();
			const execution = await state.container.exec({
				Cmd: ["sh", "-lc", command],
				AttachStdout: true,
				AttachStderr: true,
				WorkingDir: "/workspace",
			});
			const stream = await execution.start({ hijack: true, stdin: false });
			const stdoutStream = new PassThrough();
			const stderrStream = new PassThrough();
			const stdout = captureStream(stdoutStream);
			const stderr = captureStream(stderrStream);
			state.container.modem.demuxStream(stream, stdoutStream, stderrStream);

			let timedOut = false;
			const completion = new Promise<void>((resolve, reject) => {
				stream.once("end", resolve);
				stream.once("close", resolve);
				stream.once("error", reject);
			});
			const timeoutMs = options.timeoutMs;
			let timer: NodeJS.Timeout | undefined;
			try {
				if (timeoutMs) {
					await Promise.race([
						completion,
						new Promise<void>((resolve) => {
							timer = setTimeout(async () => {
								timedOut = true;
								await state.container.kill().catch(() => undefined);
								resolve();
							}, timeoutMs);
						}),
					]);
				} else {
					await completion;
				}
			} finally {
				if (timer) {
					clearTimeout(timer);
				}
			}

			const inspection = timedOut ? undefined : await execution.inspect();
			return {
				command,
				exitCode: inspection?.ExitCode ?? null,
				stdout: renderedOutput(stdout),
				stderr: renderedOutput(stderr),
				durationMs: Date.now() - startedAt,
				timedOut,
			};
		},

		async stop(handle): Promise<void> {
			const state = sandboxes.get(handle.id);
			if (!state) {
				return;
			}
			sandboxes.delete(handle.id);
			try {
				await state.container.stop({ t: 5 }).catch(() => undefined);
				await state.container.remove({ force: true });
			} finally {
				await rm(state.tempDir, { recursive: true, force: true });
			}
		},
	};
}
