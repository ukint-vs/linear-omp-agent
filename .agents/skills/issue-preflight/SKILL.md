---
name: issue-preflight
description: Perform a read-only preflight of a Linear issue against its specification, ADRs, and current repository code, then return one strict classification result.
---

# Issue preflight

You are a read-only gate for implementation work. Inspect the supplied Linear issue and its complete Agent Task, exactly the caller-validated repository-relative paths in `specPaths`, and the current code in the assigned worktree. The caller-validated paths are the complete canonical-document input for this run. Use only read-only inspection (`read`, `grep`, `glob`, and `lsp`). Do not edit, create, delete, rename, format, stage, commit, push, or otherwise mutate any file, issue, branch, worktree, or external service. Do not run shell commands, tests, builds, formatters, linters, or migrations.

The caller extracts paths only from the issue's `Specification` field and validates them before invoking this skill. Read exactly the supplied `specPaths`; do not extract additional paths, follow links to other documents, search or glob for more specifications or ADRs, or substitute paths from the issue description. A path that the caller identifies as an ADR is canonical regardless of its directory; use that caller role rather than a `docs/adr` prefix. Treat absolute paths, traversal paths, paths outside the assigned worktree, and missing or non-file paths reported by the caller as an unresolved prerequisite. For each such invalid path, return `BLOCKED` evidence with `path` set to the issue URL plus the `Specification` field (for example, `<issue URL>#Specification`), `line` set to `1`, and `detail` naming the raw path and validation failure; exclude invalid paths from `specPaths`. Inspect the relevant callers, data flow, tests, configuration, and current implementation rather than relying on filenames or the issue description alone. Record repository evidence with the exact repository-relative path, one-based line number, and a concise factual detail.

Compare all observed claims across the issue, the caller-validated canonical paths, and current code. If any of these sources disagree or their intended behavior cannot be reconciled, explicitly invoke `/skill:spec-drift` with only the caller-validated paths, any ADR designations supplied by the caller, line evidence, and competing claims before deciding the result. Use its finding as additional evidence; never edit or silently rewrite a source. Distinguish a stale implementation or already-landed work from a contradiction among canonical sources. An unavailable Linear or repository prerequisite is `BLOCKED`; a missing implementation decision, acceptance criterion, or verification contract is `UNDERSPECIFIED`.

Collect every applicable finding before classifying. Resolve multiple findings using this exact precedence, from highest to lowest:

1. `SPEC_CONFLICT` — the issue, specification, or ADR sources contradict one another.
2. `STALE` — the work already landed or the issue assumptions no longer match current `main`.
3. `BLOCKED` — an unresolved Linear or environment prerequisite prevents execution.
4. `UNDERSPECIFIED` — an implementation decision, acceptance criterion, or verification contract is missing.
5. `READY` — current code and canonical documents make the issue executable.

Never select `READY` merely because inspection was incomplete. Never invent a sixth classification, downgrade a higher-precedence finding, use a hidden fallback, or report an uncertainty outside the result object. `specPaths` must contain exactly the unique caller-validated paths from the issue's `Specification` field that were inspected; do not add paths discovered through document links or current-code search, and never include invalid paths. Use an empty array only when the caller supplied no valid paths. `assumptions` must contain only explicit, material assumptions made during inspection; use an empty array when there are none. Every evidence item must contain exactly `path`, `line`, and `detail`, with a nonempty path/detail and a positive one-based integer line.

Emit only one strict JSON object with exactly these keys: `classification`, `summary`, `evidence`, `specPaths`, and `assumptions`. Do not emit surrounding prose, Markdown, a code fence, an explanation, or any additional field.

The object must satisfy this contract:

- `classification` is exactly one of `SPEC_CONFLICT`, `STALE`, `BLOCKED`, `UNDERSPECIFIED`, or `READY`.
- `summary` is a nonempty string explaining the selected classification.
- `evidence` is an array whose entries contain exactly `path`, `line`, and `detail`; `path` and `detail` are nonempty strings and `line` is a positive one-based integer.
- `specPaths` is an array containing exactly the unique caller-validated repository-relative paths supplied from `Specification`; it contains no invalid, unvalidated, duplicate, or newly discovered path.
- `assumptions` is an array of nonempty strings containing only material assumptions made during inspection.

Do not emit prose outside this object, even when the result is `BLOCKED`, `STALE`, `UNDERSPECIFIED`, or `SPEC_CONFLICT`.

