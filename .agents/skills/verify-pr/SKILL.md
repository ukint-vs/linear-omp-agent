---
name: verify-pr
description: Verify an implementation branch in a fresh OMP session against origin/main...HEAD, the Linear issue, and its canonical specifications. Inspect the complete diff, rerun the issue's required verification, detect out-of-scope changes, and emit only a strict PASS or FAIL result without editing, merging, or deploying.
---

# Verify a pull request

Use this skill only in a fresh OMP session created for verification. The assigned worktree and branch are the sole review surface. The comparison is exactly `origin/main...HEAD`; do not silently substitute another base, a local `main`, a previous session, or a partial diff.

## Inputs

The session receives:

- the Linear issue, including its title, description, scope, out-of-scope constraints, acceptance criteria, and exact `Verification` commands;
- the repository worktree, checked-out `HEAD`, and stored base branch;
- repository-relative specification and ADR paths linked from the issue's `Specification` section.

Treat the Linear issue and the linked canonical repository documents as the requirements. Do not infer new requirements from a README, commit message, or the implementation's own claims. If a required input is absent, contradictory, unreadable, or outside the assigned worktree, verification fails.

## Read-only rules

This session may inspect files, search text, inspect language-server diagnostics, inspect Git history and the complete committed diff, and execute the exact required verification commands. It must not edit, create, delete, format, stage, reset, rebase, commit, push, change branches, change refs, alter issue/specification files, mutate Linear or GitHub state, merge, release, or deploy. Do not invoke tools or commands that provide any of those capabilities. A verification command that itself requests a mutation, merge, release, or deployment is an invalid verification contract: do not execute it and report `FAIL` with evidence.

The verifier is an independent reviewer, not an implementation agent. Never repair a failing check, rewrite a spec, update a lockfile, remove generated output, or otherwise change the worktree. If a check leaves tracked or untracked changes, stop, preserve the evidence, and report `FAIL`.

## Procedure

1. Confirm the session is fresh and the worktree is the assigned repository. Inspect the current branch, `HEAD`, and worktree status. A dirty worktree, an unexpected branch, or an unavailable `origin/main` is a failure because the reviewed commit is not an isolated implementation result.
2. Inspect the entire `origin/main...HEAD` change, not only its summary. Read the complete name/status diff with rename information, then read every changed file's full patch and the surrounding source needed to understand behavior. Inspect the relevant commit history. Do not omit generated files, configuration, migrations, tests, scripts, or deletions.
3. Read every required issue section and every repository-relative path in `Specification`. Confirm each path exists inside the worktree and read the complete relevant documents. Compare the implementation with the issue's outcome, context, specification, scope, out-of-scope rules, acceptance criteria, and deliverable. Identify missing behavior, regressions, contradictory assumptions, and changes that are not required by or permitted by the issue.
4. Check scope file by file and behavior by behavior. Treat unrelated refactors, dependency or configuration changes without acceptance justification, secret or credential changes, edits outside the assigned repository, and changes that expand the issue beyond its stated scope as out of scope. A passing test cannot excuse an out-of-scope change.
5. Run every command in the issue's `Verification` section exactly as written, in the assigned worktree, without replacing, narrowing, reordering, or inventing commands. Capture each command and exit code. A missing, ambiguous, unavailable, or non-zero required check is a failure. After each command, inspect worktree status and stop if it changed tracked or untracked files. The verification commands are evidence only; they never authorize source edits or repository operations.
6. Reconcile all findings before deciding. `PASS` requires a clean worktree, a complete diff review, readable and mutually consistent canonical requirements, every acceptance criterion satisfied, no out-of-scope change, and exit code zero for every required verification command. Any single unmet condition is `FAIL`; do not average findings or hide a failure behind a successful test.

## Evidence requirements

Every result includes at least one evidence item. Evidence must be concrete and reproducible:

- use a repository-relative path and a positive 1-based line number for source, test, configuration, and specification findings;
- use `verification` as the path and line `1` for a command result, with the exact command and exit code in `detail`;
- describe the observed fact and the requirement it satisfies or violates;
- for a clean result, include evidence for the reviewed diff, acceptance/specification fit, and required verification; for a failed result, include every material blocking finding.

Do not include unsupported assumptions, hidden chain-of-thought, or prose outside the result object.

## Output contract

Emit exactly one JSON object and nothing else. Validate it against this strict schema before returning it:

```json
{
  "type": "object",
  "additionalProperties": false,
  "required": ["classification", "summary", "evidence"],
  "properties": {
    "classification": { "type": "string", "enum": ["PASS", "FAIL"] },
    "summary": { "type": "string", "minLength": 1 },
    "evidence": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["path", "line", "detail"],
        "properties": {
          "path": { "type": "string", "minLength": 1 },
          "line": { "type": "integer", "minimum": 1 },
          "detail": { "type": "string", "minLength": 1 }
        }
      }
    }
  }
}
```

`classification` is exactly `PASS` or `FAIL`; `summary` is concise; `evidence` is the complete list of concrete findings. Do not add `verification`, `changedFiles`, `commit`, `error`, markdown fences, status commentary, or any other key. A `PASS` is allowed only after every required check succeeds; otherwise emit `FAIL`.
