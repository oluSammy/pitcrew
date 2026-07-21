export type CommandDecision =
	| { allowed: true }
	| { allowed: false; reason: string };

const SHELL_SYNTAX = /[;&|><`$()\n\r]/;
const DENIED_CONTENT =
	/(?:^|\s)(?:sudo|su|rm|curl|wget|ssh|scp|nc|ncat|chmod|chown|mount|umount|docker|podman)(?:\s|$)|(?:^|\s)(?:env|printenv)(?:\s|$)|\/(?:etc|proc|sys|dev|var\/run)\//i;

function deny(reason: string): CommandDecision {
	return { allowed: false, reason };
}

/**
 * Pure command-policy boundary used before every sandbox exec.
 *
 * Stage 2 recipes only need package installation and test/build scripts. Keep
 * this deliberately narrower than a general shell: no chaining, expansion,
 * redirection, network tools, privilege changes, or arbitrary npm scripts.
 */
export function checkCommand(command: string): CommandDecision {
	const normalized = command.trim().replace(/\s+/g, " ");
	if (normalized.length === 0) {
		return deny("command is empty");
	}
	if (SHELL_SYNTAX.test(normalized)) {
		return deny("shell operators and expansion are not allowed");
	}
	if (DENIED_CONTENT.test(normalized)) {
		return deny("command contains a denied executable or path");
	}

	const parts = normalized.split(" ");
	const executable = parts[0];
	const args = parts.slice(1);

	switch (executable) {
		case "npm":
			if (args[0] === "ci" && args.length === 1) {
				return { allowed: true };
			}
			if (args[0] === "test" && args.length === 1) {
				return { allowed: true };
			}
			if (
				args[0] === "run" &&
				args.length === 2 &&
				(args[1] === "test" || args[1] === "build")
			) {
				return { allowed: true };
			}
			return deny("npm subcommand is not allowlisted");

		case "yarn":
			if (
				(args[0] === "install" &&
					args.length === 2 &&
					args[1] === "--frozen-lockfile") ||
				(args[0] === "test" && args.length === 1)
			) {
				return { allowed: true };
			}
			return deny("yarn subcommand is not allowlisted");

		case "pnpm":
			if (
				(args[0] === "install" &&
					args.length === 2 &&
					args[1] === "--frozen-lockfile") ||
				(args[0] === "test" && args.length === 1)
			) {
				return { allowed: true };
			}
			return deny("pnpm subcommand is not allowlisted");

		case "corepack":
			return args.length === 1 && args[0] === "enable"
				? { allowed: true }
				: deny("corepack subcommand is not allowlisted");

		default:
			return deny(`executable "${executable}" is not allowlisted`);
	}
}
