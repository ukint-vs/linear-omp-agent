## Agent skills

### PRDs

PRDs/specs live as local markdown under `docs/specs/<feature-slug>.md`; skills should create, update, and read specs there. See `docs/agents/prd.md`.

### Issue tracker

Linear is canonical for implementation issues and their `Agent Task` sections; repository specifications remain canonical under `docs/specs/`. GitHub is only the branch, pull-request, and review surface—never a parallel issue tracker or two-way sync target. See `docs/agents/issue-tracker.md`.

- Standalone repository agents receive Linear issue context only when the bridge's explicitly configured Linear/API integration supplies it; local GitHub context does not provide Linear context.
- There is no generic `gh`-like Linear publication command. Comments, activities, and status changes require an explicitly configured and authorized bridge/API integration.
- Linear's native GitHub integration owns pull-request transitions into review, back to `In Progress` for a closed-unmerged pull request, and into `Done` after merge; the bridge observes these transitions.

### Domain docs

Single-context repo: use optional root `CONTEXT.md` and root `docs/adr/` when present. See `docs/agents/domain.md`.

### Review

Review uses user-provided specs/issues first, then branch/commit references, then matching specs under `docs/specs/`; default diff base is merge-base with `main`. See `docs/agents/review.md`.
