import { describe, expect, it } from "vitest";
import { reproduceFailure } from "../src/sandbox/reproduce.ts";
import { testBundle } from "./helpers/bundle.ts";
import { commandResult, FakeSandboxRunner } from "./helpers/sandbox.ts";

describe("reproduceFailure", () => {
	it("classifies a nonzero main command as reproduced", async () => {
		const runner = new FakeSandboxRunner([
			commandResult("npm ci", 0),
			commandResult("npm test", 1),
		]);

		const result = await reproduceFailure(runner, { bundle: testBundle() });

		expect(result.kind).toBe("reproduced");
		expect(result.recipeId).toBe("npm-ci-test");
		expect(result.steps).toHaveLength(2);
		expect(runner.startCalls[0]).toEqual({
			owner: "acme",
			repo: "widgets",
			ref: "bad000",
			image: "node:20-bookworm",
		});
		expect(runner.stopCalls).toBe(1);
	});

	it("classifies a passing main command as not-reproduced", async () => {
		const runner = new FakeSandboxRunner([
			commandResult("npm ci", 0),
			commandResult("npm test", 0),
		]);

		const result = await reproduceFailure(runner, { bundle: testBundle() });

		expect(result.kind).toBe("not-reproduced");
		expect(result.reason).toContain("passed");
		expect(runner.stopCalls).toBe(1);
	});

	it("returns cannot-run when setup fails and does not run the test", async () => {
		const runner = new FakeSandboxRunner([commandResult("npm ci", 127)]);

		const result = await reproduceFailure(runner, { bundle: testBundle() });

		expect(result.kind).toBe("cannot-run");
		expect(result.reason).toContain("setup command failed");
		expect(runner.execCalls).toEqual(["npm ci"]);
		expect(runner.stopCalls).toBe(1);
	});

	it("returns cannot-run when a command times out", async () => {
		const runner = new FakeSandboxRunner([commandResult("npm ci", null, true)]);

		const result = await reproduceFailure(runner, {
			bundle: testBundle(),
			commandTimeoutMs: 50,
		});

		expect(result.kind).toBe("cannot-run");
		expect(result.reason).toContain("50ms");
		expect(runner.stopCalls).toBe(1);
	});

	it("turns runner errors into cannot-run and still tears down", async () => {
		const runner = new FakeSandboxRunner([]);
		runner.execError = new Error("daemon disconnected");

		const result = await reproduceFailure(runner, { bundle: testBundle() });

		expect(result.kind).toBe("cannot-run");
		expect(result.reason).toContain("daemon disconnected");
		expect(runner.stopCalls).toBe(1);
	});

	it("turns start errors into cannot-run without attempting teardown", async () => {
		const runner = new FakeSandboxRunner([]);
		runner.startError = new Error("Docker unavailable");

		const result = await reproduceFailure(runner, { bundle: testBundle() });

		expect(result.kind).toBe("cannot-run");
		expect(result.reason).toContain("Docker unavailable");
		expect(runner.stopCalls).toBe(0);
	});

	it("does not start a sandbox when no recipe matches", async () => {
		const runner = new FakeSandboxRunner([]);

		const result = await reproduceFailure(runner, {
			bundle: testBundle("Run cargo test"),
		});

		expect(result.kind).toBe("cannot-run");
		expect(result.recipeId).toBeNull();
		expect(result.reason).toContain("no reproduction recipe");
		expect(runner.startCalls).toHaveLength(0);
	});

	it("reports an invalid override instead of silently using a heuristic", async () => {
		const runner = new FakeSandboxRunner([]);

		const result = await reproduceFailure(runner, {
			bundle: testBundle(),
			recipeOverride: "typo",
		});

		expect(result.kind).toBe("cannot-run");
		expect(result.reason).toContain('unknown reproduction recipe "typo"');
		expect(runner.startCalls).toHaveLength(0);
	});

	it("passes image overrides to the runner", async () => {
		const runner = new FakeSandboxRunner([
			commandResult("npm ci", 0),
			commandResult("npm test", 1),
		]);

		const result = await reproduceFailure(runner, {
			bundle: testBundle(),
			imageOverride: "node:22-bookworm",
		});

		expect(result.image).toBe("node:22-bookworm");
		expect(runner.startCalls[0]?.image).toBe("node:22-bookworm");
	});
});
