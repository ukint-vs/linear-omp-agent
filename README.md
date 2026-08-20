# Linear OMP Agent

`linear-omp-agent` is a Linear OAuth Agent Session bridge. Install it as the
bridge between one Linear workspace and one configured Git repository. It
claims a leaf issue that is already `Ready`, prepares an isolated worktree,
runs the OMP implementation session, and carries a successful implementation
to one draft pull request.

Linear remains the canonical implementation tracker. Repository specifications
remain under `docs/specs/`. GitHub is the branch, pull-request, and human
review surface. The bridge never becomes a second issue tracker.

## Execution path

```text
leaf Ready issue with a complete Agent Task
  -> signed Linear Agent Session webhook
  -> one durable issue claim
  -> preflight against current origin/main
  -> locked issue worktree
  -> OMP implementation
  -> exact Verification commands and exact commit validation
  -> push the stored feature branch
  -> one draft pull request
  -> terminal response in the Linear Agent Session
```

The bridge owns execution up to the draft PR. A human reviews and merges the
PR. Linear's native GitHub integration owns review and completion status. The
bridge does not mark a PR ready, review its own diff, merge, or deploy.

V1 supports one Linear OAuth installation, one configured repository, the
`origin` remote, and `BASE_BRANCH=main`. There is no scheduler or polling
loop.

## What to put in a Linear issue

Assign and start a Linear Agent Session only for a leaf issue in the exact
`Ready` state. The issue body must contain nonempty Markdown sections with
these exact headings:

- `Outcome`
- `Context`
- `Specification`
- `Scope`
- `Out of scope`
- `Acceptance criteria`
- `Verification`
- `Deliverable`

`Specification` must point only to repository-relative specification or ADR
files that already exist on `origin/main`. The issue's `Scope`, `Out of scope`,
acceptance criteria, and canonical verification commands are the contract that
OMP follows.

## Daily use

1. Create or update the implementation issue in Linear. Make it a leaf `Ready`
   issue with all required `Agent Task` sections and resolved prerequisites.
2. Assign the issue to the installed Linear OAuth agent and start an Agent
   Session.
3. The signed webhook is acknowledged immediately. The bridge claims the issue
   once, fetches the current `origin/main`, validates the issue and branch
   inputs, and creates a locked worktree under `WORKTREE_ROOT`.
4. OMP runs in that worktree and follows the project's implementation skill.
   Its strict result is `IMPLEMENTED`, `WAITING_FOR_AGENT`, or `FAILED`. The
   bridge accepts `IMPLEMENTED` only when the worktree is clean, every
   required Verification command returned exit code `0`, the reported commit
   is the exact `HEAD`, and `HEAD` is ahead of the stored base SHA.
5. The bridge pushes only the stored feature branch and creates or queries
   exactly one draft PR with the Linear identifier and URL. It persists
   `pr_open`, posts the terminal response, and stops. It does not start a
   verification turn or change the PR's draft/readiness state.
6. A human reviews and merges the PR using the repository's normal branch
   protection. Linear's native GitHub integration updates the issue workflow
   status; it is not duplicated by the bridge.

The stored branch, base SHA, worktree, and OMP session identify one execution.
The bridge does not silently switch repositories, branches, or commits.

## Durable states and continuation

The bridge stores exactly these run states:

| State | Meaning |
| --- | --- |
| `queued` | The signed session was accepted and the issue claim was stored. |
| `preflight` | Issue, repository, base SHA, branch, and worktree preflight is running. |
| `running` | OMP is implementing the issue in the retained worktree. |
| `waiting_for_agent` | A non-happy result or error needs an explicit prompted continuation. |
| `pr_open` | The one draft PR was created and the bridge stopped. |
| `completed` | External completion was confirmed and the run is terminal. |
| `cancelled` | An explicit stop or cancellation ended the run. |

Each run also has nullable `resumePhase`. When present it is exactly one of
`preflight`, `implementation`, or `pr`. It identifies the phase to resume,
not a new execution. `resumePhase` is null for work that has not failed or
been stopped.

Any non-happy preflight, implementation, push, or draft-PR result becomes
`waiting_for_agent`, records concise evidence, retains the worktree, and
stores the phase to resume. An explicit prompted Agent Session resumes that
phase with the retained worktree and OMP session. A prompt received while an
operation is active is acknowledged, but it is not queued for a second turn.

Startup never resumes work. On startup, `queued`, `preflight`, and `running`
runs become `waiting_for_agent` with their phase recorded. Existing
`waiting_for_agent` and `pr_open` runs remain untouched until an explicit
prompt. A stop or cancellation aborts an active OMP operation when possible,
marks the run `cancelled`, and retains its worktree.

There is no automatic replay, verification, review, PR readiness transition,
failure cleanup, merge, or deployment. The bridge removes a worktree
automatically only after independently confirming both a GitHub merge and
Linear completion, and only when that worktree is clean. Every other outcome
retains the worktree for operator cleanup.

## Operator cleanup

Inspect the durable record, branch, and worktree before removing anything:

```bash
git -C "$REPO_ROOT" worktree list
git -C "$WORKTREE_PATH" status --short
git -C "$WORKTREE_PATH" log -1 --oneline
```

Only remove a retained worktree after confirming that no run is active and that
the branch and PR state are understood:

```bash
git -C "$REPO_ROOT" worktree unlock "$WORKTREE_PATH"
git -C "$REPO_ROOT" worktree remove "$WORKTREE_PATH"
```

The bridge performs no automatic cleanup for waiting, cancelled, dirty,
mismatched, or failed runs. Never use `git worktree remove --force`,
`git reset --hard`, branch overwrite, or force-push as recovery. Preserve
recorded evidence for manual recovery. The bridge has no `gh pr merge` or
PR-readiness command path.

## Requirements

- Bun `>=1.3.14`, npm, Git, GitHub CLI (`gh`), and `jq`
- a dedicated Unix service identity named `linear-omp-agent`
- one target repository with an `origin` remote and a protected `main`
- a fine-grained GitHub credential scoped only to that repository
- a public HTTPS URL forwarding Linear requests to `127.0.0.1:8787`
- a Linear administrator for the OAuth app and native GitHub integration

## Control-plane setup

Create the Linear OAuth app manually:

```text
Linear Settings -> API -> New OAuth app
```

Configure:

| Linear setting | Value |
| --- | --- |
| OAuth callback URL | `https://your-domain.example/linear/oauth/callback` |
| Webhook URL | `https://your-domain.example/linear/webhook` |
| OAuth scopes | `read, write, app:assignable, app:mentionable` |
| Webhook events | Agent Session and Issue |

Do not grant the OAuth app the `admin` scope. Configure Linear's native
GitHub integration so draft, ready, merged, and closed-unmerged PRs follow the
workspace's existing issue workflow. The bridge only performs `Ready` to
`In Progress` ownership before implementation. Human review and merge remain
required.

Use a fine-grained GitHub credential limited to the configured repository:

| Repository permission | Access |
| --- | --- |
| Metadata | Read |
| Contents | Read and write |
| Pull requests | Read and write |

Do not grant Issues, Actions, Deployments, Administration, organization, or
account permissions. Protect `main` with pull-request review and rejected
force-pushes. Keep the service identity out of ruleset bypass and update
allowances.

## Service and filesystem boundary

Run the service as `linear-omp-agent:linear-omp-agent` with no login shell,
privileged supplementary groups, or production-secret access. Keep bridge
code root-owned and keep the service's writable state under its dedicated
state directory:

```text
/opt/linear-omp-agent                         bridge code and dist
/etc/linear-omp-agent/linear-omp-agent.env   protected configuration
/var/lib/linear-omp-agent/repository         one configured repository
/var/lib/linear-omp-agent/worktrees          retained issue worktrees
/var/lib/linear-omp-agent/omp-sessions       persistent OMP sessions
/var/lib/linear-omp-agent/state/bridge.sqlite durable bridge state
/var/lib/linear-omp-agent/oauth/             Linear OAuth JSON files
```

Keep the environment file, OAuth files, provider credentials, deploy keys,
production database credentials, and environment dumps outside
`REPO_ROOT` and `WORKTREE_ROOT`. OMP secret obfuscation is defense in depth;
Unix ownership, permissions, repository scope, and branch protection are the
actual boundary.

## Configuration

Use the environment file at
`/etc/linear-omp-agent/linear-omp-agent.env`:

```dotenv
LINEAR_CLIENT_ID=
LINEAR_CLIENT_SECRET=
LINEAR_WEBHOOK_SECRET=
INSTALL_SECRET=
LINEAR_REDIRECT_URI=https://your-domain.example/linear/oauth/callback
BASE_URL=https://your-domain.example

REPO_ROOT=/var/lib/linear-omp-agent/repository
BASE_BRANCH=main
WORKTREE_ROOT=/var/lib/linear-omp-agent/worktrees
OMP_SESSION_DIR=/var/lib/linear-omp-agent/omp-sessions
BRIDGE_DB_PATH=/var/lib/linear-omp-agent/state/bridge.sqlite
OMP_PROGRESS_DEBOUNCE_MS=3000
OMP_PROGRESS_HEARTBEAT_MS=300000
OMP_PROGRESS_LONG_TOOL_MS=30000
OMP_TIMEOUT_MS=1800000

HOST=127.0.0.1
PORT=8787
TOKEN_STORE_PATH=/var/lib/linear-omp-agent/oauth/linear-tokens.json
STATE_STORE_PATH=/var/lib/linear-omp-agent/oauth/oauth-states.json
```

`INSTALL_SECRET` must contain at least 16 characters. Keep the database path
and the two OAuth JSON paths distinct.

## Build and service installation

See `INSTALL.md` for the complete host setup, least-privilege ruleset check,
and HTTPS configuration. The essential release commands are:

```bash
set -e
/opt/bun/bin/bun --version
cd /opt/linear-omp-agent
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm install
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm run typecheck
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm test
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm run build
sudo install -Dm644 systemd/linear-omp-agent.service.template \
  /etc/systemd/system/linear-omp-agent.service
sudo systemctl daemon-reload
sudo systemctl enable --now linear-omp-agent
```

The unit runs `/usr/bin/env bun dist/server.js` with Bun on `PATH`, uses
`ProtectSystem=strict`, and writes only beneath
`/var/lib/linear-omp-agent`.

Expose only these routes through HTTPS:

| Endpoint | Protection |
| --- | --- |
| `/healthz` | none; optional health check |
| `/linear/install` | `INSTALL_SECRET` |
| `/linear/oauth/callback` | OAuth `state` |
| `/linear/webhook` | Linear HMAC signature and timestamp |

Install the Linear app at:

```text
https://your-domain.example/linear/install?install_secret=YOUR_INSTALL_SECRET
```

## Deliberate limits

- one configured repository, `origin`, and `main` branch
- one issue-keyed execution and one draft PR per run
- no scheduler, polling loop, replay engine, or queued follow-up turns
- no bridge-owned PR verification, review, readiness transition, merge, or deploy
- no automatic cleanup of failed, cancelled, dirty, or retained worktrees
- no GitHub Issues creation or two-way issue synchronization

When a retained run needs work, send an explicit prompted Agent Session for
the same Linear issue. If the worktree is dirty or the durable record does
not match the branch, commit, or PR, stop and recover it manually.

## Repository layout

- `src/`: TypeScript service source
- `test/`: Bun behavior tests
- `systemd/linear-omp-agent.service.template`: systemd unit
- `.env.example`: configuration reference
- `dist/`: compiled output, ignored by Git
