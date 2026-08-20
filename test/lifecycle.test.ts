import assert from "node:assert/strict";
import { test } from "bun:test";
import type { CleanupResult, PullRequest } from "../src/git/repository.js";
import type { IssueWebhookPayload, Lifecycle, LifecycleDependencies } from "../src/linear/lifecycle.js";
import type { BridgeStore, RunPatch, RunRecord, RunState } from "../src/state/store.js";

Object.assign(process.env, {
  LINEAR_CLIENT_ID: "client",
  LINEAR_CLIENT_SECRET: "secret",
  LINEAR_WEBHOOK_SECRET: "webhook",
  LINEAR_REDIRECT_URI: "https://example.com/linear/oauth/callback",
  BASE_URL: "https://example.com",
  REPO_ROOT: "/repo",
});

const { createLifecycle } = await import("../src/linear/lifecycle.js");
const now = "2026-08-20T00:00:00.000Z";

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    linearIssueId: "issue-8",
    linearSessionId: "session-8",
    issueIdentifier: "REM-8",
    repo: "https://github.com/example/repo",
    baseBranch: "main",
    baseSha: "a".repeat(40),
    worktree: "/worktrees/REM-8",
    branch: "rem-8-lifecycle",
    ompSessionId: "omp-8",
    resumePhase: null,
    state: "pr_open",
    prNumber: 8,
    startedAt: now,
    updatedAt: now,
    lastError: null,
    ...overrides,
  };
}

function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 8,
    state: "OPEN",
    isDraft: true,
    headRefName: "rem-8-lifecycle",
    headRefOid: "b".repeat(40),
    baseRefName: "main",
    url: "https://github.com/example/repo/pull/8",
    mergedAt: null,
    ...overrides,
  };
}

function issuePayload(
  state: { id: string; name: string; type: string },
  action = "update",
  identifier = "REM-8",
): IssueWebhookPayload {
  return { action, data: { id: "issue-8", identifier, state } };
}

function createStore(initial: RunRecord[]) {
  const records = new Map(initial.map((record) => [record.linearIssueId, record]));
  const transitions: Array<{ issueId: string; expected: RunState[]; next: RunState; patch?: RunPatch }> = [];
  const store: BridgeStore = {
    claimRun: () => { throw new Error("claimRun is not used by lifecycle"); },
    transition(issueId, expected, next, patch = {}) {
      const current = records.get(issueId);
      assert(current, `missing run ${issueId}`);
      assert(expected.includes(current.state), `expected ${expected.join("|")}, got ${current.state}`);
      const updated = { ...current, ...patch, state: next, updatedAt: now };
      records.set(issueId, updated);
      transitions.push({ issueId, expected, next, patch });
      return updated;
    },
    getByIssueId: (issueId) => records.get(issueId),
    getBySessionId: (sessionId) => [...records.values()].find((record) => record.linearSessionId === sessionId),
    listNonTerminal: () => [...records.values()].filter((record) =>
      ["queued", "preflight", "running", "waiting_for_agent", "pr_open"].includes(record.state)),
    close: () => undefined,
  };
  return { store, records, transitions };
}

type Harness = {
  lifecycle: Lifecycle;
  records: Map<string, RunRecord>;
  transitions: Array<{ issueId: string; expected: RunState[]; next: RunState; patch?: RunPatch }>;
  cleanupCalls: string[];
  getPullRequestCalls: number;
  setPullRequest(value: PullRequest): void;
};

function harness(initial: RunRecord[], options: {
  getPullRequest?: LifecycleDependencies["getPullRequest"];
  removeCleanWorktree?: LifecycleDependencies["removeCleanWorktree"];
} = {}): Harness {
  const fake = createStore(initial);
  const cleanupCalls: string[] = [];
  let currentPullRequest = pullRequest();
  let getPullRequestCalls = 0;
  const dependencies: LifecycleDependencies = {
    store: fake.store,
    repoRoot: "/repo",
    getPullRequest: async (...args) => {
      getPullRequestCalls += 1;
      return options.getPullRequest ? options.getPullRequest(...args) : currentPullRequest;
    },
    removeCleanWorktree: async (repoRoot, worktree) => {
      cleanupCalls.push(worktree);
      return options.removeCleanWorktree
        ? options.removeCleanWorktree(repoRoot, worktree)
        : { removed: true, dirty: false } satisfies CleanupResult;
    },
  };
  return {
    lifecycle: createLifecycle(dependencies),
    records: fake.records,
    transitions: fake.transitions,
    cleanupCalls,
    get getPullRequestCalls() { return getPullRequestCalls; },
    setPullRequest(value) { currentPullRequest = value; },
  };
}

const started = { id: "started", name: "In Progress", type: "started" };
const done = { id: "done", name: "Done", type: "completed" };
const canceled = { id: "canceled", name: "Canceled", type: "canceled" };

test("startup parks interrupted execution without starting work", async () => {
  const expected: Array<[RunState, RunRecord["resumePhase"]]> = [
    ["queued", "preflight"],
    ["preflight", "preflight"],
    ["running", "implementation"],
  ];
  for (const [state, resumePhase] of expected) {
    const context = harness([run({ state, prNumber: null })]);
    await context.lifecycle.reconcileStartup();
    assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");
    assert.equal(context.records.get("issue-8")?.resumePhase, resumePhase);
    assert.equal(context.getPullRequestCalls, 0);
    assert.deepEqual(context.cleanupCalls, []);
  }
});

test("startup maps an interrupted PR turn and leaves waiting/PR-open runs alone", async () => {
  const context = harness([
    run({ state: "running", prNumber: 8 }),
    run({
      linearIssueId: "issue-10",
      issueIdentifier: "REM-10",
      state: "waiting_for_agent",
      resumePhase: "implementation",
    }),
    run({ linearIssueId: "issue-9", state: "pr_open", issueIdentifier: "REM-9" }),
  ]);
  await context.lifecycle.reconcileStartup();
  assert.equal(context.records.get("issue-8")?.resumePhase, "pr");
  assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");
  assert.equal(context.records.get("issue-9")?.state, "pr_open");
  assert.equal(context.transitions.length, 1);
  assert.equal(context.getPullRequestCalls, 0);
});

test("canceled and removed Issue events cancel runs without cleanup", async () => {
  for (const [state, action] of [[canceled, "update"], [started, "remove"]] as const) {
    const context = harness([run({ state: "running", prNumber: null })]);
    await context.lifecycle.handleIssueWebhook(issuePayload(state, action));
    assert.equal(context.records.get("issue-8")?.state, "cancelled");
    assert.equal(context.records.get("issue-8")?.resumePhase, null);
    assert.deepEqual(context.cleanupCalls, []);
  }
});

test("validated Issue id owns lifecycle handling even when identifier text differs", async () => {
  const context = harness([run()], {
    getPullRequest: async () => pullRequest({ state: "MERGED", mergedAt: now, isDraft: false }),
  });
  await context.lifecycle.handleIssueWebhook(issuePayload(done, "update", "OTHER-8"));
  assert.equal(context.records.get("issue-8")?.state, "completed");
  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
});

test("Done only completes after independent merged PR confirmation", async () => {
  const context = harness([run()]);
  context.setPullRequest(pullRequest({ state: "CLOSED", isDraft: false }));
  await context.lifecycle.handleIssueWebhook(issuePayload(done));
  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.equal(context.getPullRequestCalls, 1);
  assert.deepEqual(context.cleanupCalls, []);
});

test("GitHub errors do not trigger retries or automatic recovery turns", async () => {
  const context = harness([run()], {
    getPullRequest: async () => { throw new Error("GitHub unavailable"); },
  });
  await context.lifecycle.handleIssueWebhook(issuePayload(done));
  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.equal(context.transitions.length, 0);
  assert.deepEqual(context.cleanupCalls, []);
});

test("cleanup failures retain the completed run without failure cleanup", async () => {
  const context = harness([run()], {
    getPullRequest: async () => pullRequest({ state: "MERGED", mergedAt: now }),
    removeCleanWorktree: async () => { throw new Error("worktree busy"); },
  });
  await context.lifecycle.handleIssueWebhook(issuePayload(done));
  assert.equal(context.records.get("issue-8")?.state, "completed");
  assert.equal(context.records.get("issue-8")?.lastError, null);
});
