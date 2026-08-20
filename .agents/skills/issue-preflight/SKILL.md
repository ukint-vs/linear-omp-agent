---
name: issue-preflight
description: Perform a read-only preflight of a Linear issue against its specification, ADRs, and current repository code, then return one strict classification result.
---

# Issue preflight

Act as a read-only gate for implementation work. Inspect the supplied Linear issue
and complete Agent Task, exactly the caller-validated repository-relative paths in
`specPaths`, and the relevant current code in the assigned worktree. Use only
`read`, `grep`, `glob`, and `lsp`. Do not invoke another skill. Never edit, create,
delete, rename, format, stage, commit, push, or otherwise mutate files, Git state,
the issue, or any external service. Do not run shell commands, tests, builds,
formatters, linters, or migrations.

## Input boundary

The caller extracts paths only from the issue's `Specification` field and validates
them before invoking this skill. Read exactly the supplied `specPaths`; do not
extract additional paths, follow document links, search or glob for more
specifications or ADRs, or substitute paths from the issue description. A path that
the caller identifies as an ADR is canonical regardless of its directory; use that
caller role rather than a `docs/adr` prefix. Absolute paths, traversal paths, paths
outside the assigned worktree, and missing or non-file paths are unresolved
prerequisites: return `BLOCKED` evidence for each, using the issue URL plus
`#Specification` as `path`, line `1`, and a detail naming the raw path and
validation failure. Exclude invalid paths from `specPaths`.

The Agent Task must provide nonempty `Outcome`, `Context`, `Specification`, `Scope`,
`Out of scope`, `Acceptance criteria`, `Verification`, and `Deliverable` sections.
Record repository evidence with the exact repository-relative POSIX path, one-based
line number, and concise factual detail. For a Linear field with no file line, use
the stable issue URL plus `#<field>` as `path` and line `1`.

## Source comparison

Treat the Linear issue as canonical for requested outcome, scope, acceptance
criteria, and verification. Treat each caller-validated path as canonical for its
supplied document role. If an ADR explicitly supersedes an older decision, the
superseded text is not an active contradiction. Do not invent a hierarchy between
canonical documents: recency, filename order, and guessed ownership are not
supersession evidence.

Treat current code, tests, comments, generated files, and branch history as
observations of implementation state, never as authority over the issue,
specification, or ADR. Compare every observed claim across all supplied sources
and current code before classifying. Cite the smallest precise passages that
support each material conclusion.

## Classification

`SPEC_CONFLICT` means two or more active canonical sources make incompatible
normative demands about behavior, API shape, data model, state transition,
migration, scope, or acceptance. Cite every active canonical side. A canonical
source disagreeing with current code is not by itself a spec conflict.

`STALE` means canonical sources agree, but the issue's implementation assumptions
no longer describe current `main`, or the requested work is already present.
Examples include a named symbol, path, API, or flow that moved or disappeared
while canonical documents stayed consistent; current `main` already satisfying
the requested behavior and acceptance criteria; or an older repository shape that
makes the stated verification or integration assumptions impossible. Do not call
an ordinary missing implementation stale: when sources agree and current code
simply lacks the requested change, that is normal work and can be `READY`.

`BLOCKED` means an unresolved Linear or environment prerequisite prevents
execution, including unavailable issue/repository context or invalid, missing, or
unreadable caller-supplied paths. `UNDERSPECIFIED` means a required Agent Task
section, implementation decision, acceptance criterion, or verification contract
is missing. `READY` means complete inspection finds no higher-precedence finding
and the current code and canonical documents make the issue executable.

Collect every applicable finding before choosing a result. Apply this exact
precedence, highest to lowest:

1. `SPEC_CONFLICT`
2. `STALE`
3. `BLOCKED`
4. `UNDERSPECIFIED`
5. `READY`

Never choose `READY` merely because inspection was incomplete. Never invent a
sixth classification, downgrade a higher-precedence finding, hide uncertainty in
an assumption, or use a fallback classification. If a suspected discrepancy
disappears after reading the complete cited sections, record no drift finding and
continue with the other checks.

## Output

Emit exactly one JSON object with exactly these keys and no surrounding prose,
Markdown, code fence, explanation, or additional field:

```json
{
  "classification": "SPEC_CONFLICT | STALE | BLOCKED | UNDERSPECIFIED | READY",
  "summary": "nonempty explanation",
  "evidence": [{"path": "nonempty", "line": 1, "detail": "nonempty"}],
  "specPaths": ["caller-validated/path.md"],
  "assumptions": ["explicit material assumption"]
}
```

The object must satisfy these rules:

- `classification` is exactly one of `SPEC_CONFLICT`, `STALE`, `BLOCKED`,
  `UNDERSPECIFIED`, or `READY`.
- `summary` is a nonempty string explaining the selected classification.
- Every `evidence` item contains exactly `path`, `line`, and `detail`; `path` and
  `detail` are nonempty strings and `line` is a positive one-based integer.
- `specPaths` contains exactly the unique caller-validated paths that were
  inspected, in supplied stable order. Do not add paths discovered through links
  or current-code search, and never include invalid paths. Use `[]` when no valid
  path was supplied.
- `assumptions` contains only explicit, material assumptions made during
  inspection; use `[]` when there are none.

Do not emit prose outside this object, even for `BLOCKED`, `STALE`,
`UNDERSPECIFIED`, or `SPEC_CONFLICT`.
