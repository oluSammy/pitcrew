# pitcrew

Autonomous CI-failure triage & fix agent. When a build goes red, pitcrew reproduces the failure in a sandbox, diagnoses the root cause, and either opens a pull request with a verified fix or posts a precise diagnosis comment.

Like an F1 pit crew: the build limps in broken, gets diagnosed and repaired in minutes, and the race never stops.

**Status:** early development. See [PROJECT-PROPOSAL.md](./PROJECT-PROPOSAL.md) for the full design — architecture, failure taxonomy, safety model, and the `pitcrew-bench` evaluation suite.

## Development

```bash
npm install
cp .env.example .env   # fill in ANTHROPIC_API_KEY and GITHUB_TOKEN

npm run dev            # run the CLI in watch mode
npm run typecheck      # type-check without emitting
npm run lint           # biome check
npm test               # vitest
```

## Usage (dev mode)

```bash
# Triage one failed workflow run
pitcrew run owner/repo --run-id 12345

# Poll a repository for failures
pitcrew watch owner/repo
```

Production deployment is a GitHub App — see proposal §4.4 for the targeting and onboarding model.
