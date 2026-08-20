# Changelog

## Unreleased

Changes since `v0.1.0`.

### Added

- Durable per-issue execution ownership in SQLite with compare-and-set transitions and startup reconciliation.
- Locked issue-specific Git worktrees, immutable base-SHA validation, safe cleanup, and deterministic draft pull-request creation.
- Deterministic Linear issue preflight with blocker, specification-path, drift, and completeness checks.
- Structured OMP implementation and independent pull-request verification sessions with strict skill output contracts.
- Linear Issue webhook lifecycle handling for review, cancellation, closed pull requests, and GitHub-confirmed completion.
- Project skills for issue preflight, specification drift, implementation, and pull-request verification.
- Behavior coverage for state, Git, preflight, OMP sessions, webhooks, pull requests, and recovery races.

### Changed

- Replace the Pi/Node execution path with `@oh-my-pi/pi-coding-agent@17.4.0` on Bun 1.3.14 or newer.
- Separate Linear transport, execution dispatch, Git operations, lifecycle reconciliation, durable state, and OMP session handling.
- Make Linear the canonical implementation tracker while GitHub remains the branch, pull-request, and review surface.
- Rename the package, health payload, runtime configuration, and systemd service to `linear-omp-agent`.

### Security

- Run under a hardened dedicated system service identity with repository, worktree, session, OAuth, and SQLite boundaries.
- Restrict verification sessions to read-only tools and bridge-controlled exact verification commands.
- Harden webhook payload validation, signature encoding, response limits, progress redaction, and cleanup recovery.
- Document least-privilege GitHub permissions, protected `main`, and prohibition of bridge merge or deployment authority.

## 0.1.0 - 2026-05-12

Initial public release of Linear Pi Agent.

### Added

- Linear OAuth install flow, webhook endpoint, and agent session handling.
- Pi SDK session execution against a configured repository.
- Local persistence for Linear tokens, OAuth state, and Pi session data.
- Follow-up prompt handling for existing Linear agent sessions.
- Setup, deployment, and systemd documentation.
