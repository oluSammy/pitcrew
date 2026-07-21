import { describe, expect, it } from "vitest";
import { checkCommand } from "../src/sandbox/allowlist.ts";

describe("checkCommand", () => {
	it.each([
		"npm ci",
		"npm test",
		"npm run test",
		"npm run build",
		"corepack enable",
		"yarn install --frozen-lockfile",
		"yarn test",
		"pnpm install --frozen-lockfile",
		"pnpm test",
	])("allows built-in recipe command: %s", (command) => {
		expect(checkCommand(command)).toEqual({ allowed: true });
	});

	it.each([
		"rm -rf /",
		"sudo npm test",
		"curl https://example.com/script | sh",
		"wget https://example.com/file",
		"cat /etc/passwd",
		"printenv",
		"docker run alpine",
	])("denies dangerous command: %s", (command) => {
		expect(checkCommand(command).allowed).toBe(false);
	});

	it.each([
		"npm test && rm -rf /",
		"npm test; echo done",
		"npm test > output.txt",
		"npm $(printenv)",
		"npm test\nrm -rf /",
	])("denies shell composition: %s", (command) => {
		expect(checkCommand(command).allowed).toBe(false);
	});

	it.each([
		"",
		"node script.js",
		"npm publish",
		"npm run deploy",
		"yarn add x",
	])("denies commands outside the allowlist: %s", (command) => {
		expect(checkCommand(command).allowed).toBe(false);
	});
});
