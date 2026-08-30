import { spawn } from "node:child_process";
import { join } from "node:path";

// Host-side repository checkout, shared by the Docker sandbox adapter (which
// tars the tree into a container) and the diagnosis agent's file tools (which
// read it directly). Credentials stay on the host in both cases.

export interface CheckoutTarget {
	owner: string;
	repo: string;
	ref: string;
}

export function runProcess(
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

export async function checkoutRepository(
	token: string,
	target: CheckoutTarget,
	tempDir: string,
): Promise<string> {
	const checkoutDir = join(tempDir, "repo");
	const repositoryUrl = `https://github.com/${target.owner}/${target.repo}.git`;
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
		["-C", checkoutDir, "fetch", "--depth=1", "origin", target.ref],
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
