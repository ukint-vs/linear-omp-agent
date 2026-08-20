# Issue tracker: Linear

Linear is the sole canonical tracker for implementation issues in this
repository. Do not create, mirror, or update implementation work in GitHub
Issues, and do not configure one-way or two-way synchronization between
Linear issues and GitHub Issues.

## Linear OAuth Agent Session bridge

The bridge accepts an Agent Session only for a leaf issue in exact `Ready`
state. The `Agent Task` body must contain nonempty sections named `Outcome`,
`Context`, `Specification`, `Scope`, `Out of scope`, `Acceptance criteria`,
`Verification`, and `Deliverable`.

The bridge preflights the issue against current `origin/main`, creates one
locked issue worktree, runs OMP there, validates the exact Verification
commands and exact commit, pushes only the stored feature branch, and opens
one draft pull request. It posts the terminal response and stops. A human
reviews and merges the pull request.

The durable bridge states are exactly:

```text
queued | preflight | running | waiting_for_agent | pr_open | completed | cancelled
```

`resumePhase` is nullable and, when present, is exactly `preflight`,
`implementation`, or `pr`. Any non-happy result becomes
`waiting_for_agent`, retains its worktree, and records the phase for explicit
prompted continuation. A prompt received during an active operation is
acknowledged but is not queued. Stop or cancellation aborts active work when
possible, marks the run `cancelled`, and retains the worktree.

Startup never resumes work. It changes `queued`, `preflight`, and `running`
records to `waiting_for_agent` with their phase, and leaves
`waiting_for_agent` and `pr_open` records retained. The bridge does not run
automatic verification, review, PR readiness, replay, failure cleanup,
merging, or deployment. It removes a worktree automatically only after
independently confirming GitHub merge and Linear completion, and only when
clean. Every other outcome remains for operator cleanup without force removal,
hard reset, branch overwrite, or force push.

## Standalone repository agents

- A standalone repository agent does not receive Linear issue context
  implicitly. It receives that context only through the bridge's explicitly
  configured Linear/API integration, for example an Agent Session payload or
  an explicit API call. Local Git or GitHub access is not a substitute.
- This repository has no generic `gh`-like Linear publication command. An
  agent must not assume it can publish comments, activities, or status changes;
  publication is available only when an operator explicitly configures and
  authorizes the Linear bridge/API integration.

## Source-of-truth boundaries

- A Linear issue owns the implementation request, discussion, workflow status,
  and `Agent Task` contract.
- Long-lived product and technical specifications remain repository documents
  under `docs/specs/`. An issue references those documents from
  `Specification`; it does not replace them.
- When an issue and a repository specification disagree, stop for prompted
  clarification rather than silently choosing one or editing the
  specification as part of implementation.
- GitHub is only the feature-branch, pull-request, review, and merge surface.
  A branch or pull request is not a second issue record or an independent
  workflow-status authority.

## Workflow status ownership

- The execution bridge is the only automation that moves an eligible Linear
  issue from `Ready` to `In Progress`.
- Linear's native GitHub integration owns pull-request lifecycle transitions
  into the existing review-category status, back to `In Progress` when a pull
  request closes without merging, and into `Done` after merge.
- The bridge observes those external transitions only. It does not write a
  duplicate review status, mark an issue done from local implementation state,
  mark a PR ready, merge a pull request, or deploy.
- Human reviewers approve and merge pull requests. GitHub branch protection
  remains authoritative for approval and merge policy.

## Pull requests as a review surface

Pull requests are not a request or triage surface. Do not convert an
unsolicited pull request into an implementation issue unless the user
explicitly asks for a Linear issue.

Every implementation pull request must reference its Linear identifier and
issue URL so reviewers can evaluate the diff against the canonical
`Agent Task` and linked files under `docs/specs/`. Review uses the Linear issue
first for the requested implementation outcome and acceptance criteria, then
the referenced repository specifications, branch and commit references, and
the diff from the merge-base with `main`.

When a skill says to publish work to the issue tracker or fetch the relevant
ticket, route that operation through the explicitly configured Linear
bridge/API integration. GitHub Issues are outside this repository workflow.
