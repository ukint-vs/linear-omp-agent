# Changelog

## Unreleased

Changes since `v0.1.0`.

### Added

- Durable per-issue execution ownership in SQLite with compare-and-set transitions and startup reconciliation.
- Locked issue-specific Git worktrees, immutable base-SHA validation, safe cleanup, and deterministic draft pull-request creation.
- Deterministic Linear issue preflight with blocker, specification-path, drift, and completeness checks.
- Structured OMP implementation and independent pull-request verification sessions with strict skill output contracts.
- Observe Linear Issue webhook lifecycle for review, cancellation, closed pull requests, and GitHub-confirmed completion, with native Linear GitHub automation owning closed-unmerged -> `In Progress`.
- Project skills for issue preflight, specification drift, implementation, and pull-request verification.
- Behavior coverage for state, Git, preflight, OMP sessions, webhooks, pull requests, and recovery races.
- Linear progress updates for OMP SDK session events, including session start, thinking, tool execution, context compaction, retries, and tool errors.
- A start activity when the service receives a Linear Agent Session and begins work.
- Configurable OMP progress heartbeats through `OMP_PROGRESS_HEARTBEAT_MS`.
- Unit tests for progress deduplication, event mapping, sanitization, and heartbeat behavior.
- Report completion progress for successful long-running tools using tool-call ID tracking.

### Changed

- Replace the Pi/Node execution path with `@oh-my-pi/pi-coding-agent@17.4.0` on Bun 1.3.14 or newer.
- Separate Linear transport, execution dispatch, Git operations, lifecycle reconciliation, durable state, and OMP session handling.
- Make Linear the canonical implementation tracker while GitHub remains the branch, pull-request, and review surface.
- Rename the package, health payload, runtime configuration, and systemd service to `linear-omp-agent`.
- Improve tool argument summaries by recognizing `cmd` as well as `command`.
- Deduplicate pending and already-sent Linear progress updates, stop generic `turn_start` progress spam, sanitize tool progress, and flush pending progress before OMP error or timeout results.
- Improve Linear tool progress summaries with tool-aware, redacted, truncation-safe formatting.

### Security

- Run under a hardened dedicated system service identity with repository, worktree, session, OAuth, and SQLite boundaries.
- Restrict verification sessions to read-only tools and bridge-controlled exact verification commands.
- Harden webhook payload validation, signature encoding, response limits, progress redaction, and cleanup recovery.
- Document least-privilege GitHub permissions, protected `main`, and prohibition of bridge merge or deployment authority.
- Add optional `INSTALL_SECRET` protection for `/linear/install`, accepted through `?install_secret=` or a Bearer token.
- Document public endpoint protections, Linear webhook signature expectations, and deployment security considerations.

## 0.1.0 - 2026-05-12

Initial public release of Linear Pi Agent.

### Added

- Linear OAuth install flow, webhook endpoint, and agent session handling.
- Pi SDK session execution against a configured repository.
- Local persistence for Linear tokens, OAuth state, and Pi session data.
- Follow-up prompt handling for existing Linear Agent Sessions.
- Setup, deployment, and systemd documentation.
