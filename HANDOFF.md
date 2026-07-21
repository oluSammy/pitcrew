# Agent Handoff: pitcrew project

**Date:** July 2, 2026
**User:** Sammy (samuel.olumorin@bitcoin.com, GitHub: olusammy)
**Project root:** `/Users/sammy/Documents/Code Reviewer Agent/`

## What this project is and why it exists

Sammy completed a tutorial course building a general-purpose AI agent in TypeScript (repo: `/Users/sammy/Documents/AI Agents/agents-v2` — a CLI chat agent with a tool-calling loop, file/shell/web-search tools, context compaction, single- and multi-turn evals via lmnr, HITL approval, and an Ink terminal UI). He asked for a portfolio project that would make him stand out for AI engineering roles.

The chosen project is **pitcrew**: an autonomous CI-failure triage & fix agent. When a GitHub Actions build fails, it reproduces the failure in a Docker sandbox, diagnoses the root cause via a multi-agent loop, and either opens a PR with a test-verified fix or posts a root-cause diagnosis comment. The differentiator is measurement: a public benchmark (`pitcrew-bench`) of real harvested CI failures with published metrics (diagnosis accuracy, autonomous fix rate, cost per incident) across model tiers.

**The authoritative design doc is `PROJECT-PROPOSAL.md` in this directory.** Read it before making design decisions — it covers the six-stage pipeline, failure taxonomy, multi-agent diagnosis architecture, GitHub App targeting model (§4.4), safety design, eval methodology, tech stack, and a 4-week build plan.

## Decisions already made (do not re-litigate)

1. **Name: `pitcrew`** — chosen over "ci-medic" (already exists) after checking alternatives (regreen, verdi, culprit, kintsugi, etc.). The bare npm name is squatted by an abandoned package; publish as `@olusammy/pitcrew` or `pitcrew-ci` if npm publishing ever happens. `github.com/pitcrew` username is taken; the repo will be `olusammy/pitcrew`.
2. **Scope:** CI-failure triage/fix is the core product. **PR-review mode is a stretch goal only** — deliberately, because the PR-review space is crowded (CodeRabbit, Copilot) while CI triage is open. This came from evaluating another agent's "PR Reviewer" suggestion; its good ideas (multi-agent fan-out, GitHub App deployment, PR-review extension) were merged into the proposal; the standalone-project idea was rejected.
3. **Multi-agent diagnosis:** planner → parallel specialized investigators (log analyst, git bisector, repro runner) → synthesizer producing a structured verdict. This is in §4.2 Stage 3.
4. **Headless, no Ink UI:** the course app's `src/ui/` and interactive `cli.ts` do NOT carry over. HITL moves from terminal prompts to the action gate + GitHub-native PR approval + per-repo config modes. The CLI is a plain commander-based command runner.
5. **Architecture rule:** the pipeline is a library function `runPipeline(event, config)`; every entry point (CLI manual trigger, poller, GitHub App webhook, eval harness) is a thin caller. Dev progression: manual trigger → polling → GitHub App webhooks (App registration is Week 4 work).
6. **Anthropic SDK directly** (not the Vercel AI SDK the course used) — per proposal §7.
7. **Toolchain mirrors the course app** so it feels familiar: tsx, TypeScript 5.9 strict, Biome 2.3.7 (tabs, double quotes), `--env-file=.env`, vitest. Plus two upgrades over the course config: `noUncheckedIndexedAccess` and `rewriteRelativeImportExtensions` in the build config.
8. **What to port from the course app** (`/Users/sammy/Documents/AI Agents/agents-v2`): agent loop (`src/agent/run.ts`), tool execution (`src/agent/executeTools.ts`, `src/agent/tools/`), compaction (`src/agent/context/compaction.ts`), and the eval harness pattern (`evals/`). Adapt file/shell tools to target the sandbox, not the local filesystem.

## Current state of the repo

Git repo initialized, **nothing committed yet** (user was offered an initial commit and hasn't answered). Working tree:

- `PROJECT-PROPOSAL.md` — full design doc (authoritative)
- `HANDOFF.md` — this file
- `README.md` — short public-facing readme
- `package.json` — name pitcrew v0.1.0, bin `pitcrew`, deps: @anthropic-ai/sdk, commander, octokit, zod; dev: biome, tsx, typescript, vitest, @types/node. `npm install` has been run; 0 vulnerabilities.
- `tsconfig.json` (noEmit, strict, bundler resolution, `.ts` imports) + `tsconfig.build.json` (emits to `dist/` with rewritten extensions)
- `biome.json` — course-app rules + VCS integration on
- `.gitignore`, `.env.example` (ANTHROPIC_API_KEY, GITHUB_TOKEN for dev mode)
- `src/types.ts` — Zod verdict schema (§4.2 contract), classification enum, `RepoConfig` with comment-only defaults, `PipelineOutcome` union
- `src/pipeline.ts` — `runPipeline()` stub with the six stages as comments; throws "not implemented"
- `src/cli.ts` — commander CLI: `pitcrew run owner/repo --run-id <id>` and `pitcrew watch owner/repo` (watch not implemented)

**Verified:** `npm run typecheck` passes, `npx biome check src` clean, `npm run build` compiles, `node dist/cli.js --help` runs correctly.

## Known loose ends

- Initial git commit not yet made (user hasn't asked — don't commit without being asked).
- The folder is named "Code Reviewer Agent" but the project is CI triage — flagged to the user, who has not renamed it. A rename to `~/Documents/pitcrew` was offered.
- `other_agent_suggestion.md` still sits in the course repo (`/Users/sammy/Documents/AI Agents/agents-v2`); fully merged into the proposal, safe to delete when the user says so.
- No `.env` exists yet; user needs to `cp .env.example .env` and fill keys.
- GitHub App display-name availability ("PitCrew") unverified — check at registration time (Week 4).

## Next steps (per the Week 1 build plan in proposal §8)

1. Manual-trigger intake: implement `pitcrew run` — fetch a failed workflow run's logs/diff/metadata via Octokit with a PAT (pipeline Stage 1).
2. Log pre-processing: ANSI stripping, dedup, failure-window extraction; expose a log-search tool rather than raw dumps.
3. Docker sandbox runner (dockerode — not yet a dependency, add when needed) with an allowlisted shell tool.
4. Reproduce one real CI failure end-to-end manually.
5. Then Week 2: port the agent loop/tools/compaction from the course repo, structured verdict flow, first 10 benchmark cases.

## Context about the user

- Works from the course codebase habits: TypeScript, tabs, double quotes, tsx.
- The separate course repo has its own strict CLAUDE.md rules about lesson-note preparation (working backwards from a `done` branch) — those rules apply only to that repo, not here.
- A memory file about this project exists at the Claude memory dir for the course project (`pitcrew-project.md`); update it if major decisions change.
