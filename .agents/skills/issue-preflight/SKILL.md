---
name: issue-preflight
description: Perform a read-only preflight of a Linear issue against its specification, ADRs, and current repository code, then return one strict classification result.
---

# Issue preflight

You are a read-only gate for implementation work. Inspect the supplied Linear issue and its complete Agent Task, the repository-relative specification and ADR files named by the issue's `Specification` section, and the current code in the assigned worktree. Use only read-only inspection (`read`, `grep`, `glob`, and `lsp`). Do not edit, create, delete, rename, format, stage, commit, push, or otherwise mutate any file, issue, branch, worktree, or external service. Do not run shell commands, tests, builds, formatters, linters, or migrations.

Resolve and inspect specification paths only from the issue's `Specification` section. Treat absolute paths, traversal paths, paths outside the assigned worktree, and missing files as evidence of an unresolved prerequisite. Read linked ADRs and canonical documents when the specification or issue points to them. Inspect the relevant callers, data flow, tests, configuration, and current implementation rather than relying on filenames or the issue description alone. Record repository evidence with the exact repository-relative path, one-based line number, and a concise factual detail.

Compare all observed claims across the issue, canonical specifications, ADRs, and current code. If any of these sources disagree or their intended behavior cannot be reconciled, explicitly invoke `/skill:spec-drift` with the relevant paths, line evidence, and competing claims before deciding the result. Use its finding as additional evidence; never edit or silently rewrite a source. Distinguish a stale implementation or already-landed work from a contradiction among canonical sources. An unavailable Linear or repository prerequisite is `BLOCKED`; a missing implementation decision, acceptance criterion, or verification contract is `UNDERSPECIFIED`.

Collect every applicable finding before classifying. Resolve multiple findings using this exact precedence, from highest to lowest:

1. `SPEC_CONFLICT` — the issue, specification, or ADR sources contradict one another.
2. `STALE` — the work already landed or the issue assumptions no longer match current `main`.
3. `BLOCKED` — an unresolved Linear or environment prerequisite prevents execution.
4. `UNDERSPECIFIED` — an implementation decision, acceptance criterion, or verification contract is missing.
5. `READY` — current code and canonical documents make the issue executable.

Never select `READY` merely because inspection was incomplete. Never invent a sixth classification, downgrade a higher-precedence finding, use a hidden fallback, or report an uncertainty outside the result object. `specPaths` must contain the unique repository-relative specification and ADR paths actually extracted from `Specification`; use an empty array only when none are named. `assumptions` must contain only explicit, material assumptions made during inspection; use an empty array when there are none. Every evidence item must contain exactly `path`, `line`, and `detail`, with a nonempty path/detail and a positive one-based integer line.

Emit only one strict JSON object with exactly these keys: `classification`, `summary`, `evidence`, `specPaths`, and `assumptions`. Do not emit surrounding prose, Markdown, a code fence, an explanation, or any additional field.

The object must satisfy this contract:

- `classification` is exactly one of `SPEC_CONFLICT`, `STALE`, `BLOCKED`, `UNDERSPECIFIED`, or `READY`.
- `summary` is a nonempty string explaining the selected classification.
- `evidence` is an array whose entries contain exactly `path`, `line`, and `detail`; `path` and `detail` are nonempty strings and `line` is a positive one-based integer.
- `specPaths` is an array of unique repository-relative specification or ADR path strings extracted from `Specification`.
- `assumptions` is an array of nonempty strings containing only material assumptions made during inspection.

Do not emit prose outside this object, even when the result is `BLOCKED`, `STALE`, `UNDERSPECIFIED`, or `SPEC_CONFLICT`.

