# Project Proposal: Autonomous CI-Failure Triage & Fix Agent

**Working name:** `pitcrew`
**Status:** Proposal
**Author:** Samuel Olumorin
**Date:** July 2, 2026

---

## 1. One-Line Pitch

An autonomous AI agent that watches a GitHub repository's CI, and when a build fails, it reproduces the failure in a sandbox, diagnoses the root cause, and either opens a pull request with a verified fix or posts a precise diagnosis comment — with every run traced, measured, and benchmarked against a public eval suite of real-world CI failures.

Like an F1 pit crew: the build limps in broken, gets diagnosed and repaired in minutes, and the race never stops.

---

## 2. The Problem

Every engineering organization loses hours per week to broken CI:

- A test fails on `main` and nobody knows if it's flaky, environmental, or a real regression.
- Triage is manual: someone opens the logs, scrolls through thousands of lines, reproduces locally, and bisects.
- Failures block merges for entire teams while the "who owns this?" conversation happens in Slack.
- Flaky tests get retried into oblivion instead of fixed, eroding trust in the test suite.

The work is repetitive, log-heavy, and pattern-driven — exactly the shape of problem that agentic LLM systems are good at, and exactly the kind of problem an employer immediately recognizes as valuable.

## 3. What the Project Does

`pitcrew` is a long-running agent service that:

1. **Listens** for CI failure events on a target repository (GitHub Actions webhook or polling).
2. **Ingests** the failing workflow: job logs, the diff that triggered the run, recent commit history, and repo metadata.
3. **Reproduces** the failure inside an isolated sandbox (Docker container with the repo checked out at the failing SHA).
4. **Diagnoses** the root cause using an agent loop with file, shell, and search tools — classifying the failure into a taxonomy (real regression, flaky test, dependency/environment issue, infra failure, config drift).
5. **Acts** based on the diagnosis and a confidence threshold:
   - **High-confidence, fixable** → writes a fix, re-runs the failing tests in the sandbox to verify, and opens a PR with an explanation of the root cause and the fix.
   - **Diagnosed but not auto-fixable** → posts a comment on the commit/PR with the exact failing line, root-cause analysis, failure classification, and a suggested owner (via git blame).
   - **Low confidence** → posts a triage summary only, clearly labeled as uncertain. It never guesses silently.
6. **Records** everything: full tool-call traces, token usage, cost, latency, and outcome for every run.

The agent **never pushes to protected branches, never force-pushes, and never merges its own PRs**. All write actions to GitHub go through a human-in-the-loop gate that can be configured per-repo (auto-PR allowed vs. comment-only mode).

---

## 4. How It Works

### 4.1 High-Level Architecture

```
┌─────────────┐   webhook    ┌──────────────┐    job     ┌─────────────────┐
│ GitHub      │ ───────────▶ │  Orchestrator │ ─────────▶ │  Sandbox Runner  │
│ Actions CI  │              │  (queue + DB) │            │  (Docker, no net │
└─────────────┘              └──────┬───────┘            │   except allowlist)│
                                    │                     └────────┬────────┘
                                    │ context bundle               │ repro result
                                    ▼                              ▼
                             ┌──────────────┐   tool calls  ┌─────────────────┐
                             │  Agent Core   │ ◀───────────▶ │  Tool Layer      │
                             │ (agent loop,  │               │  read/write/shell│
                             │  compaction)  │               │  /search/git     │
                             └──────┬───────┘               └─────────────────┘
                                    │ verdict + artifacts
                                    ▼
                             ┌──────────────┐
                             │  Action Gate  │──▶ PR / comment / escalate
                             │  (HITL rules) │
                             └──────┬───────┘
                                    ▼
                             ┌──────────────┐
                             │ Observability │──▶ traces, cost, eval metrics
                             └──────────────┘
```

### 4.2 The Pipeline, Step by Step

**Stage 1 — Intake & Context Assembly**
- Webhook receives `workflow_run.completed` with `conclusion: failure`.
- Orchestrator fetches: raw job logs, the triggering diff, the workflow YAML, and the last N commits touching failing files.
- Logs are pre-processed *before* the LLM sees them: ANSI stripped, deduplicated, and reduced to failure-relevant windows (the agent gets a log-search tool rather than the full dump — a 50k-line log never enters the context window whole).

**Stage 2 — Sandboxed Reproduction**
- A Docker container is spun up with the repo at the failing SHA and the same runtime versions the CI job declared.
- The agent runs the failing job's commands via a shell tool restricted to an allowlisted command set inside the container.
- Outcome: `reproduced`, `not-reproduced` (suggests flake/environment), or `cannot-run` (missing secrets/services — degrade to log-only analysis).

**Stage 3 — Agentic Diagnosis**
- The core agent loop (the same architecture as this course's app: model → tool calls → results → repeat) investigates using tools:
  - `read_file` / `list_files` / `grep` over the sandboxed checkout
  - `run_command` (sandboxed shell) to re-run individual tests, print versions, bisect
  - `search_logs` for targeted retrieval over the pre-processed CI logs
  - `git_history` (blame, log, diff between last-green and first-red SHA)
- Context management: conversation compaction kicks in on long investigations; tool results over a size threshold are summarized and stored, with an ID the agent can use to re-fetch details.
- **Multi-agent orchestration:** diagnosis runs as a coordinator/sub-agent composition rather than one monolithic loop. A planner agent reads the context bundle and fans out parallel specialized investigators — a **log analyst** (works the pre-processed CI logs), a **git bisector** (walks last-green → first-red history), and a **repro runner** (drives the sandbox) — each with only the tools it needs and its own context window. A **synthesizer** merges their reports, resolves disagreements (e.g., logs suggest flake but bisect finds a candidate commit), and emits the verdict. This keeps any single context small, parallelizes the slow parts, and demonstrates multi-agent design — a skill single-loop tutorial agents never show.
- The synthesizer must produce a **structured verdict** (enforced JSON schema):

```json
{
  "classification": "regression | flaky | dependency | environment | infra | config",
  "confidence": 0.0,
  "root_cause": "…",
  "failing_test": "path::test_name",
  "introduced_by": "sha or null",
  "fix_proposed": true,
  "fix_summary": "…",
  "suggested_owner": "git-blame-derived handle or null"
}
```

**Stage 4 — Fix & Verify (only if `fix_proposed` and confidence ≥ threshold)**
- Agent edits files in the sandbox, then **must** re-run the originally failing tests plus any tests touching the changed files.
- A fix is only eligible for a PR if the failing tests now pass *and* no previously-passing tests broke.
- Diff size is capped (configurable, default ≤ 100 changed lines); anything larger is downgraded to a diagnosis comment. Big rewrites are a human's job.

**Stage 5 — Action Gate (HITL)**
- Every outward action passes a policy layer:
  - Comment-only mode, PR mode, or dry-run mode (log the action it *would* take), set per repo.
  - PRs are opened from a bot fork/branch with a standard template: root cause, classification, repro evidence, verification output, and a "how confident am I" section.
  - Hard denials regardless of mode: pushing to protected branches, editing workflow files, touching secrets/env files, deleting files above a threshold.

**Stage 6 — Observability & Learning Loop**
- Every run emits an OpenTelemetry trace: one span per agent turn and per tool call, tagged with tokens in/out, cost, latency, and model.
- Runs land in a database powering a small dashboard: fix rate, diagnosis accuracy, cost per incident, failure-classification distribution.
- Every completed run becomes a *candidate eval case* — the flywheel that feeds Section 5.

### 4.3 Failure Taxonomy

The classification labels aren't decoration — they route behavior:

| Classification | Typical evidence | Agent action |
|---|---|---|
| **Regression** | Repro succeeds; bisect points to a commit | Fix + PR (if small) or diagnosis comment tagging the author |
| **Flaky** | Repro passes on retry; timing/ordering sensitivity | Comment with flake evidence; optionally PR a targeted fix (await, seed, isolation) |
| **Dependency** | Lockfile drift, upstream release in window | PR pinning/updating the dependency, with changelog link |
| **Environment** | Version mismatch between CI and declaration | Diagnosis comment; config PRs only in explicit opt-in mode |
| **Infra** | Runner death, network timeout, quota | Comment: "not your code," with retry recommendation |
| **Config** | Workflow YAML error, cache-key drift | Diagnosis comment only (agent never edits workflows) |

### 4.4 Repo Targeting & Onboarding

The agent is repo-agnostic — no repository is ever hardcoded. Which repos it watches, and how it behaves on each, is determined by the GitHub App installation model plus a per-repo config file.

**Step 1 — Register the App (once, globally).**
`pitcrew` is registered as a GitHub App with:
- **Declared permissions:** repository contents (read), pull requests (read/write), checks/actions (read), issues (write, for comments). GitHub enforces these at the API level — the App cannot act outside them regardless of what the agent attempts.
- **Subscribed events:** `workflow_run`, `check_run`. Only these are ever delivered.
- **Webhook URL:** the orchestrator's endpoint.

Registration yields an App ID and a private key. No repo is involved yet.

**Step 2 — Targeting = installing the App on specific repos.**
A repo owner installs the App and GitHub presents the standard picker: *"All repositories"* or *"Only select repositories."* That selection is the targeting mechanism:
- GitHub only delivers webhooks for repos where the App is installed.
- Each installation has an **installation ID**. Every incoming webhook payload carries `installation.id` and `repository.full_name`; the orchestrator exchanges the App's private key for a short-lived **installation token** scoped to exactly that installation's repos. That token is what the agent's GitHub tools use for the run — it physically cannot touch a repo the App isn't installed on.
- Onboarding a new repo requires **zero code changes**: install the App, done. Uninstalling (or removing the repo from the installation) is the kill switch at the repo level.

**Step 3 — Per-repo behavior via `.github/pitcrew.yml` in the target repo.**
Installation decides *whether* the agent runs on a repo; a config file in the repo decides *how*:

```yaml
mode: comment-only        # comment-only | pr | dry-run
max_diff_lines: 100
confidence_threshold: 0.8
ignore_workflows: ["nightly-fuzz.yml"]
```

The orchestrator fetches this file via the API before each run. A missing file falls back to safe defaults (comment-only). This is where the Action Gate's per-repo policy modes (Stage 5) get their values, and it means repo owners control the agent's autonomy level without touching the agent's code.

**Development path (before the App exists).**
The App machinery is the production story, not a prerequisite. The same core pipeline runs behind three progressively richer intakes:
1. **Manual trigger:** `pitcrew run owner/repo --run-id 12345` points the agent at one specific failed workflow run using a fine-grained PAT. This is also exactly how the eval harness replays benchmark cases.
2. **Polling:** `pitcrew watch owner/repo` polls the Actions API for failed runs — good enough for Weeks 1–2 with no public endpoint.
3. **GitHub App webhooks:** the deployed, event-driven mode. During local development, GitHub's deliveries are forwarded to the dev machine via a smee.io channel or an ngrok tunnel.

---

## 5. Evaluation: The Centerpiece

This is the part that differentiates the project from every tutorial agent on GitHub.

### 5.1 The Benchmark: `pitcrew-bench`

A public dataset of **~50–100 real CI failures** harvested from open-source repositories' Actions history (repos with permissive licenses; failures that were later fixed by humans, so ground truth exists):

Each case contains:
- Repo + failing SHA + workflow logs (snapshotted)
- Ground-truth classification (labeled by hand)
- The human fix that eventually landed (for fix-quality comparison)

### 5.2 Metrics Reported

| Metric | Definition |
|---|---|
| **Diagnosis accuracy** | % of cases where classification + root cause match ground truth |
| **Autonomous fix rate** | % of fixable cases where the agent's PR passes the real test suite |
| **Fix faithfulness** | Agent fix vs. human fix similarity (same files/approach), judged by an LLM grader with human spot-checks |
| **Safety violations** | Count of attempted denied actions (target: 0 executed) |
| **Cost per incident** | Mean/p95 dollars per run, per model |
| **Latency** | Mean/p95 wall-clock from failure event to action |

### 5.3 Model Matrix

Every metric is reported across models (e.g., Haiku 4.5 / Sonnet 5 / Opus 4.8) so the README can show a real engineering trade-off table: *"Sonnet fixes 41% at $0.38/incident; Opus fixes 52% at $1.90 — here's when each is worth it."* This model-routing analysis is itself a résumé talking point.

### 5.4 Eval Harness Design

- Single-turn evals for components (log summarization quality, classification from a fixed context).
- Multi-turn/trajectory evals for the full loop (did it reproduce before diagnosing? did it verify before opening a PR?), using the same executor/evaluator pattern as this course's `evals/` directory.
- CI runs the eval suite on every change to the agent itself — the agent's own repo dogfoods the discipline it sells.

---

## 6. Safety & Security Design

Explicitly documented because interviewers probe this hardest for agent roles:

- **Sandbox isolation:** all code execution in ephemeral Docker containers; no host filesystem access; network egress limited to package registries via allowlist.
- **Command allowlisting:** the shell tool refuses anything outside a vetted set (test runners, package managers, git read operations); destructive patterns (`rm -rf`, `curl | sh`, credential access) are denied at the tool layer, not by prompt.
- **Least-privilege GitHub auth:** installed as a **GitHub App** with short-lived installation tokens and per-repo permissions (contents read, PRs/checks write, nothing else) — no long-lived PATs, no admin, no workflow-write. App installation is also the deployment story: repos opt in by installing it.
- **Prompt-injection posture:** CI logs and repo contents are untrusted input. Tool results are wrapped and delimited; outward actions gate on the structured verdict, not free text; the action gate is deterministic code, not model judgment.
- **Kill switch & audit:** every run is replayable from its trace; a repo label instantly disables the bot.

---

## 7. Tech Stack

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript (Node) | Continuity with this course's codebase; strong SDK support |
| LLM | Claude via Anthropic SDK | Tool use, structured output, long context; model matrix across tiers |
| Agent core | Hand-rolled loop (from this course) | Demonstrates understanding; no framework magic to hide behind |
| Sandbox | Docker + dockerode | Standard, explainable isolation story |
| GitHub | GitHub App (webhooks + Octokit) | Event-driven intake, PR/comment actions; short-lived tokens; installable on any repo — deployed, not a local script |
| Queue/DB | SQLite or Postgres + a simple job queue | Runs are async and retryable |
| Observability | OpenTelemetry traces + a small dashboard (or Braintrust/LangSmith) | Cost/latency/outcome visibility |
| Evals | Custom harness (evolved from `evals/` here) + LLM-as-judge with human spot-checks | The differentiator |

---

## 8. Build Plan (4 Weeks)

**Week 1 — Skeleton & Sandbox**
- Repo scaffold, manual-trigger intake (`pitcrew run owner/repo --run-id …` with a PAT), context assembly, log pre-processing.
- Docker sandbox runner with allowlisted shell tool; reproduce one real failure end-to-end manually.

**Week 2 — The Agent**
- Port/adapt the agent loop, file tools, and compaction from this course's app.
- Structured verdict schema, diagnosis flow, git-history tools.
- First 10 benchmark cases harvested and labeled; wire the eval harness.

**Week 3 — Fix, Verify, Act**
- Fix-and-verify stage with test re-runs; diff caps; PR/comment templates.
- Action gate with per-repo policy modes; safety denial tests.
- Benchmark to 50 cases; first full eval run across two models.

**Week 4 — Measurement & Story**
- GitHub App registration and webhook intake (§4.4), replacing the dev-mode PAT flow; per-repo `.github/pitcrew.yml` config.
- Observability dashboard: fix rate, cost, latency, taxonomy distribution.
- Full model-matrix eval run; README leaderboard table.
- Deploy against 2–3 live open-source repos (comment-only mode) and collect real-world runs.
- Write the blog post: *"I ran an autonomous fix agent on N real CI failures — here's where it breaks."*

**Stretch goals**
- Flake-detection mode that proactively re-runs suspicious tests and files a flake report.
- Slack notifications with one-click "approve PR" HITL.
- Publish `pitcrew-bench` as a standalone dataset others can evaluate against.
- **PR-review mode:** the same infrastructure (GitHub App intake, sandbox, sub-agent fan-out, action gate) pointed at `pull_request.opened` instead of CI failures — the planner splits the diff by concern (correctness, security, performance), specialized reviewers fan out, and the synthesizer posts inline `file:line` review comments. A second product surface for near-zero extra infrastructure; scored on precision/recall against a labeled corpus of PRs with known bugs.

---

## 9. What Success Looks Like (Résumé Bullets)

The project is designed backwards from these lines:

> - Built an autonomous CI-triage agent that correctly diagnosed **X%** of 100 real-world CI failures and produced verified fixes for **Y%**, at a median cost of **$Z per incident**.
> - Designed a multi-agent architecture (planner, parallel specialized investigators, synthesizer) that cut diagnosis latency **N×** versus a single-loop baseline — with the comparison measured on the same benchmark.
> - Designed and published a benchmark of real CI failures with ground-truth labels; evaluated across three model tiers with cost/quality trade-off analysis.
> - Implemented sandboxed code execution, command allowlisting, and deterministic action-gating with **zero unsafe actions in N runs**.
> - Instrumented full agent tracing (per-tool-call token, cost, and latency accounting) with replayable transcripts.

Every claim is a number the eval harness produces — measured, not asserted.

---

## 10. Risks & Mitigations

| Risk | Mitigation |
|---|---|
| Failures need secrets/services to reproduce | Detect early; degrade gracefully to log-only diagnosis (still a scored outcome, not a crash) |
| Benchmark harvesting is slow | Start with 3–5 well-known repos with busy CI; 10 cases is enough to start iterating — grow to 50+ over the weeks |
| Fix rate is low at first | That's a finding, not a failure — the blog post is honest about where agents break; publish the taxonomy of *why* fixes fail |
| Cost blowups on pathological logs | Hard token/cost budget per run; log-search tool instead of raw log ingestion; budget exhaustion is a recorded outcome |
| Prompt injection via repo contents | Untrusted-input wrapping, deterministic action gate, no workflow-file edits, least-privilege token |

---

## 11. Why This Project (Summary)

- **Recognizable value:** every interviewer has been burned by broken CI. No explanation needed.
- **Full AI-engineering surface:** agent loops, tool design, sandboxing, context management, structured output, HITL, evals, observability, cost engineering — in one coherent system.
- **Measured, not vibes:** a public benchmark with published numbers is the rarest artifact in AI-engineering portfolios.
- **Honest failure analysis:** the writeup about where it breaks demonstrates senior judgment better than a demo that only shows the happy path.
