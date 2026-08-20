import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { IssueExecutionContext } from "../src/linear/api.js";
import type { OmpImplementationResult, OmpVerificationResult } from "../src/omp/runner.js";
import type { PullRequest } from "../src/git/repository.js";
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

const issue: IssueExecutionContext = {
  id: "issue-id",
  identifier: "REM-8",
  title: "Open one deterministic pull request",
  description: "# Agent Task",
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
};

const payload = {
  action: "created",
  agentSession: {
    id: "session-id",
    issue: {
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      description: issue.description,
    },
  },
};

const pullRequest: PullRequest = {
  number: 42,
  state: "OPEN",
  isDraft: true,
  headRefName: issue.branchName,
  baseRefName: "main",
  url: "https://github.com/example/repo/pull/42",
  mergedAt: null,
};

const implemented = (exitCode = 0): OmpImplementationResult => ({
  outcome: "IMPLEMENTED",
  summary: "Implemented the issue.",
  verification: [{ command: "bun test", exitCode, summary: exitCode === 0 ? "Passed." : "Failed." }],
  changedFiles: ["src/change.ts"],
  commit: "implementation-sha",
  error: null,
});

const passed: OmpVerificationResult = {
  classification: "PASS",
  summary: "Independent checks passed.",
  evidence: [{ path: "src/change.ts", line: 1, detail: "Acceptance criteria and verification commands passed." }],
};
const failed: OmpVerificationResult = {
  classification: "FAIL",
  summary: "Independent checks failed.",
  evidence: [{ path: "src/change.ts", line: 7, detail: "Acceptance behavior is missing." }],
};

type HarnessOptions = {
  implementation?: OmpImplementationResult;
  pullRequestLists?: PullRequest[][];
  verification?: OmpVerificationResult;
  verificationError?: Error;
  readyError?: Error;
  worktreeInspection?: {
    path: string;
    branch: string;
    head: string;
    clean: boolean;
    locked: boolean;
    lockReason: string | null;
  };
};
async function createHarness(options: HarnessOptions = {}) {
  // Dispatcher eagerly parses environment-backed config, so import it after the test environment is set.
  const { createDispatcher } = await import("../src/execution/dispatcher.js");
  const underlying = openBridgeStore(":memory:");
  stores.push(underlying);
  const calls: string[] = [];
  const createdPullRequests: unknown[] = [];
  const activities: Array<{ type: string; body?: string }> = [];
  const linearStateIds: string[] = [];
  const listedPullRequests: unknown[][] = [];
  const verificationInputs: unknown[] = [];
  const readyPullRequests: number[] = [];
  const inspectedWorktrees: unknown[][] = [];
  const lists = [...(options.pullRequestLists ?? [[], [pullRequest]])];

  const store: BridgeStore = {
    claimRun: underlying.claimRun,
    transition(issueId, expected, next, patch) {
      calls.push(`transition:${expected.join("|")}->${next}`);
      return underlying.transition(issueId, expected, next, patch);
    },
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
      return issue;
    },
    async setIssueState(_issueId, stateId) {
      calls.push(`set-state:${stateId}`);
      linearStateIds.push(stateId);
    },
    async createAgentActivity(_sessionId, content) {
      calls.push(`activity:${content.type}`);
      activities.push(content);
      return { id: `activity-${activities.length}` };
    },
    async validateRepository() {
      calls.push("validate-repository");
      return { root: "/repo", remoteUrl: "https://github.com/example/repo" };
    },
    async validateBranchName() {
      calls.push("validate-branch");
    },
    async fetchBase() {
      calls.push("fetch-base");
      return "base-sha";
    },
    async createIssueWorktree() {
      calls.push("create-worktree");
      return "/worktrees/REM-8";
    },
    async removeCleanWorktree() {
      calls.push("remove-worktree");
      return { removed: true, dirty: false };
    },
    evaluateCheapIssueGates() {
      calls.push("cheap-gates");
      return {
        ok: true as const,
        task: {
          outcome: "Ship it.",
          context: "The bridge needs the change.",
          specification: "`docs/spec.md`",
          scope: "The requested behavior.",
          outOfScope: "Everything else.",
          acceptanceCriteria: "The behavior is observable.",
          verification: "`bun test`",
          deliverable: "A committed change.",
        },
      };
    },
    async validateSpecificationPaths() {
      calls.push("validate-spec-paths");
      return ["docs/spec.md"];
    },
    async runOmpPreflight() {
      calls.push("run-preflight");
      return {
        classification: "READY" as const,
        summary: "Ready.",
        evidence: [],
        specPaths: ["docs/spec.md"],
        assumptions: [],
      };
    },
    async executeReadyIssue(_incoming, _run, executionOptions) {
      calls.push("execute");
      await executionOptions.onSessionCreated?.({
        sessionId: "omp-session-id",
        sessionFile: "/sessions/omp-session-id.json",
      });
      return options.implementation ?? implemented();
    },
    async validateImplementedWorktree() {
      calls.push("validate-implemented");
    },
    async inspectWorktree(...args) {
      calls.push("inspect-worktree");
      inspectedWorktrees.push(args);
      return options.worktreeInspection ?? {
        path: "/worktrees/REM-8",
        branch: issue.branchName,
        head: "implementation-sha",
        clean: true,
        locked: true,
        lockReason: "Linear REM-8",
      };
    },
    async pushStoredBranch(...args) {
      calls.push("push");
      assert.deepEqual(args, ["/repo", "/worktrees/REM-8", issue.branchName]);
    },
    async listPullRequests(...args) {
      calls.push("list");
      listedPullRequests.push(args);
      return lists.shift() ?? [];
    },
    async createDraftPullRequest(input) {
      calls.push("create-draft");
      createdPullRequests.push(input);
    },
    async runOmpVerification(input) {
      calls.push("verify");
      if (options.verificationError) throw options.verificationError;
      verificationInputs.push(input);
      return options.verification ?? passed;
    },
    async markPullRequestReady(_repoRoot, number) {
      calls.push("ready");
      readyPullRequests.push(number);
      if (options.readyError) throw options.readyError;
    },
  });

  return {
    ...dispatcher,
    underlying,
    calls,
    activities,
    linearStateIds,
    createdPullRequests,
    listedPullRequests,
    verificationInputs,
    readyPullRequests,
    inspectedWorktrees,
  };
}

function index(calls: readonly string[], value: string, from = 0): number {
  const found = calls.indexOf(value, from);
  assert.notEqual(found, -1, `missing ${value} in ${calls.join(", ")}`);
  return found;
}

function count(calls: readonly string[], value: string): number {
  return calls.filter((call) => call === value).length;
}

test("pushes the stored branch, creates zero to one draft, persists its number, verifies, and marks it ready in order", async () => {
  const harness = await createHarness();

  await harness.handleAgentSessionWebhook(payload);

  const firstList = index(harness.calls, "list");
  const creation = index(harness.calls, "create-draft");
  const secondList = index(harness.calls, "list", firstList + 1);
  const persisted = index(harness.calls, "transition:running->pr_open");
  assert.ok(index(harness.calls, "push") < firstList);
  assert.ok(firstList < creation && creation < secondList && secondList < persisted);
  assert.ok(persisted < index(harness.calls, "verify"));
  assert.ok(index(harness.calls, "verify") < index(harness.calls, "inspect-worktree"));
  assert.ok(index(harness.calls, "inspect-worktree") < index(harness.calls, "ready"));
  assert.deepEqual(harness.listedPullRequests, [
    ["/repo", issue.branchName, "main"],
    ["/repo", issue.branchName, "main"],
  ]);
  assert.deepEqual(harness.createdPullRequests, [{
    repoRoot: "/repo",
    branch: issue.branchName,
    baseBranch: "main",
    title: `${issue.identifier}: ${issue.title}`,
    body: issue.url,
  }]);
  const record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "pr_open");
  assert.equal(record?.prNumber, pullRequest.number);
  assert.deepEqual(harness.verificationInputs, [{
    issue,
    worktreePath: "/worktrees/REM-8",
    baseBranch: "main",
    sessionDir: "/sessions",
    verificationCommands: ["bun test"],
    timeoutMs: 1_000,
  }]);
  assert.deepEqual(harness.inspectedWorktrees, [["/repo", "/worktrees/REM-8"]]);
  assert.deepEqual(harness.linearStateIds, ["started-id"]);
});

for (const [name, pullRequestLists] of [
  ["multiple", [[pullRequest], [pullRequest, { ...pullRequest, number: 43, url: "https://github.com/example/repo/pull/43" }]]],
  ["mismatched", [[{ ...pullRequest, headRefName: "another-branch" }], [{ ...pullRequest, headRefName: "another-branch" }]]],
  ["closed", [[{ ...pullRequest, state: "CLOSED" }], [{ ...pullRequest, state: "CLOSED" }]]],
  ["merged", [[{ ...pullRequest, state: "MERGED", mergedAt: "2026-08-20T00:00:00Z" }], [{ ...pullRequest, state: "MERGED", mergedAt: "2026-08-20T00:00:00Z" }]]],
  ["non-draft", [[{ ...pullRequest, isDraft: false }], [{ ...pullRequest, isDraft: false }]]],
] as const) {
  test(`rejects ${name} pull request query results without verification or readying`, async () => {
    const harness = await createHarness({ pullRequestLists: pullRequestLists.map((list) => [...list]) });

    await harness.handleAgentSessionWebhook(payload);

    assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
    assert.equal(count(harness.calls, "create-draft"), 0);
    assert.equal(count(harness.calls, "verify"), 0);
    assert.equal(count(harness.calls, "ready"), 0);
  });
}

test("verification failure retains the draft and its number while returning execution to waiting", async () => {
  const harness = await createHarness({ verification: failed });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "waiting_for_agent");
  assert.equal(record?.prNumber, pullRequest.number);
  assert.equal(count(harness.calls, "ready"), 0);
  assert.equal(count(harness.calls, "create-draft"), 1);
  assert.equal(harness.activities.at(-1)?.type, "elicitation");
  assert.match(harness.activities.at(-1)?.body ?? "", /src\/change\.ts:7/);
  assert.match(harness.activities.at(-1)?.body ?? "", /Acceptance behavior is missing/);
});

for (const [name, options, failedCall, message] of [
  ["verification", { verificationError: new Error("verifier unavailable") }, "verify", "verifier unavailable"],
  ["ready", { readyError: new Error("ready mutation unavailable") }, "ready", "ready mutation unavailable"],
] satisfies ReadonlyArray<[string, HarnessOptions, string, string]>) {
  test(`${name} exception after draft persistence returns execution to waiting`, async () => {
    const harness = await createHarness(options);

    await harness.handleAgentSessionWebhook(payload);

    const record = harness.underlying.getByIssueId(issue.id);
    assert.equal(record?.state, "waiting_for_agent");
    assert.equal(record?.prNumber, pullRequest.number);
    assert.equal(count(harness.calls, failedCall), 1);
    assert.match(record?.lastError ?? "", new RegExp(message));
    assert.equal(harness.activities.at(-1)?.type, "elicitation");
  });
}

for (const [name, worktreeInspection] of [
  ["dirty", { path: "/worktrees/REM-8", branch: issue.branchName, head: "implementation-sha", clean: false, locked: true, lockReason: "Linear REM-8" }],
  ["wrong branch", { path: "/worktrees/REM-8", branch: "other-branch", head: "implementation-sha", clean: true, locked: true, lockReason: "Linear REM-8" }],
  ["moved HEAD", { path: "/worktrees/REM-8", branch: issue.branchName, head: "different-sha", clean: true, locked: true, lockReason: "Linear REM-8" }],
] satisfies ReadonlyArray<[string, NonNullable<HarnessOptions["worktreeInspection"]>]>) {
  test(`PASS refuses to ready a ${name} implementation worktree`, async () => {
    const harness = await createHarness({ worktreeInspection });

    await harness.handleAgentSessionWebhook(payload);

    assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "waiting_for_agent");
    assert.equal(count(harness.calls, "verify"), 1);
    assert.equal(count(harness.calls, "inspect-worktree"), 1);
    assert.equal(count(harness.calls, "ready"), 0);
    assert.equal(harness.activities.at(-1)?.type, "elicitation");
  });
}

test("a duplicate delivery after PASS cannot push, create, verify, ready, or mutate state twice", async () => {
  const harness = await createHarness();
  await harness.handleAgentSessionWebhook(payload);
  const before = [...harness.calls];

  await harness.handleAgentSessionWebhook(payload);

  for (const call of ["push", "create-draft", "verify", "inspect-worktree", "ready"] as const) {
    assert.equal(count(harness.calls, call), count(before, call));
  }
  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "pr_open");
  assert.deepEqual(harness.linearStateIds, ["started-id"]);
});

test("failed required implementation verification never enters the pull request or ready path", async () => {
  const harness = await createHarness({ implementation: implemented(1) });

  await harness.handleAgentSessionWebhook(payload);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
  for (const call of ["push", "list", "create-draft", "verify", "ready"] as const) {
    assert.equal(count(harness.calls, call), 0);
  }
});
