# Agent install instructions

Use this file to install `linear-omp-agent` for a user. Complete every local step you can. Ask only for credentials, administrator actions, public routing, or repository details that cannot be discovered safely.

## Required result

Install one system service that:

- runs as `linear-omp-agent:linear-omp-agent`
- reads root-owned code from `/opt/linear-omp-agent`
- reads configuration from `/etc/linear-omp-agent/linear-omp-agent.env`
- writes only under `/var/lib/linear-omp-agent`
- operates on one repository with `origin` and `BASE_BRANCH=main`
- uses Linear as the canonical implementation issue tracker
- creates and verifies pull requests but cannot merge, bypass branch protection, push `main`, or deploy

Do not enable autonomous execution until the filesystem, GitHub, Linear, and branch-protection checks below are complete.

## 1. Check prerequisites

Require Bun `>=1.3.14` at `/opt/bun/bin/bun`, npm, Git, GitHub CLI, `jq` for branch-protection verification, systemd, sudo access, and a public HTTPS route to `127.0.0.1:8787`.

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

If `/opt/linear-omp-agent` already contains the checkout, update that checkout without overwriting local operator changes. The final code tree must be owned by `root:root` and must not be writable by the service identity.

## 2. Create the service identity and directories

Create a system user with its own group, no login shell, no privileged supplementary groups, and `/var/lib/linear-omp-agent` as its home:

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

The service identity's accessible working data must be limited to the bridge code, the one repository and its worktrees, OMP sessions, bridge SQLite state, OAuth state, and approved non-production credentials. Do not add it to Docker, production, database, deployment, or administrator groups.

## 3. Configure the GitHub boundary

Ask a GitHub administrator to create a fine-grained credential for the service identity. Limit it to the configured repository and grant exactly:

```text
Metadata:      Read
Contents:      Read and write
Pull requests: Read and write
```

Do not grant Issues, Actions, Deployments, Administration, organization, or account permissions.

Create an active repository ruleset named `linear-omp-main-protection` targeting `refs/heads/main`. Configure:

- `Restrict updates` enabled; only an explicitly named human release/admin team may update or bypass the rule
- `linear-omp-agent` absent from the allowed update actors and bypass actors
- pull requests required, with at least one human approval
- force pushes rejected

This restriction blocks direct updates to `main` from the service identity even though its token has `Contents: Read and write` for feature branches. The service identity may create and mark a pull request ready; a human performs the merge.

Authenticate GitHub CLI as the service identity without putting the token on the command line:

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

Paste the fine-grained token through standard input when `gh auth login` requests it. Confirm the reported account is the service identity. `gh` must use the credentials configured in the service account's `$HOME/.config/gh` (with this install, `$HOME` is `/var/lib/linear-omp-agent`) for the verification below.

With that authentication configured, verify the active ruleset as the service identity:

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
        or ($r.current_user_can_bypass != "never")
        or (($r | configured_actor_ids | index($service_id)) != null))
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

The command must succeed only when exactly one active `linear-omp-main-protection` ruleset targets `refs/heads/main`, includes `Restrict updates`, requires a pull request with at least one approval, and blocks force pushes through `non_fast_forward`. It must also show that the authenticated service identity is absent from every bypass or update-allowance actor list and that the response reports `current_user_can_bypass == "never"`. Requiring `never` prevents team, role, or administrator authority from granting an indirect service bypass. Treat a missing, inactive, non-main-targeting, service-bypass, service-update, approval-free, or force-push-permitting ruleset as a failed installation.

Clone the one target repository as that identity:

```bash
sudo -u linear-omp-agent -H git clone \
  https://github.com/OWNER/REPOSITORY.git \
  /var/lib/linear-omp-agent/repository
```

If the repository directory already contains the intended checkout, do not clone over it. Confirm its `origin`, ownership, and `main` branch instead. Do not copy any production environment file, deploy key, database credential, or home-directory secret into this repository.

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

The administrator must also configure Linear's native GitHub integration:

- draft pull request keeps the issue In Progress
- ready, open pull request moves the issue to the existing review-category status
- merged pull request moves the issue to Done
- closed, unmerged pull request leaves or returns the issue to In Progress

Linear remains canonical for implementation issues. Specifications remain under `docs/specs`. GitHub is only the feature-branch, pull-request, and human-review surface. Do not enable GitHub Issues or two-way issue synchronization.

References:

- https://linear.app/developers/oauth-2-0-authentication
- https://linear.app/developers/webhooks
- https://linear.app/developers/agent-best-practices

## 5. Write the protected environment file

Generate a random `INSTALL_SECRET` of at least 16 characters if the user did not provide one:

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

Add only the non-production provider credentials OMP requires. Keep every credential outside `REPO_ROOT` and `WORKTREE_ROOT`. OMP's provider-visible secret obfuscation is enabled by the bridge, but filesystem permissions remain the boundary.

Set the final ownership and mode:

```bash
set -e
sudo chown root:linear-omp-agent \
  /etc/linear-omp-agent/linear-omp-agent.env
sudo chmod 0640 /etc/linear-omp-agent/linear-omp-agent.env
```

Never commit or print the environment, OAuth files, session files, GitHub credential, or provider secrets.

## 6. Build and run the exact local checks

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

The Bun version must be at least `1.3.14`, and every command must exit with status zero. Do not replace these checks with narrower commands.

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

The final unit must have:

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

It must use `ProtectSystem=strict`, protect home directories, and allow writes only under `/var/lib/linear-omp-agent`.

Check the service:

```bash
set -e
sudo journalctl -u linear-omp-agent -n 100 --no-pager
curl -fsS http://127.0.0.1:8787/healthz
```

## 8. Configure and verify public HTTPS

Forward only the required service routes to `127.0.0.1:8787`:

```text
https://YOUR_DOMAIN/linear/install
https://YOUR_DOMAIN/linear/oauth/callback
https://YOUR_DOMAIN/linear/webhook
https://YOUR_DOMAIN/healthz
```

Keep `/linear/install` protected by `INSTALL_SECRET`. Keep Linear signature verification enabled for `/linear/webhook`. Rate-limit install attempts and invalid or noisy webhook traffic at the proxy.

Verify:

```bash
curl -fsS https://YOUR_DOMAIN/healthz
```

Do not continue until the public health check succeeds.

## 9. Install the app and run both smoke checks

Give the user this URL and have them complete the browser OAuth flow:

```text
https://YOUR_DOMAIN/linear/install?install_secret=INSTALL_SECRET
```

Confirm that the service created two distinct files under `/var/lib/linear-omp-agent/oauth`: the token store and OAuth state store. Run both smoke checks as the service identity with the protected environment:

```bash
sudo -u linear-omp-agent -H env \
  PATH=/opt/bun/bin:/usr/local/bin:/usr/bin:/bin \
  sh -c 'set -e; set -a; . /etc/linear-omp-agent/linear-omp-agent.env; set +a; cd /opt/linear-omp-agent && npm run smoke:webhook && npm run smoke:linear'
```

Both smoke commands must exit with status zero.

## 10. Verify the durable V1 path

Use a leaf Linear issue in exact state `Ready` with no unresolved blockers. It must contain nonempty Agent Task sections for Outcome, Context, Specification, Scope, Out of scope, Acceptance criteria, Verification, and Deliverable. Specification paths must be repository-relative files already present on `origin/main`.

Start its Linear Agent Session and watch:

```bash
sudo journalctl -u linear-omp-agent -f
```

Confirm:

- the signed webhook returns immediately and one durable SQLite run is claimed
- preflight records current `origin/main` and creates one locked issue worktree
- the bridge re-fetches the issue in exact `Ready`, moves it to the existing `In Progress` state, and only after Linear confirms that mutation does SQLite transition `preflight → running`; no internal `running` state is allowed while Linear remains `Ready`
- OMP starts only in that worktree and runs the issue's exact Verification commands
- the service pushes only the stored feature branch and creates one draft pull request
- fresh verification passes before the pull request is marked ready
- Linear's native GitHub integration moves the issue to the existing review status
- a human performs the merge
- startup or webhook reconciliation confirms both GitHub merge and Linear Done before completion
- the bridge removes the worktree only when it is clean

### Required negative-path acceptance

Before enabling autonomous execution, repeat the path with these controlled cases:

- Deliver the same Agent Session webhook twice. Confirm one issue-keyed SQLite row, one worktree, and one OMP turn.
- Force each non-`READY` preflight classification: `BLOCKED` for an unresolved blocker or environment prerequisite, `STALE` for work already on current `main`, `UNDERSPECIFIED` for a missing implementation/acceptance/verification decision, and `SPEC_CONFLICT` for contradictory issue/spec/ADR sources. Each result must store compact JSON evidence, leave Linear workflow status unchanged, avoid implementation, and remove only a still-clean preflight worktree.
- Restart the service during `running`. Confirm reconciliation changes the run to `waiting_for_agent`, retains the worktree and OMP session, and requests explicit continuation without a duplicate turn.
- Make fresh PR verification fail. Confirm the PR stays draft, the run becomes `waiting_for_agent`, evidence is stored and posted, and the PR is never marked ready.
- Make an implementation `Verification` command exit nonzero (for example, exit `23`). Confirm the failure and exit code are recorded; the run stops before pushing the stored branch or creating a pull request, `gh pr ready` is never called, and neither Linear Done nor completion is claimed.
- Close a PR without merging. Confirm the issue remains or returns to In Progress, the run becomes `waiting_for_agent`, and the worktree is retained.
- Cancel with an uncommitted file in the worktree. Confirm cleanup records dirty manual-recovery evidence and retains the worktree; it must not force-remove, hard-reset, overwrite the branch, or force-push.

## Recovery and cleanup contract

On startup:

- safe `queued` and `preflight` work resumes
- an interrupted `running` run becomes `waiting_for_agent` and requests explicit continuation without duplicating an OMP turn
- retained runs are validated against their worktree, branch, OMP session, and pull request
- pull-request runs are reconciled against Linear and GitHub
- missing or mismatched artifacts fail with durable evidence

Worktrees are removed only after a non-`READY` preflight while still clean, a clean cancellation, or Linear Done plus a GitHub-confirmed merge. Retain worktrees for `waiting_for_agent`, `failed`, draft/open/review pull requests, dirty cancellation, and closed-unmerged pull requests. Never force-remove a worktree, hard-reset it, overwrite its branch, or force-push.

## Rules

- Do automatable local steps instead of offering them.
- Ask only for credentials, browser actions, administrator access, public routing, or details that cannot be discovered safely.
- Keep prompts short and specific.
- If blocked, state exactly what access or value is missing and why.
- Do not weaken service isolation, credential scope, or branch protection to finish installation.
