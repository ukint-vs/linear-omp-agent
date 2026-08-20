import assert from "node:assert/strict";
import { test } from "node:test";
import type { Lifecycle, LifecycleDependencies } from "../src/linear/lifecycle.js";
import type { IssueExecutionContext } from "../src/linear/api.js";
import type { CleanupResult, PullRequest, WorktreeInspection } from "../src/git/repository.js";
import type { BridgeStore, RunPatch, RunRecord, RunState } from "../src/state/store.js";
Object.assign(process.env, {
  LINEAR_CLIENT_ID: "client",
  LINEAR_CLIENT_SECRET: "secret",
  LINEAR_WEBHOOK_SECRET: "webhook",
  LINEAR_REDIRECT_URI: "https://example.com/linear/oauth/callback",
  BASE_URL: "https://example.com",
  REPO_ROOT: "/repo",
});

// Lifecycle imports validated production config, so this test loads it after installing an isolated environment.
const { createLifecycle } = await import("../src/linear/lifecycle.js");


const now = "2026-08-20T00:00:00.000Z";

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    linearIssueId: "issue-8",
    linearSessionId: "linear-session-8",
    issueIdentifier: "REM-8",
    repo: "https://github.com/example/repo",
    baseBranch: "main",
    baseSha: "a".repeat(40),
    worktree: "/worktrees/REM-8",
    branch: "rem-8-lifecycle",
    ompSessionId: "omp-session-8",
    state: "pr_open",
    prNumber: 8,
    startedAt: now,
    updatedAt: now,
    lastError: null,
    ...overrides,
  };
}

function issue(state: { id: string; name: string; type: string }): IssueExecutionContext {
  return {
    id: "issue-8",
    identifier: "REM-8",
    title: "Lifecycle",
    description: null,
    url: "https://linear.app/example/issue/REM-8/lifecycle",
    branchName: "rem-8-lifecycle",
    state,
    teamStates: [],
    parent: null,
    children: [],
    project: null,
    milestone: null,
    labels: [],
    blockers: [],
  };
}

const inProgress = { id: "started", name: "In Progress", type: "started" };
const reviewState = { id: "review", name: "Review", type: "started" };
const done = { id: "done", name: "Done", type: "completed" };
const canceled = { id: "canceled", name: "Canceled", type: "canceled" };

function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 8,
    state: "OPEN",
    isDraft: true,
    headRefName: "rem-8-lifecycle",
    baseRefName: "main",
    url: "https://github.com/example/repo/pull/8",
    mergedAt: null,
    ...overrides,
  };
}

function inspection(overrides: Partial<WorktreeInspection> = {}): WorktreeInspection {
  return {
    path: "/worktrees/REM-8",
    branch: "rem-8-lifecycle",
    head: "b".repeat(40),
    clean: true,
    locked: true,
    lockReason: "Linear REM-8",
    ...overrides,
  };
}

function createStore(initial: RunRecord[]) {
  const records = new Map(initial.map((record) => [record.linearIssueId, record]));
  const transitions: Array<{ issueId: string; expected: RunState[]; next: RunState; patch?: RunPatch }> = [];
  const store: BridgeStore = {
    claimRun: () => { throw new Error("claimRun is not used by lifecycle"); },
    transition(issueId, expected, next, patch) {
      const current = records.get(issueId);
      assert(current, `missing fake run ${issueId}`);
      assert(expected.includes(current.state), `expected ${expected.join("|")}, got ${current.state}`);
      const updated = { ...current, ...patch, state: next, updatedAt: now };
      records.set(issueId, updated);
      transitions.push({ issueId, expected, next, patch });
      return updated;
    },
    getByIssueId: (issueId) => records.get(issueId),
    getBySessionId: (sessionId) => [...records.values()].find((record) => record.linearSessionId === sessionId),
    listNonTerminal: () => [...records.values()].filter((record) =>
      ["queued", "preflight", "running", "waiting_for_agent", "pr_open", "review"].includes(record.state)),
    close: () => undefined,
  };
  return { store, records, transitions };
}

type LifecycleHarness = {
  lifecycle: Lifecycle;
  records: Map<string, RunRecord>;
  transitions: Array<{ issueId: string; expected: RunState[]; next: RunState; patch?: RunPatch }>;
  activities: Array<{ sessionId: string; content: unknown }>;
  cleanupCalls: string[];
  resumed: RunRecord[];
  setIssue(value: IssueExecutionContext): void;
  setPullRequest(value: PullRequest): void;
  setInspection(value: WorktreeInspection): void;
  setCleanupResult(value: CleanupResult): void;
};

function harness(initial: RunRecord[], overrides: Partial<LifecycleDependencies> = {}): LifecycleHarness {
  const fake = createStore(initial);
  const activities: Array<{ sessionId: string; content: unknown }> = [];
  const cleanupCalls: string[] = [];
  const resumed: RunRecord[] = [];
  let currentIssue = issue(inProgress);
  let currentPullRequest = pullRequest();
  let currentInspection = inspection();
  let cleanupResult: CleanupResult = { removed: true, dirty: false };

  const dependencies: LifecycleDependencies = {
    store: fake.store,
    repoRoot: "/repo",
    ompSessionDir: "/sessions",
    getIssueExecutionContext: async () => currentIssue,
    getPullRequest: async () => currentPullRequest,
    inspectWorktree: async () => currentInspection,
    removeCleanWorktree: async (_repoRoot, worktree) => {
      cleanupCalls.push(worktree);
      return cleanupResult;
    },
    resolveOmpSession: async (sessionId, worktree, sessionDir) =>
      `${sessionDir}/${worktree.split("/").at(-1)}-${sessionId}.jsonl`,
    createAgentActivity: async (sessionId, content) => {
      activities.push({ sessionId, content });
      return { id: `activity-${activities.length}` };
    },
    resumePreflightRun: async (record) => {
      resumed.push(record);
    },
    ...overrides,
  };

  return {
    lifecycle: createLifecycle(dependencies),
    records: fake.records,
    transitions: fake.transitions,
    activities,
    cleanupCalls,
    resumed,
    setIssue: (value: IssueExecutionContext) => { currentIssue = value; },
    setPullRequest: (value: PullRequest) => { currentPullRequest = value; },
    setInspection: (value: WorktreeInspection) => { currentInspection = value; },
    setCleanupResult: (value: CleanupResult) => { cleanupResult = value; },
  };
}

function webhook(state: { id: string; name: string; type: string }) {
  return { action: "update", data: { id: "issue-8", identifier: "REM-8", state } };
}

function assertFailure(record: RunRecord | undefined, detail: RegExp): void {
  assert(record);
  assert.equal(record.state, "failed");
  assert(record.lastError);
  const evidence = JSON.parse(record.lastError) as { classification?: string; summary?: string; evidence?: Array<{ detail?: string }> };
  assert.equal(evidence.classification, "RECONCILIATION_FAILED");
  assert(Array.isArray(evidence.evidence) && evidence.evidence.length > 0);
  assert.match(evidence.evidence.map((entry) => entry.detail ?? "").join("\n"), detail);
}

test("open ready PR plus review-named Linear state enters review without a Linear mutation", async () => {
  const context = harness([run()]);
  context.setPullRequest(pullRequest({ isDraft: false }));
  context.setIssue(issue(reviewState));

  await context.lifecycle.handleIssueWebhook(webhook(reviewState));

  assert.equal(context.records.get("issue-8")?.state, "review");
  assert.equal(context.activities.length, 0);
  assert.equal(context.cleanupCalls.length, 0);
});

test("closed unmerged PR plus In Progress returns to waiting and retains the worktree", async () => {
  const context = harness([run({ state: "review" })]);
  context.setPullRequest(pullRequest({ state: "CLOSED", isDraft: false }));

  await context.lifecycle.handleIssueWebhook(webhook(inProgress));

  assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");
  assert.equal(context.cleanupCalls.length, 0);
  assert.equal(context.activities.length, 1);
});

test("Done without a GitHub merge never completes", async () => {
  const context = harness([run({ state: "review" })]);
  context.setIssue(issue(done));
  context.setPullRequest(pullRequest({ state: "CLOSED", isDraft: false }));

  await context.lifecycle.handleIssueWebhook(webhook(done));

  assert.equal(context.records.get("issue-8")?.state, "review");
  assert.equal(context.cleanupCalls.length, 0);
});

test("GitHub merged plus Done completes and removes a clean worktree", async () => {
  const context = harness([run({ state: "review" })]);
  context.setPullRequest(pullRequest({ state: "MERGED", isDraft: false, mergedAt: now }));
  context.setIssue(issue(done));

  await context.lifecycle.handleIssueWebhook(webhook(done));

  assert.equal(context.records.get("issue-8")?.state, "completed");
  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
});

test("completion cleanup survives a failure and finishes after startup retry", async () => {
  let cleanupAttempts = 0;
  const context = harness([run({ state: "review" })], {
    removeCleanWorktree: async () => {
      cleanupAttempts += 1;
      if (cleanupAttempts === 1) throw new Error("simulated process interruption");
      return { removed: true, dirty: false };
    },
  });
  context.setPullRequest(pullRequest({ state: "MERGED", isDraft: false, mergedAt: now }));
  context.setIssue(issue(done));

  await context.lifecycle.handleIssueWebhook(webhook(done));

  assert.equal(context.records.get("issue-8")?.state, "review");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"CLEANUP_PENDING"/);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"targetState":"completed"/);

  await context.lifecycle.reconcileStartup();

  assert.equal(cleanupAttempts, 2);
  assert.equal(context.records.get("issue-8")?.state, "completed");
  assert.equal(context.records.get("issue-8")?.lastError, null);
});

test("cancellation records cancelled after clean cleanup", async () => {
  const context = harness([run({ state: "running", prNumber: null })]);
  context.setIssue(issue(canceled));

  await context.lifecycle.handleIssueWebhook(webhook(canceled));

  assert.equal(context.records.get("issue-8")?.state, "cancelled");
  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"CANCELLED"/);
});

test("cancellation cleanup survives a failure and finishes after startup retry", async () => {
  let cleanupAttempts = 0;
  const context = harness([run({ state: "running", prNumber: null })], {
    removeCleanWorktree: async () => {
      cleanupAttempts += 1;
      if (cleanupAttempts === 1) throw new Error("simulated process interruption");
      return { removed: true, dirty: false };
    },
  });
  context.setIssue(issue(canceled));

  await context.lifecycle.handleIssueWebhook(webhook(canceled));

  assert.equal(context.records.get("issue-8")?.state, "running");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"CLEANUP_PENDING"/);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"targetState":"cancelled"/);

  await context.lifecycle.reconcileStartup();

  assert.equal(cleanupAttempts, 2);
  assert.equal(context.records.get("issue-8")?.state, "cancelled");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"CANCELLED"/);
});

test("dirty cancellation retains the worktree and records cleanup evidence", async () => {
  const context = harness([run({ state: "running", prNumber: null })]);
  context.setIssue(issue(canceled));
  context.setCleanupResult({ removed: false, dirty: true });

  await context.lifecycle.handleIssueWebhook(webhook(canceled));

  const record = context.records.get("issue-8");
  assert.equal(record?.state, "cancelled");
  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
  assert.match(record?.lastError ?? "", /dirty/i);
});

test("startup converts interrupted running work to waiting without resuming execution", async () => {
  const context = harness([run({ state: "running", prNumber: null })]);

  await context.lifecycle.reconcileStartup();

  assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");
  assert.deepEqual(context.resumed, []);
  assert.equal(context.activities.length, 1);
});

test("startup hands queued and preflight runs to the safe preflight callback", async () => {
  const context = harness([
    run({ linearIssueId: "queued", linearSessionId: "session-queued", state: "queued", prNumber: null, ompSessionId: null }),
    run({ linearIssueId: "preflight", linearSessionId: "session-preflight", state: "preflight", prNumber: null, ompSessionId: null }),
  ]);

  await context.lifecycle.reconcileStartup();

  assert.deepEqual(context.resumed.map((record) => record.linearIssueId), ["queued", "preflight"]);
  assert.equal(context.transitions.length, 0);
});

test("startup retries waiting elicitation after the prior delivery failed", async () => {
  const deliveries: unknown[] = [];
  const context = harness([run({ state: "running", prNumber: null })], {
    createAgentActivity: async (_sessionId, content) => {
      deliveries.push(content);
      if (deliveries.length === 1) throw new Error("simulated activity delivery failure");
      return { id: "activity-retried" };
    },
  });

  await assert.rejects(context.lifecycle.reconcileStartup(), /simulated activity delivery failure/);
  assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");

  await context.lifecycle.reconcileStartup();

  assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");
  assert.equal(deliveries.length, 2);
  assert.deepEqual(context.resumed, []);
});

const artifactCases: Array<{
  name: string;
  record?: Partial<RunRecord>;
  configure?: (context: LifecycleHarness) => void;
  dependencies?: Partial<LifecycleDependencies>;
  detail: RegExp;
}> = [
    { name: "missing worktree", detail: /worktree/i },
    {
      name: "mismatched worktree path",
      configure: (context) => context.setInspection(inspection({ path: "/worktrees/OTHER" })),
      detail: /worktree|path/i,
    },
    {
      name: "mismatched branch",
      configure: (context) => context.setInspection(inspection({ branch: "other-branch" })),
      detail: /branch/i,
    },
    {
      name: "missing lock",
      configure: (context) => context.setInspection(inspection({ locked: false, lockReason: null })),
      detail: /lock/i,
    },
    {
      name: "mismatched lock reason",
      configure: (context) => context.setInspection(inspection({ lockReason: "Linear OTHER-1" })),
      detail: /lock/i,
    },
    { name: "missing logical OMP session identifier", record: { ompSessionId: null }, detail: /session/i },
    {
      name: "deleted OMP session file",
      dependencies: {
        resolveOmpSession: async () => { throw new Error("persisted OMP session file does not exist"); },
      },
      detail: /session|exist/i,
    },
    {
      name: "corrupt OMP session file",
      dependencies: {
        resolveOmpSession: async () => { throw new Error("persisted OMP session file is corrupt"); },
      },
      detail: /session|corrupt/i,
    },
    { name: "missing PR number", record: { prNumber: null }, detail: /pull request/i },
    {
      name: "mismatched PR number",
      configure: (context) => context.setPullRequest(pullRequest({ number: 99 })),
      detail: /PR|number/i,
    },
    {
      name: "mismatched PR branch",
      configure: (context) => context.setPullRequest(pullRequest({ headRefName: "other-branch" })),
      detail: /PR|branch|head/i,
    },
    {
      name: "mismatched PR base",
      configure: (context) => context.setPullRequest(pullRequest({ baseRefName: "develop" })),
      detail: /PR|base/i,
    },
  ];

for (const entry of artifactCases) {
  test(`startup fails a PR run with ${entry.name}`, async () => {
    const dependencies: Partial<LifecycleDependencies> = {
      ...(entry.name === "missing worktree"
        ? { inspectWorktree: async () => { throw new Error("worktree does not exist"); } }
        : {}),
      ...entry.dependencies,
    };
    const context = harness([run(entry.record)], dependencies);
    entry.configure?.(context);

    await context.lifecycle.reconcileStartup();

    assertFailure(context.records.get("issue-8"), entry.detail);
    assert.equal(context.cleanupCalls.length, 0);
  });
}
