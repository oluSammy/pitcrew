import type {
	SandboxRunner,
	SandboxStartOptions,
} from "../../src/sandbox/runner.ts";
import type { CommandResult, SandboxHandle } from "../../src/sandbox/types.ts";

export function commandResult(
	command: string,
	exitCode: number | null,
	timedOut = false,
): CommandResult {
	return {
		command,
		exitCode,
		stdout: "",
		stderr: "",
		durationMs: 25,
		timedOut,
	};
}

/** Scripted SandboxRunner: returns queued results in exec order. */
export class FakeSandboxRunner implements SandboxRunner {
	startCalls: SandboxStartOptions[] = [];
	execCalls: string[] = [];
	stopCalls = 0;
	startError?: Error;
	execError?: Error;

	constructor(private readonly results: CommandResult[]) {}

	async start(options: SandboxStartOptions): Promise<SandboxHandle> {
		this.startCalls.push(options);
		if (this.startError) {
			throw this.startError;
		}
		return { id: "sandbox-1" };
	}

	async exec(_handle: SandboxHandle, command: string): Promise<CommandResult> {
		this.execCalls.push(command);
		if (this.execError) {
			throw this.execError;
		}
		const result = this.results[this.execCalls.length - 1];
		if (!result) {
			throw new Error(`no fake result for ${command}`);
		}
		return result;
	}

	async stop(): Promise<void> {
		this.stopCalls += 1;
	}
}
