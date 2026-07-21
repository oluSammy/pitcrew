# Plan: Implement Stage 2 — Sandboxed Reproduction

## Context

`pitcrew` is a CLI-based autonomous CI-failure triage agent, built against a 6-stage pipeline described in `PROJECT-PROPOSAL.md` §4.2. Stage 1 (Intake & Context Assembly) is fully implemented and tested: `pitcrew run owner/repo --run-id <id>` fetches a failed workflow run's logs/diff/metadata via Octokit, pre-processes the logs, and assembles a `ContextBundle` — proven end-to-end against a real failure (a checked-in `microsoft/vscode` bundle sample exists in `bundles/`).

Everything past Stage 1 is unimplemented: `src/pipeline.ts`'s `runPipeline()` returns immediately after Stage 1 with `{ kind: "skipped", reason: "intake complete; pipeline stages 2–6 not implemented yet" }`; stages 2–6 exist only as comments. No Docker/sandbox dependency is installed, and the Anthropic SDK (needed for Stage 3+) is installed but entirely unused.

Per `HANDOFF.md`'s explicit Week 1 punch list, the next milestone is **Stage 2 — Sandboxed Reproduction**: spin up a Docker container with the repo checked out at the failing SHA, re-run the failing command via an allowlisted execution primitive, and classify the outcome as `reproduced` / `not-reproduced` / `cannot-run`. This is a prerequisite for Stage 3 (agentic diagnosis) — the diagnosis agent will need real repro evidence, and the sandbox execution primitives built here (`start`/`exec`/`stop`) are the same shape a later `run_command` agent tool will call.

**Scope for this session:** implement the sandbox module, wire it into the pipeline and CLI, cover the orchestration/decision logic with fast, fake-based unit tests (following this repo's existing `GitHubApi` port/adapter/fake pattern — real Docker is never touched in `npm test`), and then perform a live end-to-end verification against a real GitHub Actions failure using the now-available local Docker daemon. Live verification means pushing a CI workflow and a deliberately-broken branch to the real `oluSammy/pitcrew` repo — each push happens only after explicit confirmation.

## Design decisions

- **No workflow-YAML parsing.** Auto-select a reproduction "recipe" (fixed setup + command, e.g. `npm ci` → `npm test`) by matching known command substrings against `bundle.failedJobs[].failedSteps[].name` — GitHub Actions' own auto-generated step names (e.g. `"Run npm test"`) already carry this signal, confirmed in the existing test fixtures. An explicit `--recipe`/`config.reproRecipe` override exists for cases the heuristic misses. Full YAML-driven extraction (matrix builds, composite actions, `uses:` steps) is real scope creep for this milestone and is deferred to when Stage 3's agent can be given a `read_workflow_yaml` tool instead.
- **Fixed default image per recipe** (`node:20-bookworm`), overridable via `--image`/`config.reproImage`. Deriving the image from `actions/setup-node` steps in the YAML is deferred for the same reason as above.
- **Host-side git checkout, not `git clone` inside the container.** Shallow-fetch the repo on the host (which already holds `GITHUB_TOKEN`) into a temp dir, then `tar` + `container.putArchive()` the tree into `/workspace`. This keeps the GitHub token out of the container entirely — the sandbox's network access stays limited to what package installs need (npm/yarn/pnpm registries), matching the proposal's isolation intent more closely than injecting a credential into the container.
- **`SandboxRunner` port/adapter pattern**, mirroring `src/github/api.ts` + `src/github/octokit.ts`: a narrow behavioral interface (`start`/`exec`/`stop`) that orchestration code depends on, a dockerode-backed real implementation, and a hand-written fake for tests — exactly like `GitHubApi`/`createGitHubClient`.
- **Allowlist as a pure, synchronous decision function** (`checkCommand`), checked before every exec. At this stage all commands come from hardcoded recipes so it's defense-in-depth; it becomes the real safety boundary once Stage 3's agent starts choosing commands, unchanged.
- **`reproduceFailure` never throws** — every failure mode (no recipe match, denied command, setup failure, timeout, Docker/checkout error) resolves to a `ReproductionResult` with `kind: "cannot-run"` and a human-readable `reason`. Stage 3 must always receive a result, never an exception, matching the proposal's "degrade gracefully" intent. Container teardown is guaranteed via `finally`.

## Files to add

```
src/sandbox/types.ts       — ReproRecipe, CommandResult, ReproductionResult, SandboxHandle (plain interfaces, not zod — not persisted as bench-fixture data)
src/sandbox/runner.ts      — SandboxRunner port interface + SandboxError
src/sandbox/allowlist.ts   — checkCommand() — denied-pattern + allowed-command-name checks
src/sandbox/recipes.ts     — RECIPES registry (npm-ci-test, npm-ci-build, yarn-test, pnpm-test) + selectRecipe()
src/sandbox/reproduce.ts   — reproduceFailure() — Stage 2 orchestrator; depends only on the SandboxRunner port
src/sandbox/docker.ts      — createDockerSandboxRunner(): SandboxRunner (dockerode-backed; host git/tar checkout + putArchive; exec via demuxed stream; guaranteed stop/remove/tmpdir cleanup)

test/sandbox-recipes.test.ts    — selectRecipe against realistic bundle fixtures (build via assembleContext + a fake GitHubApi, same style as test/intake.test.ts)
test/sandbox-allowlist.test.ts  — checkCommand: each denied pattern, non-allowlisted names, valid commands from every built-in recipe
test/sandbox-reproduce.test.ts  — reproduceFailure against a hand-written fake SandboxRunner: reproduced / not-reproduced / cannot-run (unmatched recipe, denied command, failing setup, timeout, start()-throws), plus an explicit test that stop() is called exactly once on every path except the never-started unmatched-recipe path

SANDBOX.md                 — manual Docker verification runbook (prerequisites: Docker daemon, git, tar on PATH; steps to add a CI workflow, break a test on branch `sandbox-verification`, get a real failed run id, run `pitcrew run` against it, then delete the branch; notes the known gap that this v1 has no enforced network-egress allowlist inside the container, only Docker's default bridge)
```

**Validation branch name:** `sandbox-verification` — disposable, pushed only to generate one real failed run, deleted afterward. Steps documented in `SANDBOX.md` and performed live as part of this session (with confirmation before each push).

**Deliberately-broken test:** on branch `sandbox-verification`, flip the expected value in the "removes ANSI color codes" case inside `test/logs.test.ts` so it asserts an incorrect output. Single-line, trivially-revertible, touches no file involved in `npm ci` — so the setup step stays green and only `npm test` goes red, the exact signature `reproduceFailure` classifies as `reproduced`.

Key interfaces:

```ts
// src/sandbox/runner.ts
export interface SandboxRunner {
  start(options: { owner: string; repo: string; ref: string; image: string }): Promise<SandboxHandle>;
  exec(handle: SandboxHandle, command: string, opts?: { timeoutMs?: number }): Promise<CommandResult>;
  stop(handle: SandboxHandle): Promise<void>;
}

// src/sandbox/types.ts
export type ReproductionOutcomeKind = "reproduced" | "not-reproduced" | "cannot-run";
export interface ReproductionResult {
  kind: ReproductionOutcomeKind;
  recipeId: string | null;
  image: string | null;
  steps: CommandResult[];
  reason: string;
}
```

`reproduceFailure(runner, { bundle, recipeOverride, imageOverride })` selects a recipe, starts the sandbox at `bundle.repo.owner`/`bundle.repo.repo`/`bundle.run.headSha`, runs setup commands then the main command through the allowlist, classifies the outcome by exit code, and always tears down via `finally`.

## Files to modify

- **`src/types.ts`** — add optional `reproRecipe?: string` and `reproImage?: string` to `RepoConfig` (additive, non-breaking; this is also the natural future home for a `.github/pitcrew.yml` `repro:` section).
- **`src/pipeline.ts`** — add `sandbox: SandboxRunner` to `PipelineDeps`, add `onReproductionResult?: (result: ReproductionResult) => void | Promise<void>` to `PipelineHooks`, call `reproduceFailure` after Stage 1 completes, fold the reproduction outcome into the final `skipped` reason (e.g. `"intake + sandbox reproduction complete (sandbox: reproduced — ...); pipeline stages 3–6 not implemented yet"`).
- **`src/cli.ts`** — add `--recipe <id>` and `--image <tag>` options to the `run` command, wire `createDockerSandboxRunner(token)` into `deps.sandbox`, add an `onReproductionResult` hook that prints a summary (recipe, image, each command's exit code/duration, final kind/reason) and, when `--out` is set, writes a sibling `*.repro.json` file.
- **`package.json`** — add `dockerode` (runtime) and `@types/dockerode` (dev) dependencies.
- **`README.md`** — note the new Docker/git/tar prerequisites next to the existing `.env` setup step.

## Sequence of work

1. Add pure modules with no Docker dependency yet: `types.ts`, `runner.ts`, `allowlist.ts`, `recipes.ts` — plus their unit tests. Get these green in isolation.
2. Add `reproduce.ts` + its unit tests against a fake `SandboxRunner`, covering every outcome branch and the teardown guarantee.
3. `npm install dockerode @types/dockerode`; implement `docker.ts` (not unit-tested — mirrors how `github/octokit.ts` has no direct test coverage today).
4. Wire `RepoConfig`, `PipelineDeps`/`PipelineHooks`/Stage 2 call into `pipeline.ts`, and the new CLI flags/hook into `cli.ts`.
5. Run `npm run typecheck`, `npm run lint`, `npm test` — confirm all existing 33 tests plus the new sandbox tests pass, and that nothing in the fast suite touches Docker or the network.
6. Write `SANDBOX.md` documenting the verification runbook (prerequisites, steps, the known network-egress gap).
7. This plan is checked in as `STAGE2-PLAN.md` at the project root, matching the existing convention of `HANDOFF.md`/`PROJECT-PROPOSAL.md` as checked-in planning docs.
8. **Live verification** (confirm with the user before each GitHub push):
   a. Add `.github/workflows/ci.yml` to pitcrew (`npm ci && npm run typecheck && npm test`), push to `main`, confirm it goes green.
   b. Create branch `sandbox-verification`, apply the deliberately-broken `test/logs.test.ts` assertion, push it, confirm the run goes red.
   c. Get the failed run's id (via `gh run list` or the API), then run `pitcrew run oluSammy/pitcrew --run-id <id>` locally against the real Docker daemon.
   d. Confirm the CLI reports `reproduced` with a `steps` trace showing `npm ci` passing and `npm test` failing.
   e. Delete branch `sandbox-verification` (local + remote); the broken assertion never reaches `main`.

## Verification

- `npm run typecheck`, `npm run lint`, `npm test` all pass, with the new sandbox tests included in the normal fast suite (no live Docker/network calls in any of them — verify by checking `docker.ts` is not imported from any test file).
- Live, real-Docker check performed as part of this session (step 8 above): `pitcrew run` against a genuine failed GitHub Actions run produces a `reproduced` outcome matching the real CI failure, then the disposable branch is deleted.
