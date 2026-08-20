# Install `linear-omp-agent`

Install `linear-omp-agent` as a Linear OAuth Agent Session bridge. It accepts
signed Linear webhooks, runs OMP in one isolated worktree for one configured
repository, and opens one draft pull request after a successful
implementation. A human reviews and merges the pull request.

Linear is the canonical implementation tracker. GitHub is only the feature
branch, pull-request, and human review surface. The bridge owns execution up
to the draft PR, not review, readiness, merge, or deployment.

## Required result

The installed service must:

- run as `linear-omp-agent:linear-omp-agent`
- read root-owned code from `/opt/linear-omp-agent`
- read configuration from `/etc/linear-omp-agent/linear-omp-agent.env`
- write only under `/var/lib/linear-omp-agent`
- operate on one repository with `origin` and `BASE_BRANCH=main`
- claim each Linear issue once by issue ID
- create a locked issue worktree and retain it for recovery
- run OMP only in that worktree
- validate the exact canonical Verification command results and exact commit
- push only the stored feature branch
- create or query exactly one draft PR
- never merge, mark a PR ready, bypass branch protection, push `main`, or deploy

Do not enable autonomous execution until the filesystem, GitHub, Linear, and
branch-protection checks below are complete.

## 1. Check prerequisites

Require Bun `>=1.3.14` at `/opt/bun/bin/bun`, npm, Git, GitHub CLI, `jq`,
systemd, sudo access, and a public HTTPS route to `127.0.0.1:8787`.

```bash
set -e
/opt/bun/bin/bun --version
npm --version
git --version
gh --version
jq --version
systemctl --version
```

If the bridge source is not already installed, clone it:

```bash
sudo git clone https://github.com/ukint-vs/linear-omp-agent.git /opt/linear-omp-agent
```

If `/opt/linear-omp-agent` already contains the checkout, update it without
overwriting local operator changes. The final code tree must be owned by
`root:root` and must not be writable by the service identity.

## 2. Create the service identity and directories

Create a system user with its own group, no login shell, no privileged
supplementary groups, and `/var/lib/linear-omp-agent` as its home:

```bash
set -e
id linear-omp-agent >/dev/null 2>&1 || \
  sudo useradd --system --user-group \
    --home-dir /var/lib/linear-omp-agent \
    --shell /usr/sbin/nologin \
    linear-omp-agent
```

Create the protected configuration and state layout:

```bash
set -e
sudo install -d -o root -g root -m 0755 /opt/linear-omp-agent
sudo install -d -o root -g linear-omp-agent -m 0750 /etc/linear-omp-agent
sudo install -d -o linear-omp-agent -g linear-omp-agent -m 0700 \
  /var/lib/linear-omp-agent \
  /var/lib/linear-omp-agent/repository \
  /var/lib/linear-omp-agent/worktrees \
  /var/lib/linear-omp-agent/omp-sessions \
  /var/lib/linear-omp-agent/state \
  /var/lib/linear-omp-agent/oauth
sudo chown -R root:root /opt/linear-omp-agent
sudo chmod -R go-w /opt/linear-omp-agent
```

The service identity's accessible working data must be limited to the bridge
code, one repository and its worktrees, OMP sessions, bridge SQLite state,
OAuth state, and approved non-production credentials. Do not add it to Docker,
production, database, deployment, or administrator groups.

## 3. Configure the GitHub boundary

Ask a GitHub administrator to create a fine-grained credential for the
service identity. Limit it to the configured repository and grant exactly:

```text
Metadata:      Read
Contents:      Read and write
Pull requests: Read and write
```

Do not grant Issues, Actions, Deployments, Administration, organization, or
account permissions.

Create an active repository ruleset named `linear-omp-main-protection`
targeting `refs/heads/main`. Configure:

- `Restrict updates` enabled; only an explicitly named human release/admin team
  may update or bypass the rule
- `linear-omp-agent` absent from the allowed update actors and bypass actors
- pull requests required, with at least one human approval
- force pushes rejected

This restriction blocks direct updates to `main` from the service identity
even though its token has `Contents: Read and write` for feature branches. The
service identity may create a draft pull request, but a human performs review
and merge.

Authenticate GitHub CLI as the service identity without putting the token on
the command line:

```bash
set -e
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  gh auth login --hostname github.com --git-protocol https --with-token
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  gh auth setup-git
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  gh auth status
```

Paste the fine-grained token through standard input when `gh auth login`
requests it. Confirm the reported account is the service identity. `gh` must
use the credentials configured in the service account's `$HOME/.config/gh`
with this install, `$HOME` is `/var/lib/linear-omp-agent`.

Verify the active ruleset as the service identity:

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

The command must succeed only when exactly one active ruleset targets
`refs/heads/main`, includes `Restrict updates`, requires a pull request with
at least one approval, rejects force pushes, excludes the service identity from
every bypass or update-allowance actor list, and reports
`current_user_can_bypass == "never"`.

Clone the one target repository as that identity:

```bash
sudo -u linear-omp-agent -H git clone \
  https://github.com/OWNER/REPOSITORY.git \
  /var/lib/linear-omp-agent/repository
```

If the repository directory already contains the intended checkout, do not
clone over it. Confirm its `origin`, ownership, and `main` branch instead. Do
not copy production environment files, deploy keys, database credentials, or
home-directory secrets into this repository.

## 4. Configure Linear manually

Ask a Linear administrator to create the OAuth application:

```text
Linear Settings -> API -> New OAuth app
```

Use:

```text
OAuth callback URL: https://YOUR_DOMAIN/linear/oauth/callback
Webhook URL:        https://YOUR_DOMAIN/linear/webhook
OAuth scopes:       read, write, app:assignable, app:mentionable
Webhook events:     Agent Session, Issue
```

Do not grant `admin`.

Configure Linear's native GitHub integration to keep draft PRs in the
workspace's In Progress workflow, move ready open PRs to its existing review
category, move merged PRs to Done, and leave or return closed-unmerged PRs to
In Progress. The bridge performs only the eligible `Ready` to `In Progress`
transition. It does not duplicate review or completion status mutations.

Linear remains canonical for implementation issues. Specifications remain
under `docs/specs`. GitHub Issues and two-way issue synchronization are not
part of this installation.

## 5. Write the protected environment file

Generate an `INSTALL_SECRET` of at least 16 characters if the operator did
not provide one:

```bash
openssl rand -base64 32
```

Write `/etc/linear-omp-agent/linear-omp-agent.env` with the real values:

```dotenv
LINEAR_CLIENT_ID=...
LINEAR_CLIENT_SECRET=...
LINEAR_WEBHOOK_SECRET=...
INSTALL_SECRET=...
LINEAR_REDIRECT_URI=https://YOUR_DOMAIN/linear/oauth/callback
BASE_URL=https://YOUR_DOMAIN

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

Keep every credential outside `REPO_ROOT` and `WORKTREE_ROOT`. The database
path and the two OAuth JSON paths must be distinct.

Set final ownership and mode:

```bash
set -e
sudo chown root:linear-omp-agent \
  /etc/linear-omp-agent/linear-omp-agent.env
sudo chmod 0640 /etc/linear-omp-agent/linear-omp-agent.env
```

Never commit or print the environment, OAuth files, OMP session files,
GitHub credential, or provider secrets.

## 6. Build the release

Build and check the root-owned release:

```bash
set -e
/opt/bun/bin/bun --version
cd /opt/linear-omp-agent
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm install
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm run typecheck
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm test
sudo env PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin npm run build
```

The Bun version must be at least `1.3.14`, and every command must exit with
status zero.

## 7. Install the system service

Install the supplied unit as a system unit:

```bash
set -e
cd /opt/linear-omp-agent
sudo install -Dm644 systemd/linear-omp-agent.service.template \
  /etc/systemd/system/linear-omp-agent.service
sudo systemctl daemon-reload
sudo systemctl enable --now linear-omp-agent
sudo systemctl status linear-omp-agent --no-pager
```

The final unit must include:

```text
User=linear-omp-agent
Group=linear-omp-agent
WorkingDirectory=/opt/linear-omp-agent
EnvironmentFile=/etc/linear-omp-agent/linear-omp-agent.env
StateDirectory=linear-omp-agent
StateDirectoryMode=0700
HOME=/var/lib/linear-omp-agent
PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/bin/env bun dist/server.js
```

It must use `ProtectSystem=strict`, protect home directories, and allow writes
only under `/var/lib/linear-omp-agent`.

Check the service:

```bash
set -e
sudo journalctl -u linear-omp-agent -n 100 --no-pager
curl -fsS http://127.0.0.1:8787/healthz
```

## 8. Configure public HTTPS and install the app

Forward only the required service routes to `127.0.0.1:8787`:

```text
https://YOUR_DOMAIN/linear/install
https://YOUR_DOMAIN/linear/oauth/callback
https://YOUR_DOMAIN/linear/webhook
https://YOUR_DOMAIN/healthz
```

Keep `/linear/install` protected by `INSTALL_SECRET`. Keep Linear signature
and timestamp verification enabled for `/linear/webhook`. Rate-limit install
attempts and invalid or noisy webhook traffic at the proxy.

Verify the public endpoint:

```bash
curl -fsS https://YOUR_DOMAIN/healthz
```

Install the Linear app by visiting:

```text
https://YOUR_DOMAIN/linear/install?install_secret=INSTALL_SECRET
```

Confirm that the service created distinct token and OAuth-state files under
`/var/lib/linear-omp-agent/oauth`. Run both smoke checks as the service
identity with the protected environment:

```bash
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  sh -c 'set -e; set -a; . /etc/linear-omp-agent/linear-omp-agent.env; set +a; cd /opt/linear-omp-agent && npm run smoke:webhook && npm run smoke:linear'
```

## 9. Use the bridge

Start only a leaf Linear issue in exact state `Ready`. Its `Agent Task` body
must have nonempty sections named `Outcome`, `Context`, `Specification`,
`Scope`, `Out of scope`, `Acceptance criteria`, `Verification`, and
`Deliverable`. Specification paths must be repository-relative files already
present on `origin/main`.

The normal path is:

1. assign and start the Linear Agent Session;
2. receive an immediate signed-webhook acknowledgement;
3. let the bridge claim the issue, preflight current `origin/main`, create one
   locked worktree, and move `Ready` to `In Progress`;
4. let OMP implement in that worktree, run the exact Verification commands,
   and return strict `IMPLEMENTED`, `WAITING_FOR_AGENT`, or `FAILED` output;
5. let the bridge validate the exact commit, push only the stored branch, and
   open one draft PR;
6. have a human review and merge the PR.

The bridge posts the terminal implementation response after the draft PR is
open and stops. It does not start a second verification session or mark the
PR ready.

## 10. Failure continuation and cleanup

The durable record has exactly these states:

```text
queued | preflight | running | waiting_for_agent | pr_open | completed | cancelled
```

`resumePhase` is nullable and, when present, is exactly
`preflight`, `implementation`, or `pr`.

Any non-happy preflight, implementation, push, or PR result becomes
`waiting_for_agent`, stores evidence and its `resumePhase`, and retains the
worktree. Send an explicit prompted Agent Session for the same issue to resume
that phase. A prompt received while an operation is active is acknowledged but
not queued. Stop or cancellation aborts active OMP when possible, marks the
run `cancelled`, and retains the worktree.

Startup never resumes work. It changes `queued`, `preflight`, and `running`
records to `waiting_for_agent` with their phase. It leaves
`waiting_for_agent` and `pr_open` records in place. It does not replay a
prompt, rerun verification, mark a PR ready, or retry a failure.

Worktrees are retained for waiting, PR, cancelled, dirty, and mismatched
runs. The bridge removes a worktree automatically only after independently
confirming both a GitHub merge and Linear completion, and only when the
worktree is clean. Every other outcome remains for operator cleanup. Inspect:

```bash
git -C "$REPO_ROOT" worktree list
git -C "$WORKTREE_PATH" status --short
git -C "$WORKTREE_PATH" log -1 --oneline
```

After confirming that no run is active and the worktree is clean:

```bash
git -C "$REPO_ROOT" worktree unlock "$WORKTREE_PATH"
git -C "$REPO_ROOT" worktree remove "$WORKTREE_PATH"
```

The bridge performs no automatic cleanup for waiting, cancelled, dirty,
mismatched, or failed runs. Never force-remove a worktree, hard-reset it,
overwrite a branch, force-push, merge a PR, or delete dirty recovery evidence.
Resolve dirty or mismatched worktrees manually.

## Deliberate limits

- one configured repository, `origin`, and `main` branch
- one issue-keyed execution and one draft PR
- no scheduler, polling, replay, or automatic startup continuation
- no bridge-owned verification, review, readiness transition, merge, or deploy
- no automatic cleanup of failure, cancellation, dirty, or retained worktrees
- no GitHub Issues or issue synchronization

Ask only for credentials, browser actions, administrator access, public
routing, or repository details that cannot be discovered safely. Do not weaken
service isolation, credential scope, or branch protection to finish setup.
