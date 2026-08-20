import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import type { CheapIssueGateResult, AgentTaskSections, PreflightResult } from "../src/execution/preflight.js";
import type { OmpImplementationResult } from "../src/omp/runner.js";
import type { IssueExecutionContext } from "../src/linear/api.js";
import { openBridgeStore, type BridgeStore } from "../src/state/store.js";

process.env.LINEAR_CLIENT_ID = "client";
process.env.LINEAR_CLIENT_SECRET = "secret";
process.env.LINEAR_WEBHOOK_SECRET = "webhook";
process.env.LINEAR_REDIRECT_URI = "https://example.com/linear/oauth/callback";
process.env.BASE_URL = "https://example.com";
process.env.REPO_ROOT = "/repo";

const stores: BridgeStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const task: AgentTaskSections = {
  outcome: "Ship it.",
  context: "The bridge needs the change.",
  specification: "`docs/spec.md`",
  scope: "The requested behavior.",
  outOfScope: "Everything else.",
  acceptanceCriteria: "The behavior is observable.",
  verification: "`bun test`",
  deliverable: "A committed change.",
};
const description = "# Agent Task\n\n## Outcome\nShip it.";

function issue(overrides: Partial<IssueExecutionContext> = {}): IssueExecutionContext {
  return {
    id: "issue-id",
    identifier: "REM-8",
    title: "Draft PR flow",
    description,
    url: "https://linear.app/example/REM-8",
    branchName: "rem-8-draft-pr",
    state: { id: "ready-id", name: "Ready", type: "unstarted" },
    teamStates: [
      { id: "ready-id", name: "Ready", type: "unstarted" },
      { id: "started-id", name: "In Progress", type: "started" },
    ],
    parent: null,
    children: [],
    project: null,
    milestone: null,
    labels: [],
    blockers: [],
    ...overrides,
  };
}

function implemented(overrides: Partial<OmpImplementationResult> = {}): OmpImplementationResult {
  return {
    outcome: "IMPLEMENTED",
    summary: "Implemented.",
    verification: [{ command: "bun test", exitCode: 0, summary: "Passed." }],
    changedFiles: ["src/change.ts"],
    commit: "implementation-sha",
    error: null,
    ...overrides,
  };
}

const payload = {
  action: "created",
  agentSession: {
    id: "session-id",
    issue: { identifier: "REM-8", title: "Draft PR flow", url: "https://linear.app/example/REM-8", description },
  },
};

const passedPr = {
  number: 17,
  state: "OPEN",
  isDraft: true,
  headRefName: "rem-8-draft-pr",
  headRefOid: "implementation-sha",
  baseRefName: "main",
  url: "https://github.com/example/repo/pull/17",
  mergedAt: null,
};

type HarnessOptions = {
  existingPr?: boolean;
  result?: OmpImplementationResult;
  gate?: (context: IssueExecutionContext) => CheapIssueGateResult;
};

async function createHarness(options: HarnessOptions = {}) {
  const { createDispatcher } = await import("../src/execution/dispatcher.js");
  const underlying = openBridgeStore(":memory:");
  stores.push(underlying);
  const calls: string[] = [];
  const activities: Array<{ type: string; body?: string }> = [];
  let listed = options.existingPr ?? false;
  let contextIndex = 0;
  const started = issue({ state: { id: "started-id", name: "In Progress", type: "started" } });
  const contexts = [issue(), started];
  const store: BridgeStore = {
    claimRun: underlying.claimRun,
    transition: underlying.transition,
    getByIssueId: underlying.getByIssueId,
    getBySessionId: underlying.getBySessionId,
    listNonTerminal: underlying.listNonTerminal,
    close: underlying.close,
  };
  const dispatcher = createDispatcher({
    store,
    repoRoot: "/repo",
    baseBranch: "main",
    worktreeRoot: "/worktrees",
    ompSessionDir: "/sessions",
    ompTimeoutMs: 1_000,
    async getIssueExecutionContext() {
      calls.push("context");
      return contexts[Math.min(contextIndex++, contexts.length - 1)]!;
    },
    async setIssueState() { calls.push("set-state"); },
    async createAgentActivity(_sessionId, content) {
      activities.push({ type: content.type, body: "body" in content ? content.body : undefined });
      return { id: `activity-${activities.length}` };
    },
    async validateRepository() {
      calls.push("validate-repository");
      return { root: "/repo", remoteUrl: "https://github.com/example/repo" };
    },
    async validateBranchName() { calls.push("validate-branch"); },
    async fetchBase() { calls.push("fetch-base"); return "base-sha"; },
    async createIssueWorktree() { calls.push("create-worktree"); return "/worktrees/REM-8"; },
    evaluateCheapIssueGates() { return { ok: true, task }; },
    async validateSpecificationPaths() { calls.push("validate-spec-paths"); return ["docs/spec.md"]; },
    async runOmpPreflight(): Promise<PreflightResult> {
      calls.push("preflight");
      return { classification: "READY", summary: "Ready", evidence: [], specPaths: [], assumptions: [] };
    },
    async executeReadyIssue(_payload, _run, runOptions) {
      calls.push("execute");
      await runOptions.onSessionCreated!({ sessionId: "omp-session-id", sessionFile: "/sessions/omp.jsonl" });
      return options.result ?? implemented();
    },
    async validateImplementedWorktree() { calls.push("validate-implemented"); },
    async pushStoredBranch() { calls.push("push"); },
    async listPullRequests() {
      calls.push("list");
      return listed ? [passedPr] : [];
    },
    async createDraftPullRequest() {
      calls.push("create-draft");
      listed = true;
    },
  });
  return { ...dispatcher, underlying, calls, activities };
}

function count(calls: readonly string[], name: string): number {
  return calls.filter((call) => call === name).length;
}

test("pushes the stored commit branch and creates exactly one draft PR", async () => {
  const harness = await createHarness();
  await harness.handleAgentSessionWebhook(payload);
  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "pr_open");
  assert.equal(record?.prNumber, 17);
  assert.equal(count(harness.calls, "push"), 1);
  assert.equal(count(harness.calls, "create-draft"), 1);
  assert.equal(count(harness.calls, "list"), 2);
  assert.equal(harness.activities.at(-1)?.type, "response");
  assert.match(harness.activities.at(-1)?.body ?? "", /Draft PR #17/);
});

test("an existing matching draft is observed without creating or readying another PR", async () => {
  const harness = await createHarness({ existingPr: true });
  await harness.handleAgentSessionWebhook(payload);
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "pr_open");
  assert.equal(count(harness.calls, "create-draft"), 0);
  assert.equal(count(harness.calls, "list"), 1);
  assert.equal(harness.calls.includes("ready"), false);
  assert.equal(harness.calls.includes("verify"), false);
});

test("failed implementation verification never enters the PR path", async () => {
  const harness = await createHarness({
    result: implemented({ verification: [{ command: "bun test", exitCode: 1, summary: "Failed." }] }),
  });
  await harness.handleAgentSessionWebhook(payload);
  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "waiting_for_agent");
  assert.equal(record?.resumePhase, "implementation");
  assert.equal(count(harness.calls, "push"), 0);
  assert.equal(count(harness.calls, "create-draft"), 0);
});

test("a duplicate delivery after draft creation does not push or create a second PR", async () => {
  const harness = await createHarness();
  await harness.handleAgentSessionWebhook(payload);
  const before = harness.calls.slice();
  await harness.handleAgentSessionWebhook(payload);
  assert.equal(count(harness.calls, "push"), count(before, "push"));
  assert.equal(count(harness.calls, "create-draft"), count(before, "create-draft"));
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "pr_open");
});
