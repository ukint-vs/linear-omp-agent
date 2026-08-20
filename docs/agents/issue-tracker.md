# Issue tracker: Linear

Linear is the sole canonical tracker for implementation issues in this repository. Do not create, mirror, or update implementation work in GitHub Issues, and do not configure one-way or two-way synchronization between Linear issues and GitHub Issues.

## Standalone repository agents

- A standalone repository agent does not receive Linear issue context implicitly. It receives that context only through the bridge's explicitly configured Linear/API integration (for example, an Agent Session payload or an explicit API call); local Git or GitHub access is not a substitute.
- This repository has no generic `gh`-like Linear publication command. An agent must not assume it can publish comments, activities, or status changes; publication is available only when an operator explicitly configures and authorizes the Linear bridge/API integration.

## Source-of-truth boundaries

- A Linear issue owns the implementation request, discussion, workflow status, and `Agent Task` contract.
- The `Agent Task` body contains nonempty `Outcome`, `Context`, `Specification`, `Scope`, `Out of scope`, `Acceptance criteria`, `Verification`, and `Deliverable` sections.
- Long-lived product and technical specifications remain repository documents under `docs/specs/`. An issue references those documents from `Specification`; it does not replace them.
- When an issue and a repository specification disagree, stop for clarification rather than silently choosing one or editing the specification as part of implementation.
- GitHub is only the feature-branch, pull-request, review, and merge surface. A branch or pull request is not a second issue record or an independent workflow-status authority.

## Workflow status ownership

- The execution bridge is the only automation that moves an eligible Linear issue from `Ready` to `In Progress`.
- Linear's native GitHub integration owns pull-request lifecycle transitions into the existing review-category status, back to `In Progress` when a pull request closes without merging, and into `Done` after merge.
- The bridge observes those review, closed-unmerged, and completion transitions; it does not write a duplicate review status, mark an issue done from local state, merge a pull request, or deploy.
- Human reviewers approve and merge pull requests. GitHub branch protection remains authoritative for approval and merge policy.

## Pull requests as a review surface

Pull requests are not a request or triage surface. Do not convert an unsolicited pull request into an implementation issue unless the user explicitly asks for a Linear issue.

Every implementation pull request must reference its Linear identifier and issue URL so reviewers can evaluate the diff against the canonical `Agent Task` and linked files under `docs/specs/`. Review uses the Linear issue first for the requested implementation outcome and acceptance criteria, then the referenced repository specifications, branch/commit references, and the diff from the merge-base with `main`.

When a skill says to publish work to the issue tracker or fetch the relevant ticket, route that operation through the explicitly configured Linear bridge/API integration. GitHub Issues are outside this repository workflow.
