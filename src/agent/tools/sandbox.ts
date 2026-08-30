import { z } from "zod";
import type { ContextBundle } from "../../intake/types.ts";
import { checkCommand } from "../../sandbox/allowlist.ts";
import type { SandboxRunner } from "../../sandbox/runner.ts";
import type { ReproductionResult, SandboxHandle } from "../../sandbox/types.ts";
import type { ToolHandler } from "./types.ts";
import { parseToolInput, tail, toolInputSchema } from "./types.ts";

const STDOUT_TAIL_CAP = 8_000;
const STDERR_TAIL_CAP = 4_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const FALLBACK_IMAGE = "node:20-bookworm";

const runCommandInput = z.object({
	command: z
		.string()
		.describe('The command to run in the sandbox, e.g. "npm ci" or "npm test"'),
});

export interface RunCommandTool {
	handler: ToolHandler;
	/** Stop the sandbox if one was started. Safe to call multiple times. */
	dispose(): Promise<void>;
}

/**
 * run_command: allowlisted execution in a fresh sandbox at the failing SHA.
 * The sandbox starts lazily on the first allowed command and is reused for
 * the rest of the diagnosis; a start failure degrades to an error result the
 * agent can read (log-only diagnosis keeps working without Docker).
 */
export function createRunCommandTool(context: {
	bundle: ContextBundle;
	reproduction: ReproductionResult;
	sandbox: SandboxRunner;
	commandTimeoutMs?: number;
}): RunCommandTool {
	const timeoutMs = context.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
	let handle: SandboxHandle | undefined;

	const ensureSandbox = async (): Promise<SandboxHandle> => {
		if (handle) {
			return handle;
		}
		try {
			handle = await context.sandbox.start({
				owner: context.bundle.repo.owner,
				repo: context.bundle.repo.repo,
				ref: context.bundle.run.headSha,
				image: context.reproduction.image ?? FALLBACK_IMAGE,
			});
		} catch (error) {
			throw new Error(
				`sandbox unavailable: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		return handle;
	};

	return {
		handler: {
			definition: {
				name: "run_command",
				description:
					"Run an allowlisted command (npm/yarn/pnpm install and test/build scripts) in an isolated container holding a fresh checkout of the failing commit. Run the install step before tests. Commands outside the allowlist are denied.",
				input_schema: toolInputSchema(runCommandInput),
			},
			execute: async (input) => {
				const { command } = parseToolInput(runCommandInput, input);
				const decision = checkCommand(command);
				if (!decision.allowed) {
					throw new Error(
						`command denied by sandbox policy: ${decision.reason}`,
					);
				}
				const sandboxHandle = await ensureSandbox();
				const result = await context.sandbox.exec(sandboxHandle, command, {
					timeoutMs,
				});
				const status = result.timedOut
					? `TIMED OUT after ${timeoutMs}ms`
					: `exit code ${result.exitCode ?? "unknown"}`;
				const stdout = result.stdout.trim();
				const stderr = result.stderr.trim();
				return [
					`${command} → ${status} (${result.durationMs}ms)`,
					stdout ? `--- stdout ---\n${tail(stdout, STDOUT_TAIL_CAP)}` : "",
					stderr ? `--- stderr ---\n${tail(stderr, STDERR_TAIL_CAP)}` : "",
				]
					.filter(Boolean)
					.join("\n");
			},
		},

		async dispose() {
			if (handle) {
				const toStop = handle;
				handle = undefined;
				await context.sandbox.stop(toStop).catch(() => undefined);
			}
		},
	};
}
