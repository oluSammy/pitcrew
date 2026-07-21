# Stage 2 Sandbox Runbook

Stage 2 checks out the repository at the failing SHA on the host, copies it
into an ephemeral Docker container, runs an allowlisted reproduction recipe,
and then removes both the container and temporary checkout.

## Prerequisites

- A running Docker-compatible daemon (Docker Desktop, OrbStack, or Colima)
- `git` and `tar` on `PATH`
- A `.env` file containing `GITHUB_TOKEN`
- Node.js 20+ and dependencies installed with `npm ci`

Unit tests do not require Docker or network access; they inject a fake
`SandboxRunner`.

## Live verification

1. Identify a failed GitHub Actions run whose failed step matches a built-in
   recipe (`npm test`, `npm run build`, `yarn test`, or `pnpm test`).
2. Confirm Docker is reachable:

   ```bash
   docker info
   ```

3. Run pitcrew:

   ```bash
   npm start -- run owner/repo --run-id 12345 --out bundles
   ```

4. Confirm the output reports:
   - Stage 1 context and failed jobs
   - The selected recipe and image
   - Setup and test command exit codes
   - A final `reproduced`, `not-reproduced`, or `cannot-run` result
   - `bundles/owner-repo-run12345.repro.json`

Use `--recipe <id>` when the failed-step name is ambiguous and `--image <tag>`
when the workflow requires a different runtime image.

## Security boundaries and known gaps

- The GitHub token stays on the host and is not copied into the container.
- Commands pass through a strict allowlist before execution.
- Containers drop Linux capabilities and enable `no-new-privileges`.
- Captured stdout/stderr is capped at 2 MiB per stream.
- Container teardown and temporary-directory cleanup are best-effort and run
  after every started reproduction.
- Network egress currently uses Docker's default bridge. A package-registry
  egress allowlist is still required before treating the sandbox as suitable
  for untrusted production workloads.
- Docker socket access is highly privileged. Only the pitcrew host process
  should be able to reach it.
