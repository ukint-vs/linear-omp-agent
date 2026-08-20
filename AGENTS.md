## Agent skills

### PRDs

PRDs and repository specifications live as local Markdown under
`docs/specs/<feature-slug>.md`; skills should create, update, and read specs
there. See `docs/agents/prd.md`.

### Issue tracker

Linear is the sole canonical tracker for implementation issues and their
`Agent Task` sections. GitHub is only the branch, pull-request, and human
review surface. Never create, mirror, or update implementation work in GitHub
Issues, and never configure one-way or two-way issue synchronization. See
`docs/agents/issue-tracker.md`.

- The Linear OAuth Agent Session bridge accepts only a leaf issue in exact
  `Ready` state. The issue must have nonempty `Outcome`, `Context`,
  `Specification`, `Scope`, `Out of scope`, `Acceptance criteria`,
  `Verification`, and `Deliverable` sections.
- The bridge owns preflight, one locked worktree, one OMP implementation,
  exact Verification results and commit validation, the stored branch push,
  and one draft PR. It stops there.
- A prompted Agent Session is the only continuation mechanism for a retained
  `preflight`, `implementation`, or `pr` phase. Prompts received during an
  active operation are acknowledged, not queued.
- Bridge run states are exactly `queued`, `preflight`, `running`,
  `waiting_for_agent`, `pr_open`, `completed`, and `cancelled`. A nullable
  `resumePhase` is exactly `preflight`, `implementation`, or `pr`.
- Startup never resumes work. It moves interrupted `queued`, `preflight`, and
  `running` records to `waiting_for_agent` with their phase and leaves
  `waiting_for_agent` and `pr_open` records retained.
- The bridge does not verify its own PR, mark it ready, review, merge, deploy,
  replay work, or automatically clean failed or retained worktrees.
- The bridge removes a worktree automatically only after independently
  confirming a GitHub merge and Linear completion, and only when it is clean.
  Every other outcome remains for operator cleanup.
- Standalone repository agents receive Linear issue context only when the
  bridge's explicitly configured Linear/API integration supplies it; local
  GitHub context does not provide Linear context.
- There is no generic `gh`-like Linear publication command. Comments,
  activities, and status changes require an explicitly configured and
  authorized bridge/API integration.
- The bridge is the only writer for the eligible `Ready` to `In Progress`
  transition. Linear's native GitHub integration owns pull-request review and
  completion workflow changes, and human reviewers approve and merge.

### Domain docs

Single-context repo: use optional root `CONTEXT.md` and root `docs/adr/` when
present. See `docs/agents/domain.md`.

### Review

Review uses user-provided specs and Linear issues first, then branch and commit
references, then matching specs under `docs/specs/`; default diff base is the
merge-base with `main`. See `docs/agents/review.md`. Review and merge remain
human responsibilities.
