# Changelog

## Unreleased

Changes since `v0.1.0`.

### Added

- A Linear OAuth Agent Session bridge that claims one leaf `Ready` issue and
  executes it in one locked issue worktree.
- Durable issue-keyed run state with exactly `queued`, `preflight`, `running`,
  `waiting_for_agent`, `pr_open`, `completed`, and `cancelled` states.
- Nullable `resumePhase` values for explicit `preflight`, `implementation`,
  and `pr` continuation.
- Strict OMP implementation output, exact Verification command and commit
  validation, stored-branch push, and one draft pull request.
- Linear progress updates for OMP session events with redaction and bounded
  response sizes.

### Changed

- Replace the old execution path with OMP on Bun `>=1.3.14`.
- Make Linear the canonical implementation tracker while GitHub remains the
  feature-branch, pull-request, and human review surface.
- Keep the bridge one-way: it stops after opening a draft PR and never runs an
  independent PR verification, review, readiness, merge, or deployment path.
- Replace automatic startup replay and failure cleanup with explicit prompted
  continuation and operator-managed retained worktrees.
- Automatically remove only a clean worktree after independently confirmed
  GitHub merge and Linear completion; retain all other outcomes for operator
  cleanup.
- Rename the package, health payload, runtime configuration, and systemd
  service to `linear-omp-agent`.
- Separate Linear transport, execution dispatch, Git operations, durable
  state, and OMP session handling.

### Security

- Run under a hardened dedicated service identity with repository, worktree,
  session, OAuth, and SQLite boundaries.
- Harden webhook payload validation, signature encoding, response limits, and
  progress redaction.
- Document least-privilege GitHub permissions, protected `main`, and the
  prohibition on bridge merge or deployment authority.
- Keep the Linear OAuth scopes at `read`, `write`, `app:assignable`, and
  `app:mentionable`, without `admin`.
- Protect `/linear/install` with `INSTALL_SECRET` and require signed Linear
  webhook requests.

## 0.1.0 - 2026-05-12

Initial public release of the Linear OAuth Agent Session bridge.

### Added

- Linear OAuth installation, signed webhook handling, and Agent Session
  execution.
- Local persistence for Linear tokens, OAuth state, and bridge sessions.
- Setup, deployment, and systemd documentation.
