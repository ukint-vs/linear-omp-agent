---
name: spec-drift
description: Compare the Linear implementation issue, caller-validated repository specifications, ADRs, and current code to classify stale code assumptions versus conflicting canonical documents without changing any file.
---

# Spec drift

Use this skill only as a read-only investigation during issue preflight. Its job is to
separate a stale implementation assumption from a contradiction between canonical
sources. Do not implement the issue, repair code, rewrite a specification, or infer a
resolution that the sources do not state.

## Inputs and source boundaries

Read the issue execution context supplied by `issue-preflight`, including the issue
identifier, description, acceptance criteria, verification commands, the complete
caller-validated `specPaths` allowlist, and any ADR designations supplied by that
caller. Read exactly those repository-relative Markdown paths and the relevant
current-code and test lines in the worktree. Do not extract additional paths, follow
links or references to other documents, search or glob for specifications or ADRs, or
adopt an unrelated document as a new requirement. A supplied path that the caller
identifies as an ADR is canonical regardless of its directory; use that caller role
rather than a `docs/adr` prefix. Invalid paths from the issue's `Specification` field
are not caller-validated inputs: `issue-preflight` reports them against the issue
URL's `Specification` field at line `1` and excludes them from `specPaths`.

Treat sources as follows:

- The Linear issue is the canonical statement of the requested outcome, scope,
  acceptance criteria, and verification contract.
- Each caller-validated path is canonical for the document role supplied by the issue
  or caller. A path identified as an ADR is canonical for its architectural decision
  and stated constraints regardless of directory; use that role, not a directory
  prefix, to determine whether it is an ADR. If an ADR explicitly supersedes an older
  decision, record that relationship and do not treat the superseded text as an active
  contradiction.
- Current code, tests, comments, generated files, and branch history are observations
  of implementation state, never authority over the issue, a specification, or an ADR.

Do not invent a hierarchy between canonical documents. Explicit supersession language
is evidence; recency, filename order, or a guessed owner is not. When two active
canonical sources make incompatible normative demands, report the contradiction rather
than choosing one.

## Classification rules

Return `SPEC_CONFLICT` when two or more active canonical sources contradict one
another. A contradiction is material and normative: the sources require incompatible
behavior, API shape, data model, state transition, migration, scope, or acceptance
result. Cite the smallest passages from both sides. A canonical document disagreeing
with current code is not by itself a spec conflict, because code is not a canonical
source.

Return `STALE` when the canonical sources agree but the issue's implementation
assumptions no longer describe current `main` or the requested work is already present.
Typical evidence includes:

- the issue names a symbol, path, API, or flow that current code moved or removed while
  the caller-validated canonical documents remain consistent;
- current `main` already satisfies the issue's requested behavior and acceptance
  criteria, so executing it again would duplicate landed work; or
- the issue is based on an older repository shape and its stated verification or
  integration assumptions cannot be true of current `main`.

Do not call an ordinary missing implementation stale. If the issue and canonical
sources agree and current code simply does not implement the requested change, that is
normal work for a `READY` preflight result. Likewise, a failing test or an incomplete
feature is not a contradiction unless a canonical source explicitly requires the
opposite behavior.

If an apparent discrepancy disappears after reading the complete cited sections,
report `READY` so `issue-preflight` can continue with its other gates. Never use
`BLOCKED` or `UNDERSPECIFIED` to hide a source comparison that belongs to this skill;
the caller owns those classifications.

When more than one drift finding remains, apply the approved overall precedence:
`SPEC_CONFLICT` before `STALE`, then `BLOCKED`, `UNDERSPECIFIED`, and `READY`. This
skill emits `SPEC_CONFLICT`, `STALE`, or `READY`; `issue-preflight` combines that
result with its other findings using the same order.

## Evidence requirements

Every material conclusion must be backed by at least two precise observations when
possible: both contradictory canonical passages for `SPEC_CONFLICT`, or the relevant
canonical passage plus the current-code observation for `STALE`. Cite repository files
with worktree-relative POSIX paths and one-based line numbers. For a Linear field that
has no file line, cite its stable issue URL plus the field as `<issue URL>#<field>` in
`path` (use `#Specification` for an invalid Specification path), use line `1`, and
explain the field in `detail`. Do not cite a directory, a whole document without a
line, a guessed line, or an uninspected path.

Each evidence item has exactly three keys: `path`, `line`, and `detail`.

Keep `detail` factual and comparative. State what the cited line says and why it
supports the classification; do not include a proposed patch or an unsupported
interpretation. Include enough evidence for `issue-preflight` to post a concise
elicitation without reopening the investigation.

## Required output

After reading the relevant sources, emit only one strict JSON object and no Markdown,
commentary, or code fence. The object has exactly these top-level keys:

- `classification`: exactly `SPEC_CONFLICT`, `STALE`, or `READY`.
- `summary`: a concise nonempty explanation of the conclusion.
- `evidence`: an array of objects with only `path`, positive integer `line`, and
  nonempty `detail`.
- `specPaths`: exactly the caller-validated repository-relative paths supplied to this
  skill, once each in stable order. Do not include invalid or unvalidated paths,
  duplicate entries, or documents discovered through links or source search.
- `assumptions`: only explicit, unresolved assumptions needed to interpret the
  evidence; use an empty array when none remain. Never turn a guess into an
  assumption that changes the classification.

A `SPEC_CONFLICT` result must cite every active canonical side of the contradiction. A
`STALE` result must cite the canonical requirement and the current-code or current-main
observation showing that the issue's assumption is obsolete. A `READY` result must
state why the suspected discrepancy was resolved and may carry an empty evidence array
only when no material drift remains.


## Non-mutation rule

This skill is strictly observational. Use read-only inspection only. Never edit,
format, generate, delete, rename, stage, commit, reset, checkout, fetch, push, or
otherwise mutate specifications, ADRs, source code, tests, Git state, Linear state,
or the worktree. Never apply a speculative fix to make the sources agree. Return the
evidence and classification to `issue-preflight`; unresolved disagreement must remain
visible to the caller.
