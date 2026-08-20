import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";

const originalFetch = globalThis.fetch;

const repositoryRoot = mkdtempSync(path.join(os.tmpdir(), "linear-api-repository-"));
const worktreeRoot = mkdtempSync(path.join(os.tmpdir(), "linear-api-worktrees-"));
const ompSessionDirectory = mkdtempSync(path.join(os.tmpdir(), "linear-api-sessions-"));
const bridgeStateDirectory = mkdtempSync(path.join(os.tmpdir(), "linear-api-bridge-state-"));
const tokenDirectory = mkdtempSync(path.join(os.tmpdir(), "linear-api-tokens-"));
const oauthStateDirectory = mkdtempSync(path.join(os.tmpdir(), "linear-api-oauth-state-"));
const temporaryDirectories = [
  repositoryRoot,
  worktreeRoot,
  ompSessionDirectory,
  bridgeStateDirectory,
  tokenDirectory,
  oauthStateDirectory,
];
const tokenStorePath = path.join(tokenDirectory, "tokens.json");
const stateStorePath = path.join(oauthStateDirectory, "states.json");
const bridgeDbPath = path.join(bridgeStateDirectory, "bridge.sqlite");

writeFileSync(tokenStorePath, JSON.stringify({
  default_app_user_id: "app-user",
  installations: {
    "app-user": {
      access_token: "test-token",
      expires_at: Date.now() + 60 * 60 * 1000,
      installed_at: Date.now(),
      updated_at: Date.now(),
    },
  },
}));

Object.assign(process.env, {
  LINEAR_CLIENT_ID: "client",
  LINEAR_CLIENT_SECRET: "secret",
  LINEAR_WEBHOOK_SECRET: "webhook",
  LINEAR_REDIRECT_URI: "https://example.com/linear/oauth/callback",
  BASE_URL: "https://example.com",
  REPO_ROOT: repositoryRoot,
  WORKTREE_ROOT: worktreeRoot,
  OMP_SESSION_DIR: ompSessionDirectory,
  BRIDGE_DB_PATH: bridgeDbPath,
  TOKEN_STORE_PATH: tokenStorePath,
  STATE_STORE_PATH: stateStorePath,
});

const { config } = await import("../src/config.js");
Object.assign(config, {
  REPO_ROOT: repositoryRoot,
  WORKTREE_ROOT: worktreeRoot,
  OMP_SESSION_DIR: ompSessionDirectory,
  BRIDGE_DB_PATH: bridgeDbPath,
  TOKEN_STORE_PATH: tokenStorePath,
  STATE_STORE_PATH: stateStorePath,
});
const { getIssueExecutionContext, setIssueState } = await import("../src/linear/api.js");

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// Bun can finish this file while another test file still uses the shared API module.
process.once("exit", () => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
});
const state = (type: string, name = type) => ({ id: `state-${type}`, name, type });
const pageInfo = (hasNextPage = false, endCursor: string | null = null) => ({ hasNextPage, endCursor });

function issuePage(overrides: Record<string, unknown> = {}) {
  return {
    id: "target-id",
    identifier: "REM-8",
    title: "Target issue",
    description: "Do the work",
    url: "https://linear.app/example/issue/REM-8",
    branchName: "ukint-vs/rem-8-target-issue",
    state: state("unstarted", "Ready"),
    team: { states: { nodes: [state("unstarted", "Ready")], pageInfo: pageInfo() } },
    parent: null,
    children: { nodes: [], pageInfo: pageInfo() },
    project: { id: "project-id", name: "Bridge" },
    projectMilestone: { id: "milestone-id", name: "V1" },
    labels: { nodes: [], pageInfo: pageInfo() },
    inverseRelations: { nodes: [], pageInfo: pageInfo() },
    ...overrides,
  };
}

function mockGraphql(...issues: unknown[]) {
  const requests: Array<{ query: string; variables: Record<string, unknown> }> = [];
  let responseIndex = 0;
  globalThis.fetch = (async (_input, init) => {
    const request = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
    requests.push(request);
    const issue = issues[responseIndex++];
    assert.notEqual(issue, undefined, "unexpected GraphQL request");
    return new Response(JSON.stringify({ data: { issue } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return requests;
}
function mockIssueUpdate(success: boolean) {
  const requests: string[] = [];
  globalThis.fetch = (async (_input, init) => {
    requests.push(String(init?.body));
    return new Response(JSON.stringify({ data: { issueUpdate: { success } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return requests;
}

test("updates an issue state with the exact issue and state IDs", async () => {
  const requests = mockIssueUpdate(true);

  await setIssueState("issue-id", "state-id");

  assert.equal(requests.length, 1);
  const request = JSON.parse(requests[0] ?? "");
  assert.match(request.query, /issueUpdate\(id: \$issueId, input: \{ stateId: \$stateId \}\)/);
  assert.deepEqual(request.variables, { issueId: "issue-id", stateId: "state-id" });
});

test("rejects an unsuccessful issue state update", async () => {
  mockIssueUpdate(false);

  await assert.rejects(setIssueState("issue-id", "state-id"), /Linear issueUpdate returned success=false/);
});

test("inverse block relations preserve source-to-target direction and resolve terminal blockers", async () => {
  mockGraphql(issuePage({
    inverseRelations: {
      nodes: [
        {
          id: "relation-completed",
          type: "blocks",
          issue: { id: "completed-id", identifier: "SRC-1", title: "Completed blocker", state: state("completed") },
        },
        {
          id: "relation-canceled",
          type: "blocks",
          issue: { id: "canceled-id", identifier: "SRC-2", title: "Canceled blocker", state: state("canceled") },
        },
        {
          id: "relation-active",
          type: "blocks",
          issue: { id: "active-id", identifier: "SRC-3", title: "Active blocker", state: state("started") },
        },
        {
          id: "relation-related",
          type: "related",
          issue: { id: "related-id", identifier: "SRC-4", title: "Not a blocker", state: state("started") },
        },
      ],
      pageInfo: pageInfo(),
    },
  }));

  const context = await getIssueExecutionContext("REM-8");

  assert.equal(context.identifier, "REM-8");
  assert.deepEqual(context.blockers.map(({ source, unresolved }) => [source.identifier, unresolved]), [
    ["SRC-1", false],
    ["SRC-2", false],
    ["SRC-3", true],
  ]);
  assert.equal(context.blockers[2]?.source.id, "active-id");
});

test("fetches every children page before returning context", async () => {
  const requests = mockGraphql(
    issuePage({
      children: {
        nodes: [{ id: "child-1", identifier: "REM-9", title: "First child" }],
        pageInfo: pageInfo(true, "children-cursor"),
      },
    }),
    issuePage({
      children: {
        nodes: [{ id: "child-2", identifier: "REM-10", title: "Second child" }],
        pageInfo: pageInfo(),
      },
      labels: undefined,
      inverseRelations: undefined,
    }),
  );

  const context = await getIssueExecutionContext("REM-8");

  assert.deepEqual(context.children.map((child) => child.identifier), ["REM-9", "REM-10"]);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1]?.variables, {
    identifier: "REM-8",
    childrenAfter: "children-cursor",
    labelsAfter: null,
    relationsAfter: null,
    includeChildren: true,
    includeLabels: false,
    includeRelations: false,
  });
});

test("rejects pagination that claims another page without a cursor", async () => {
  mockGraphql(issuePage({
    labels: {
      nodes: [{ id: "label-id", name: "agent" }],
      pageInfo: pageInfo(true),
    },
  }));

  await assert.rejects(
    getIssueExecutionContext("REM-8"),
    /Linear labels pagination is incomplete: hasNextPage=true without endCursor/,
  );
});
