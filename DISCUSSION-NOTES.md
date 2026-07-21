# Discussion Notes: Project Review, Architecture Walkthrough & Sandbox Deployment

**Date:** July 21, 2026
**Context:** A working session reviewing the `pitcrew` project from scratch — what it is, whether it's worth building, how the pipeline works end to end, and how to actually run the Stage 2 Docker sandbox both in production and during local development. Captured here so the reasoning and sources don't get lost.

---

## 1. What this project is

`pitcrew` is an autonomous CI-failure triage & fix agent. When a GitHub Actions build fails, it reproduces the failure in a sandbox, diagnoses the root cause via a multi-agent pipeline, and either opens a pull request with a verified fix or posts a precise diagnosis comment. It's explicitly a **portfolio project** (per `HANDOFF.md`) built after a general AI-agent course, aimed at differentiating a job search with a measured, published benchmark (`pitcrew-bench`) rather than just a demo.

**Current implementation status** (as of this session): Stage 1 (Intake & Context Assembly) is fully implemented and tested. Stage 2 (Sandboxed Reproduction) has a detailed plan (`STAGE2-PLAN.md`) but no code yet — no `src/sandbox/` directory exists. Stages 3–6 exist only as comments in `src/pipeline.ts`.

---

## 2. Will a database be needed?

**Yes, but not yet.** The current CLI-based, single-run pipeline has no queue or persistence layer and doesn't need one. A database becomes necessary once the project moves past manual/polling triggers into:

- **Async, retryable job handling** once the GitHub App/webhook mode ships (§4.1 architecture diagram: "Orchestrator (queue + DB)").
- **Stage 6 (Observability & Learning Loop)** — run outcomes need to land somewhere to power the fix-rate/cost/accuracy dashboard and to feed the `pitcrew-bench` eval flywheel.

The proposal's tech-stack table specifies **SQLite or Postgres + a simple job queue** for this ("Runs are async and retryable"). This is Week 4 territory per the build plan, not a blocker today.

---

## 3. The architecture, stage by stage

### High-level diagram (§4.1)

```
GitHub Actions CI → Orchestrator (queue + DB) → Sandbox Runner (Docker)
                            │                          │
                     context bundle              repro result
                            ▼                          ▼
                      Agent Core  ◀──── tool calls ────►  Tool Layer
                            │
                     verdict + artifacts
                            ▼
                      Action Gate (HITL) ──▶ PR / comment / escalate
                            ▼
                      Observability ──▶ traces, cost, eval metrics
```

Each box maps to one job: **gather evidence** (Orchestrator, Sandbox Runner), **reason about it** (Agent Core, Tool Layer), **act safely** (Action Gate), or **measure everything** (Observability). Information flows forward; only the Action Gate is allowed to reach back out to GitHub — that separation is what makes "the agent never merges its own PRs" a structural fact, not a prompt instruction.

### Stage 1 — Intake & Context Assembly *(built)*

Turns a bare `{owner, repo, runId}` pointer into a rich `ContextBundle`: job logs (ANSI-stripped, deduped, reduced to failure-relevant windows), the triggering diff, workflow metadata, recent commit history. Implemented as `assembleContext()` in `src/intake/intake.ts`, called from `runPipeline()` in `src/pipeline.ts`. A `"skipped"` outcome (ignored workflow, run didn't fail) is a normal result, not an error — the first instance of the "degrade gracefully" pattern that recurs through the whole design.

### Stage 2 — Sandboxed Reproduction *(planned, not yet coded)*

Spins up a Docker container with the repo at the failing SHA, re-runs the failing command via an allowlisted shell tool, classifies the outcome as `reproduced` / `not-reproduced` (hints at flakiness) / `cannot-run` (missing secrets — degrades to log-only analysis). Gives Stage 3 physical evidence instead of just log text to trust.

### Stage 3 — Agentic Diagnosis *(not built; most architecturally distinctive stage)*

Not a single LLM loop — a **planner → parallel investigators → synthesizer** composition:
- **Log analyst** (works the pre-processed logs), **git bisector** (walks last-green → first-red history), **repro runner** (drives the Stage 2 sandbox interactively) run in parallel, each with only the tools/context it needs.
- A **synthesizer** merges their reports, resolves disagreements, and emits a structured verdict (`src/types.ts`'s `verdictSchema` — classification, confidence, root cause, etc.). Only this structured object crosses into later stages — never free text. That's what makes the Action Gate "deterministic code, not model judgment."
- Classification routes behavior via a fixed taxonomy (regression / flaky / dependency / environment / infra / config), each with a different allowed action (§4.3).

### Stage 4 — Fix & Verify *(not built)*

Only runs if `fixProposed: true` and confidence clears the per-repo threshold. Agent edits files in the sandbox, then **must** re-run the originally failing tests plus anything touching changed files. A fix only becomes PR-eligible if it passes and nothing else broke. Diff size is capped (default ≤100 lines) — bigger changes downgrade to a comment.

### Stage 5 — Action Gate (HITL) *(not built)*

Every outward action passes a deterministic policy layer: comment-only / PR / dry-run mode per repo (from `.github/pitcrew.yml`), plus hard denials regardless of mode (no pushing to protected branches, no editing workflow files, no touching secrets). This is the only stage allowed to touch GitHub.

### Stage 6 — Observability & Learning Loop *(not built)*

Every run emits an OpenTelemetry trace (tokens, cost, latency per tool call); outcomes land in a database powering a dashboard (fix rate, accuracy, cost/incident, classification distribution). Every completed run becomes a candidate `pitcrew-bench` eval case — closing the loop back into the system that improves the agent.

### How it chains together

Stage 1 → 2 increase **certainty** (turning "a build failed" into proven, witnessed evidence). Stage 3 → 4 increase **confidence and safety** (structured opinion → verified fix). Stage 5 enforces **safety** on the way out. Stage 6 turns the whole chain into **measurable, self-improving data** via `pitcrew-bench`.

---

## 4. Is it viable, useful, and achievable?

### Technical viability: yes, well-proven

A web search turned up several existing solo/small-team projects doing essentially this (`WarpFix`, `TALOS`, `Helix-Self-Healing-CI-CD-Agent`, `NightWatcher`, `autonomous-agent-github-actions-ci-fixer`) — webhook → log parsing → Docker/microVM reproduction → LLM diagnosis → verified fix → PR. Nothing in the architecture requires a breakthrough.

Production-scale evidence the loop actually works: **Sentry Autofix** (root-cause analysis in ~2 min, full autofix-to-PR in ~6 min) has a **41→46% merge rate** on real production bugs over 6 months, with a well-resourced team and rich telemetry. Devin now routinely autofixes CI/lint failures as a shipped feature. The proposal's own expectation — "fix rate is low at first, that's a finding not a failure" — is well-calibrated, not wishful.

### Usefulness: real pain point, but a crowded space

"Broken CI wastes engineering time" is a universally recognized problem, but the space is no longer empty — five comparable open-source agents surfaced in one search, plus Sentry and Devin's shipped commercial features. As a *product*, less differentiated than the proposal assumes. As a *portfolio piece*, still strong: none of the competitors found publish a labeled benchmark with cross-model cost/accuracy trade-offs — `pitcrew-bench` remains a genuinely rare artifact worth protecting.

### Achievability: architecture is sound, original timeline isn't

Every piece has prior art proving it's buildable solo. But the pace check is sobering: the Week 1 target (skeleton + sandbox) was dated July 2; `STAGE2-PLAN.md` (still just a plan) is dated July 6; as of this session (July 21) `src/sandbox/` doesn't exist yet and nothing's been touched since July 17. That's ~3 weeks past the original Week 1 target with Stage 2 of 6 not started.

**Recommendation:** re-scope the *target*, not the *architecture*. Treat Stages 1–3 (intake → sandboxed repro → structured diagnosis verdict) plus a smaller benchmark (10–20 cases, which the proposal itself calls "enough to start iterating") as the real MVP. That alone is a complete, honest, still-impressive portfolio story. Stages 4–6 (auto-fix, GitHub App production deployment, dashboard) become "what I'd build next" — a fine thing to say in an interview.

---

## 5. Stage 2 in production: where does the Docker daemon actually live?

Not answered in the existing docs — `STAGE2-PLAN.md`'s live-verification step explicitly assumes **your own laptop's Docker daemon**, and the proposal never specifies a production host. `dockerode` doesn't run Docker itself; it's a client talking to a daemon over a socket or TCP/TLS endpoint — something has to actually run that daemon once pitcrew is a deployed service, not a CLI on your machine.

### Options considered

| Approach | How it works | Trade-off |
|---|---|---|
| **Single VPS, co-located daemon** | One small VM runs both the Node orchestrator and the Docker daemon; `dockerode` talks to the local unix socket — same code as local dev, just relocated. | Simplest possible path, zero new adapter code. Fine at "2–3 repos, occasional failures" scale. |
| **Remote daemon over TLS** | Orchestrator and Docker host on separate machines, secured with mutual TLS. | More moving parts (cert management, exposed daemon) for no real benefit at this scale. |
| **Docker-in-Docker / sibling containers** | If the orchestrator itself is containerized, mount the host's `docker.sock` into it to spawn sibling containers. | Only needed if forced to containerize the orchestrator; many container PaaS platforms don't expose the host socket at all. |
| **Managed sandbox APIs** (E2B, Modal) | Replace raw Docker with an API purpose-built for ephemeral agent code execution (often Firecracker microVMs — stronger isolation than plain Docker). | Best isolation/least ops burden; `TALOS` (one of the competitors found) already uses E2B instead of raw Docker. New paid dependency, new adapter. |
| **Serverless run-to-completion** (Fargate, Cloud Run Jobs) | Spin up a container per invocation, run to completion, tear down. | Poor fit — Stage 2/3 need a **long-lived container the agent execs into repeatedly** (start → many commands → stop), not a single fire-and-forget task. |

### Why the port/adapter design already anticipated this

The planned `SandboxRunner` interface (`start`/`exec`/`stop`, mirroring `GitHubApi`/`createGitHubClient`) means this decision doesn't touch the pipeline, allowlist, or agent code at all — whichever backend is chosen is a single new adapter file (`docker.ts` for local/VPS daemon, an `e2b.ts` sibling for a managed API).

### Recommendation

**Single VPS, co-located daemon** for the initial deployment target — same code already being written for `docker.ts`, no new dependency, no exposed network daemon, and the "queue + DB" already in the tech-stack table naturally serializes the light load a 2–3 repo deployment produces. E2B remains a clean upgrade path later if isolation or concurrency needs grow.

---

## 6. Cost of each option (sized to realistic load: a few runs/day, ~10–20 min sandbox time each)

| Option | Fixed monthly cost | Marginal cost/run (~15 min) | Notes |
|---|---|---|---|
| VPS, co-located daemon | Hetzner ~$4–9/mo · DigitalOcean ~$24/mo | $0 | One box does everything; flat rate regardless of usage. |
| Remote daemon over TLS | ~2x the VPS cost (two boxes) | $0 | Same infra as above, split for no cost benefit at this scale. |
| DinD / sibling containers | Same as single VPS | $0 | Not a separate cost tier — same box, different internal architecture. |
| E2B (managed sandbox) | $0 to start (Hobby: free, 100 hrs/mo) → **$150/mo** once production limits are needed | ~$0.04/run (2 vCPU/4GB ≈ $0.166/hr) | Real cost cliff is the $150/mo Pro floor — a big jump vs. a $5 VPS. Still need a separate always-on host for the webhook listener. |
| Fargate (serverless) | $0 fixed, pure pay-per-second | ~$0.025/run | Cheapest per-run number on paper, but awkward fit for the "long-lived, many-exec" pattern, and a NAT gateway alone (~$32–35/mo) can dominate the real bill if used in a private VPC. |

**Bottom line:** every option lands in the $0–50/month range at this scale — the single co-located VPS is both the cheapest *and* the simplest, which is unusual (normally you trade one for the other).

---

## 7. Free-tier options sufficient for a portfolio build

| Option | Genuinely free long-term? | Details |
|---|---|---|
| VPS (Hetzner/DigitalOcean) | ❌ | No standing free tier, only time-limited signup credits. |
| AWS EC2 / Fargate | ⚠️ Partial | EC2 free tier expires after 12 months; Fargate has no standing free allotment. |
| GCP e2-micro (Always Free) | ⚠️ Weak | Free forever, but 1 shared vCPU / 1 GB RAM — too tight for Docker + Node builds comfortably. |
| Oracle Cloud (Always Free) | ✅ | Free forever (not a trial). Note: Oracle quietly halved this in June 2026 — now 2 OCPUs / 12 GB RAM (Arm), down from the old 4/24. Still plenty for a lightweight orchestrator + Docker daemon. |
| E2B (Hobby tier) | ✅ | 100 sandbox-hours/month, **resets monthly** (not one-time), 20 concurrent, 1-hr max session. Comfortably covers portfolio-scale usage (a handful of ~15-min runs/day). |
| **GitHub Actions itself** | ✅✅ | Free and **unlimited** on standard runners for public repositories, no minute cap. `ubuntu-latest` runners come with **Docker preinstalled**. |

### The realistic $0 architecture

Since the pitcrew repo would presumably be public, the whole pipeline — orchestrator *and* Docker sandbox — can run inside a single free GitHub Actions job: `dockerode` talks to the runner's own already-running Docker daemon, no separate host needed at all. This isn't a hack; it lines up with the proposal's own §4.4 "development path" (manual trigger / polling modes were explicitly designed to need no public webhook endpoint before the GitHub App exists). Running `pitcrew-bench` as a matrix of Actions jobs is a natural, free, well-logged way to run the whole eval suite.

If/when demoing the production GitHub App/webhook flow specifically (worth doing once for the skill signal), **Oracle Cloud's Always Free tier** is the best always-on option for that.

**The one unavoidable cost:** Anthropic API token usage — no free tier at any volume, but realistically low tens of dollars total for a portfolio-scale benchmark run, and it's a number the eval harness wants to report anyway (§5.3 model-matrix cost/quality analysis).

---

## 8. Local development: do you need Docker installed?

**No — not for day-to-day work.** The Stage 2 design uses the same port/adapter + fake pattern as `GitHubApi`: all planned tests (`sandbox-allowlist.test.ts`, `sandbox-recipes.test.ts`, `sandbox-reproduce.test.ts`) run against a hand-written fake `SandboxRunner`, never touching a real daemon. `npm run typecheck` / `npm run lint` / `npm test` are unaffected by whether Docker is installed.

**Docker is only needed for:**
1. Writing/smoke-testing `docker.ts` itself (the real `dockerode` adapter) — it's deliberately not covered by the automated suite, same as `github/octokit.ts` today, so the only way to check it works is running it by hand.
2. The one-time "live verification" step in `STAGE2-PLAN.md` — pushing a real broken branch and confirming `pitcrew run` reproduces a genuine GitHub Actions failure end-to-end.

**If/when a real daemon is needed on macOS**, in order of lightest-weight: **OrbStack** (fast, low resource, drop-in compatible, free for personal use) → **Colima** (open-source, CLI-only) → **Docker Desktop** (official, heavier) → **Podman** (daemonless, more setup friction for `dockerode` compatibility).

**Alternative to installing anything locally:** do the live-verification step as a GitHub Actions job instead (free, Docker preinstalled on `ubuntu-latest`) — trades interactive debugging convenience for zero local setup.

**Recommendation:** don't install Docker yet. Build and test `allowlist.ts`, `recipes.ts`, and `reproduce.ts` against the fake first — that covers most of Stage 2's logic. Only reach for OrbStack (or a GitHub Actions smoke-test) once actually writing `docker.ts`.
