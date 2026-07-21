import type { CommandResult, SandboxHandle } from "./types.ts";

export interface SandboxStartOptions {
	owner: string;
	repo: string;
	ref: string;
	image: string;
}

export interface SandboxRunner {
	start(options: SandboxStartOptions): Promise<SandboxHandle>;
	exec(
		handle: SandboxHandle,
		command: string,
		options?: { timeoutMs?: number },
	): Promise<CommandResult>;
	stop(handle: SandboxHandle): Promise<void>;
}

export class SandboxError extends Error {
	constructor(
		message: string,
		readonly cause?: unknown,
	) {
		super(message);
		this.name = "SandboxError";
	}
}
