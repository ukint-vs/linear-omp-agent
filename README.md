# Linear OMP Agent

`linear-omp-agent` is a durable execution bridge between Linear Agent Sessions and the OMP SDK. It accepts signed Linear webhooks, claims one ready issue in SQLite, executes it in a locked Git worktree for one configured repository, and carries the result to a verified pull request.

Linear is the canonical tracker for implementation work. Repository specifications stay under `docs/specs`. GitHub is used only for feature branches, pull requests, and human review.

## V1 execution contract

```text
Ready Linear issue
  -> signed Agent Session webhook
  -> durable SQLite claim
  -> preflight against current origin/main
  -> locked issue worktree
  -> OMP implementation and issue verification
  -> one draft pull request
  -> fresh OMP pull-request verification
  -> ready pull request and human review
  -> GitHub-confirmed merge plus Linear Done
  -> clean worktree removal
```

V1 supports one Linear installation, one configured Git repository, the `origin` remote, and `BASE_BRANCH=main`. It has no scheduler or polling loop. Signed webhooks drive live lifecycle changes, and startup reconciliation recovers durable nonterminal runs.

The bridge does not create or synchronize GitHub Issues. It does not merge pull requests, push `main`, bypass branch protection, or run deployment actions.

### V1 acceptance matrix

Before enabling autonomous execution, exercise the durable path with the following cases. A smoke command or webhook failure must stop the enclosing command block.

| Case | Required result |
| --- | --- |
| Normal `READY` issue | One `queued` row reaches `preflight`; preflight records the current base and creates one locked worktree, the exact Linear `Ready → In Progress` transition succeeds, and only then does SQLite transition `preflight → running`. One draft PR is created, fresh verification passes, and completion requires a ready PR, Linear Done, and a GitHub-confirmed merge. |
| Duplicate Agent Session webhook | Deliver the same webhook twice. Keep one SQLite row keyed by issue, one worktree, and one OMP turn; the second delivery is idempotent and does not claim or execute again. |
| `BLOCKED` | An unresolved Linear or environment prerequisite leaves the run `blocked`, stores compact JSON evidence, leaves the issue workflow status unchanged, and removes only a still-clean preflight worktree. |
| `STALE` | Code already landed or the issue assumptions no longer match current `main`; leave the run `blocked` with evidence and do not execute implementation. |
| `UNDERSPECIFIED` | A required implementation, acceptance, or verification decision is missing; leave the run `blocked` with an elicitation and no implementation turn. |
| `SPEC_CONFLICT` | Issue, specification, or ADR sources contradict one another; leave the run `blocked` with path/line evidence and do not mutate the canonical documents. |
| Service restart during `running` | Reconcile the interrupted run to `waiting_for_agent`, retain and validate its worktree and OMP session, and require explicit continuation without starting a duplicate turn. |
| Failed fresh PR verification | Keep the PR draft, transition to `waiting_for_agent`, store/post verification evidence, and never mark the PR ready or the run complete. |
| Failed implementation Verification | In a separate run from fresh PR verification, make an implementation `Verification` command exit nonzero (for example, exit `23`). Confirm the failure and exit code are recorded and that the stored branch is not pushed, no PR is created, `gh pr ready` is never called, and neither Linear Done nor completion is claimed. |
| Closed, unmerged PR | Keep the issue In Progress, transition to `waiting_for_agent`, and retain the worktree for explicit recovery. |
| Dirty cancellation or cleanup | Leave the dirty worktree in place, record manual-recovery evidence, and never force-remove, hard-reset, overwrite the branch, or force-push. |

The four named non-`READY` classifications are exhaustive for V1: `BLOCKED`, `STALE`, `UNDERSPECIFIED`, and `SPEC_CONFLICT`.

## Requirements

- Bun `>=1.3.14` available at `/opt/bun/bin/bun`
- npm, Git, GitHub CLI (`gh`), and `jq` for branch-protection verification
- a dedicated Unix user and group named `linear-omp-agent`
- one target repository and a fine-grained GitHub credential scoped only to it
- a public HTTPS URL that forwards Linear requests to `127.0.0.1:8787`
- a Linear administrator for the OAuth app and native GitHub integration

## Manual control-plane setup

### Linear

Create the OAuth application manually at:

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

Do not grant the OAuth app the `admin` scope.

An administrator must also configure Linear's native GitHub integration before autonomous execution:

- a draft pull request keeps the issue In Progress
- a ready, open pull request moves the issue to the workspace's existing review-category status
- a merged pull request moves the issue to Done
- a closed, unmerged pull request leaves or returns the issue to In Progress

The bridge is the only writer for Ready to In Progress. The native integration owns review and completion workflow changes. Do not configure a second review status writer or GitHub Issues synchronization.

References:

- https://linear.app/developers/oauth-2-0-authentication
- https://linear.app/developers/webhooks
- https://linear.app/developers/agent-best-practices

### GitHub

Use a fine-grained credential limited to the configured repository. Grant exactly:

| Repository permission | Access |
| --- | --- |
| Metadata | Read |
| Contents | Read and write |
| Pull requests | Read and write |

Do not grant Issues, Actions, Deployments, Administration, organization, or account permissions.

Create an active repository ruleset named `linear-omp-main-protection` targeting `refs/heads/main`. Configure it as follows:

- enable `Restrict updates`; allow updates or bypass only for an explicitly named human release/admin team
- keep `linear-omp-agent` out of both the allowed update actors and the ruleset bypass actors
- require a pull request and at least one human approval
- reject force pushes

With `Restrict updates` active and the service identity absent from the allowed/bypass lists, its `Contents: Read and write` token can push feature branches but cannot update `main`. A human with separate authority performs the merge.

Verify the active ruleset as the service identity after its GitHub CLI credentials are configured:

```bash
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  sh <<'RULESET_CHECK'
set -eu
SERVICE_ID="$(gh api user --jq '.id')"
gh api repos/OWNER/REPOSITORY/rulesets |
  jq -e --arg service_id "$SERVICE_ID" '
    def configured_actor_ids:
      [
        .bypass_actors[]?.actor_id,
        .allowed_actors[]?.actor_id,
        .allowed_actors[]?.id,
        .rules[]?.parameters?.allowed_actors[]?.actor_id,
        .rules[]?.parameters?.allowed_actors[]?.id,
        .rules[]?.parameters?.update_allowances[]?.actor_id,
        .rules[]?.parameters?.update_allowances[]?.id
      ]
      | map(select(. != null) | tostring);
    [.[] | select(.name == "linear-omp-main-protection")] |
    if length != 1 then error("missing or duplicate main ruleset") else .[0] end |
    . as $r |
    if ($r.enforcement != "active"
        or (($r.conditions.ref_name.include // []) | index("refs/heads/main")) == null
        or (any($r.rules[]?; .type == "update") | not)
        or (any($r.rules[]?; .type == "pull_request") | not)
        or (any($r.rules[]?;
              .type == "pull_request"
              and ((.parameters.required_approving_review_count // 0) >= 1)
            ) | not)
        or (any($r.rules[]?; .type == "non_fast_forward") | not)
        or (($r | configured_actor_ids | index($service_id)) != null)
        or ($r.current_user_can_bypass != "never"))
    then error("main ruleset is missing active Restrict updates, required approval, non-fast-forward, service-identity exclusion, or service-bypass authority")
    else {
      name: $r.name,
      enforcement: $r.enforcement,
      current_user_can_bypass: $r.current_user_can_bypass,
      restrict_updates_on_main: any($r.rules[]?; .type == "update"),
      required_approvals: ([$r.rules[]? | select(.type == "pull_request") | (.parameters.required_approving_review_count // 0)][0]),
      non_fast_forward: any($r.rules[]?; .type == "non_fast_forward"),
      configured_actor_ids: ($r | configured_actor_ids),
      service_identity_id: $service_id
    }
    end'
RULESET_CHECK
```

The heredoc runs both the ruleset query and its `jq` verification as `linear-omp-agent`. `SERVICE_ID` is fetched inside that service shell and passed to `jq` with `--arg`; an operator-account identity must not be substituted. The command fails unless the active ruleset includes `refs/heads/main`, its `update` rule (the `Restrict updates` rule), a `pull_request` rule with `required_approving_review_count >= 1`, and `non_fast_forward`, unless the service identity is absent from every exposed allowed or bypass actor list, and unless the response reports `current_user_can_bypass == "never"`. Requiring `never` prevents team, role, or administrator authority from granting an indirect service bypass.


## Service identity and filesystem boundary

Run the system service as `linear-omp-agent:linear-omp-agent`. Give this identity no login shell, no supplementary privileged groups, and no access to production secrets.

Use this layout:

| Path | Owner and mode | Purpose |
| --- | --- | --- |
| `/opt/linear-omp-agent` | `root:root`, not group/world writable | bridge code, dependencies, and `dist` |
| `/etc/linear-omp-agent` | `root:linear-omp-agent`, `0750` | service configuration directory |
| `/etc/linear-omp-agent/linear-omp-agent.env` | `root:linear-omp-agent`, `0640` | bridge, Linear, and approved non-production credentials |
| `/var/lib/linear-omp-agent` | `linear-omp-agent:linear-omp-agent`, `0700` | systemd `StateDirectory` and service home |
| `/var/lib/linear-omp-agent/repository` | service-owned, enclosed by the `0700` state directory | the single configured repository |
| `/var/lib/linear-omp-agent/worktrees` | service-owned | issue worktrees |
| `/var/lib/linear-omp-agent/omp-sessions` | service-owned | persistent OMP sessions |
| `/var/lib/linear-omp-agent/state/bridge.sqlite` | service-owned | durable run state |
| `/var/lib/linear-omp-agent/oauth/linear-tokens.json` | service-owned | Linear OAuth tokens |
| `/var/lib/linear-omp-agent/oauth/oauth-states.json` | service-owned | short-lived OAuth state |

Keep the environment file, OAuth files, OMP provider credentials, and GitHub CLI credential outside `REPO_ROOT` and `WORKTREE_ROOT`. Never put production secrets, production database credentials, deploy keys, environment dumps, or copied home-directory credentials in the target repository or an issue worktree.

OMP sessions enable provider-visible secret obfuscation. Treat it as defense in depth only. Unix ownership, directory permissions, repository scope, and branch protection are the security boundary.

## Configuration

Store the production environment at `/etc/linear-omp-agent/linear-omp-agent.env`:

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

`INSTALL_SECRET` protects the OAuth install endpoint and must contain at least 16 characters. `LINEAR_REDIRECT_URI` must exactly match Linear. The database path and both OAuth JSON paths must remain distinct.

## Build and exact checks

Build and check the root-owned release from `/opt/linear-omp-agent`:

```bash
set -e
/opt/bun/bin/bun --version
cd /opt/linear-omp-agent
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm install
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm run typecheck
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm test
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm run build
```

After the service, HTTPS route, and Linear OAuth installation are ready, run both smoke checks as the service identity with its protected environment:

```bash
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  sh -c 'set -e; set -a; . /etc/linear-omp-agent/linear-omp-agent.env; set +a; cd /opt/linear-omp-agent && npm run smoke:webhook && npm run smoke:linear'
```

`/opt/bun/bin/bun --version` must report at least `1.3.14`. Every install, typecheck, test, build, and smoke command must exit with status zero before enabling autonomous execution.

## Install the systemd service

The supplied unit runs as the dedicated service identity with:

```text
WorkingDirectory=/opt/linear-omp-agent
EnvironmentFile=/etc/linear-omp-agent/linear-omp-agent.env
HOME=/var/lib/linear-omp-agent
ExecStart=/usr/bin/env bun dist/server.js
```

Install and start the system unit:

```bash
set -e
sudo install -Dm644 systemd/linear-omp-agent.service.template \
  /etc/systemd/system/linear-omp-agent.service
sudo systemctl daemon-reload
sudo systemctl enable --now linear-omp-agent
sudo systemctl status linear-omp-agent --no-pager
```

Inspect logs and the local health endpoint:

```bash
set -e
sudo journalctl -u linear-omp-agent -n 100 --no-pager
curl -fsS http://127.0.0.1:8787/healthz
```

Expose only these routes through HTTPS:

| Endpoint | Protection |
| --- | --- |
| `/healthz` | none; optional public health check |
| `/linear/install` | `INSTALL_SECRET`; use only for installation |
| `/linear/oauth/callback` | OAuth `state` |
| `/linear/webhook` | Linear HMAC signature and timestamp |

Rate-limit `/linear/install` and invalid or noisy webhook traffic at the reverse proxy. Install the Linear app by visiting:

```text
https://your-domain.example/linear/install?install_secret=YOUR_INSTALL_SECRET
```

## Startup reconciliation

On service startup, the bridge reads every nonterminal run from `BRIDGE_DB_PATH`:

- `queued` and `preflight` runs resume only their safe preflight path
- an interrupted `running` run becomes `waiting_for_agent`; the bridge requests explicit continuation and never duplicates the OMP turn
- `waiting_for_agent` runs retain and validate their worktree, branch, OMP session, and pull request before requesting continuation
- `pr_open` and `review` runs are reconciled against both Linear and GitHub
- completion requires both Linear Done and a GitHub-confirmed merge
- missing or mismatched durable artifacts make the run fail with recorded evidence
- interrupted terminal cleanup is retried before the terminal state is recorded

There is no periodic scheduler. If reconciliation requests continuation, respond through the existing Linear Agent Session.

## Worktree retention and cleanup

| Situation | Policy |
| --- | --- |
| Preflight result is not `READY` | remove the still-clean worktree and retain classification evidence |
| `waiting_for_agent` or `failed` | retain the worktree for explicit recovery |
| Draft, open, or review pull request | retain the worktree |
| Pull request closed without merge | retain the worktree and require explicit continuation |
| Clean cancellation | unlock and remove the worktree |
| Dirty cancellation | retain the worktree and record manual-recovery evidence |
| Linear Done plus GitHub-confirmed merge | unlock and remove the clean worktree, then record completion |

Cleanup never uses a forced worktree removal, hard reset, branch overwrite, or force push. Resolve a dirty or mismatched worktree manually from the recorded evidence instead of deleting it.

## Repository layout

- `src/`: TypeScript service source
- `test/`: Bun behavior tests
- `systemd/linear-omp-agent.service.template`: system systemd unit
- `.env.example`: configuration reference
- `dist/`: compiled output, ignored by Git
