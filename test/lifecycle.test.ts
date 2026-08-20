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
    headRefOid: "b".repeat(40),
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
    compareAndSetLastError(issueId, state, expectedLastError, nextLastError) {
      const current = records.get(issueId);
      if (!current || current.state !== state || current.lastError !== expectedLastError) return undefined;
      const updated = { ...current, lastError: nextLastError, updatedAt: now };
      records.set(issueId, updated);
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
  abortCalls: string[];
  resumed: RunRecord[];
  resumedPrPending: RunRecord[];
  setIssue(value: IssueExecutionContext): void;
  setPullRequest(value: PullRequest): void;
  setInspection(value: WorktreeInspection): void;
  setCleanupResult(value: CleanupResult): void;
};

function harness(initial: RunRecord[], overrides: Partial<LifecycleDependencies> = {}): LifecycleHarness {
  const fake = createStore(initial);
  const activities: Array<{ sessionId: string; content: unknown }> = [];
  const cleanupCalls: string[] = [];
  const abortCalls: string[] = [];
  const resumed: RunRecord[] = [];
  const resumedPrPending: RunRecord[] = [];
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
    abortRunByIssue: async (issueId) => {
      abortCalls.push(issueId);
    },
    createAgentActivity: async (sessionId, content) => {
      activities.push({ sessionId, content });
      return { id: `activity-${activities.length}` };
    },
    resumePreflightRun: async (record) => {
      resumed.push(record);
    },
    resumePrPending: async (record) => {
      resumedPrPending.push(record);
    },
    ...overrides,
  };

  return {
    lifecycle: createLifecycle(dependencies),
    records: fake.records,
    transitions: fake.transitions,
    activities,
    cleanupCalls,
    abortCalls,
    resumed,
    resumedPrPending,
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

function prPendingEvidence(): string {
  return JSON.stringify({
    classification: "PR_PENDING",
    implementation: {
      outcome: "IMPLEMENTED",
      summary: "Implementation committed.",
      verification: [{ command: "bun test", exitCode: 0, summary: "passed" }],
      changedFiles: ["src/linear/lifecycle.ts"],
      commit: "b".repeat(40),
      error: null,
    },
    summary: "Draft pull request awaits fresh verification.",
    verificationCommands: ["bun test"],
  });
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

test("Linear outage records retryable evidence without changing state", async () => {
  const context = harness([run({ state: "review" })], {
    getIssueExecutionContext: async () => { throw new Error("Linear unavailable"); },
  });

  await assert.rejects(context.lifecycle.handleIssueWebhook(webhook(done)), /Linear unavailable/);

  const record = context.records.get("issue-8");
  assert.equal(record?.state, "review");
  assert.match(record?.lastError ?? "", /"classification":"RECONCILIATION_RETRYABLE"/);
  assert.match(record?.lastError ?? "", /Linear unavailable/);
  assert.deepEqual(context.cleanupCalls, []);
});

test("GitHub outage stays retryable and a later webhook completes reconciliation", async () => {
  let attempts = 0;
  const context = harness([run()], {
    getPullRequest: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("GitHub unavailable");
      return pullRequest({ isDraft: false });
    },
  });
  context.setIssue(issue(reviewState));

  await assert.rejects(context.lifecycle.handleIssueWebhook(webhook(reviewState)), /GitHub unavailable/);

  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"RECONCILIATION_RETRYABLE"/);

  await context.lifecycle.handleIssueWebhook(webhook(reviewState));

  assert.equal(attempts, 2);
  assert.equal(context.records.get("issue-8")?.state, "review");
  assert.equal(context.records.get("issue-8")?.lastError, null);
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
  assert.deepEqual(context.abortCalls, ["issue-8"]);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"CANCELLED"/);
});

test("cancellation waits for the owning OMP session to quiesce before cleanup", async () => {
  let signalAbortStarted!: () => void;
  let releaseAbort!: () => void;
  let abortedIssue = "";
  const abortStarted = new Promise<void>((resolve) => { signalAbortStarted = resolve; });
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
  const context = harness([run({ state: "running", prNumber: null })], {
    abortRunByIssue: async (issueId) => {
      abortedIssue = issueId;
      signalAbortStarted();
      await abortGate;
    },
  });
  context.setIssue(issue(canceled));

  const cancellation = context.lifecycle.handleIssueWebhook(webhook(canceled));
  await abortStarted;

  assert.equal(abortedIssue, "issue-8");
  assert.deepEqual(context.cleanupCalls, []);

  releaseAbort();
  await cancellation;
  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
  assert.equal(context.records.get("issue-8")?.state, "cancelled");
});

test("abort failure retains cleanup-pending state and retries before cleanup", async () => {
  let abortAttempts = 0;
  const context = harness([run({ state: "running", prNumber: null })], {
    abortRunByIssue: async (issueId) => {
      assert.equal(issueId, "issue-8");
      abortAttempts += 1;
      if (abortAttempts === 1) throw new Error("dispatcher abort unavailable");
    },
  });
  context.setIssue(issue(canceled));

  await assert.rejects(context.lifecycle.handleIssueWebhook(webhook(canceled)), /dispatcher abort unavailable/);

  assert.equal(context.records.get("issue-8")?.state, "running");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"CLEANUP_PENDING"/);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /quiescence could not be confirmed/i);
  assert.deepEqual(context.cleanupCalls, []);

  await context.lifecycle.handleIssueWebhook(webhook(canceled));

  assert.equal(abortAttempts, 2);
  assert.equal(context.records.get("issue-8")?.state, "cancelled");
  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
});

test("preflight cancellation waits for dispatcher quiescence before cleanup", async () => {
  let signalAbortStarted!: () => void;
  let releaseAbort!: () => void;
  let quiesced = false;
  const abortStarted = new Promise<void>((resolve) => { signalAbortStarted = resolve; });
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
  const context = harness([run({ state: "preflight", prNumber: null, ompSessionId: null })], {
    abortRunByIssue: async (issueId) => {
      assert.equal(issueId, "issue-8");
      signalAbortStarted();
      await abortGate;
      quiesced = true;
    },
    inspectWorktree: async () => {
      assert.equal(quiesced, true);
      return inspection();
    },
  });
  context.setIssue(issue(canceled));

  const cancellation = context.lifecycle.handleIssueWebhook(webhook(canceled));
  await abortStarted;
  assert.deepEqual(context.cleanupCalls, []);

  releaseAbort();
  await cancellation;

  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
  assert.equal(context.records.get("issue-8")?.state, "cancelled");
});

test("PR cancellation waits for active fresh verification to quiesce before inspection or cleanup", async () => {
  let signalAbortStarted!: () => void;
  let releaseAbort!: () => void;
  let quiesced = false;
  const abortStarted = new Promise<void>((resolve) => { signalAbortStarted = resolve; });
  const abortGate = new Promise<void>((resolve) => { releaseAbort = resolve; });
  const context = harness([run({ lastError: prPendingEvidence() })], {
    abortRunByIssue: async (issueId) => {
      assert.equal(issueId, "issue-8");
      signalAbortStarted();
      await abortGate;
      quiesced = true;
    },
    inspectWorktree: async () => {
      assert.equal(quiesced, true);
      return inspection();
    },
    getPullRequest: async () => {
      assert.equal(quiesced, true);
      return pullRequest();
    },
  });
  context.setIssue(issue(canceled));

  const cancellation = context.lifecycle.handleIssueWebhook(webhook(canceled));
  await abortStarted;
  assert.deepEqual(context.cleanupCalls, []);

  releaseAbort();
  await cancellation;

  assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
  assert.equal(context.records.get("issue-8")?.state, "cancelled");
});

for (const state of ["queued", "waiting_for_agent", "review"] as const) {
  test(`${state} cancellation retains artifacts until dispatcher quiescence is confirmed`, async () => {
    let abortAttempts = 0;
    let artifactInspections = 0;
    const context = harness([run({ state })], {
      abortRunByIssue: async (issueId) => {
        assert.equal(issueId, "issue-8");
        abortAttempts += 1;
        if (abortAttempts === 1) throw new Error("dispatcher quiescence unavailable");
      },
      inspectWorktree: async () => {
        artifactInspections += 1;
        return inspection();
      },
      getPullRequest: async () => {
        artifactInspections += 1;
        return pullRequest();
      },
    });
    context.setIssue(issue(canceled));

    await assert.rejects(
      context.lifecycle.handleIssueWebhook(webhook(canceled)),
      /dispatcher quiescence unavailable/,
    );

    const pending = context.records.get("issue-8");
    assert.equal(pending?.state, state);
    assert.match(pending?.lastError ?? "", /"classification":"CLEANUP_PENDING"/);
    assert.match(pending?.lastError ?? "", /quiescence could not be confirmed/i);
    assert.equal(artifactInspections, 0);
    assert.deepEqual(context.cleanupCalls, []);

    await context.lifecycle.handleIssueWebhook(webhook(canceled));

    assert.equal(abortAttempts, 2);
    assert.equal(context.records.get("issue-8")?.state, "cancelled");
    assert(artifactInspections > 0);
    assert.deepEqual(context.cleanupCalls, ["/worktrees/REM-8"]);
  });
}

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

test("startup preserves durable PR_PENDING evidence while interrupting a running execution", async () => {
  const context = harness([run({
    state: "running",
    prNumber: null,
    lastError: prPendingEvidence(),
  })]);

  await context.lifecycle.reconcileStartup();

  const record = context.records.get("issue-8");
  assert.equal(record?.state, "waiting_for_agent");
  const recovery = JSON.parse(record?.lastError ?? "{}") as {
    classification?: string;
    implementation?: { commit?: string };
    verificationCommands?: string[];
  };
  assert.equal(recovery.classification, "PR_PENDING");
  assert.equal(recovery.implementation?.commit, "b".repeat(40));
  assert.deepEqual(recovery.verificationCommands, ["bun test"]);
});

test("startup resumes an open draft PR with durable PR_PENDING evidence", async () => {
  const context = harness([run({ lastError: prPendingEvidence() })]);

  await context.lifecycle.reconcileStartup();

  assert.deepEqual(context.resumedPrPending.map((record) => record.linearIssueId), ["issue-8"]);
  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.equal(context.activities.length, 0);
});

test("startup revalidates a non-draft PR_PENDING pull request before entering review", async () => {
  const context = harness([run({ lastError: prPendingEvidence() })]);
  context.setPullRequest(pullRequest({ isDraft: false }));
  context.setIssue(issue(reviewState));

  await context.lifecycle.reconcileStartup();

  assert.deepEqual(context.resumedPrPending.map((record) => record.linearIssueId), ["issue-8"]);
  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"PR_PENDING"/);
});

test("failed PR_PENDING resume remains retryable without losing implementation evidence", async () => {
  let attempts = 0;
  const context = harness([run({ lastError: prPendingEvidence() })], {
    resumePrPending: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("verification service unavailable");
    },
  });

  await assert.rejects(context.lifecycle.reconcileStartup(), /verification service unavailable/);

  const failed = JSON.parse(context.records.get("issue-8")?.lastError ?? "{}") as {
    classification?: string;
    implementation?: { commit?: string };
    verificationCommands?: string[];
    retryable?: { classification?: string; evidence?: Array<{ detail?: string }> };
  };
  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.equal(failed.classification, "PR_PENDING");
  assert.equal(failed.implementation?.commit, "b".repeat(40));
  assert.deepEqual(failed.verificationCommands, ["bun test"]);
  assert.equal(failed.retryable?.classification, "RECONCILIATION_RETRYABLE");
  assert.match(failed.retryable?.evidence?.[0]?.detail ?? "", /verification service unavailable/);

  await context.lifecycle.reconcileStartup();

  assert.equal(attempts, 2);
  assert.equal(context.records.get("issue-8")?.state, "pr_open");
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

test("a webhook retries a durably pending waiting elicitation", async () => {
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

  await context.lifecycle.handleIssueWebhook(webhook(inProgress));

  assert.equal(context.records.get("issue-8")?.state, "waiting_for_agent");
  assert.equal(deliveries.length, 2);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"delivery":"delivered"/);

  await context.lifecycle.handleIssueWebhook(webhook(inProgress));
  assert.equal(deliveries.length, 2);
  assert.deepEqual(context.resumed, []);
});

test("startup reconciles every run before returning aggregate retryable errors", async () => {
  const activitySessions: string[] = [];
  const context = harness([
    run(),
    run({
      linearIssueId: "issue-9",
      linearSessionId: "linear-session-9",
      state: "running",
      prNumber: null,
    }),
    run({
      linearIssueId: "issue-10",
      linearSessionId: "linear-session-10",
      issueIdentifier: "REM-10",
      state: "queued",
      prNumber: null,
      ompSessionId: null,
      baseSha: null,
    }),
  ], {
    getPullRequest: async () => { throw new Error("GitHub outage for first run"); },
    createAgentActivity: async (sessionId) => {
      activitySessions.push(sessionId);
      throw new Error("Linear activity outage for second run");
    },
  });

  await assert.rejects(
    context.lifecycle.reconcileStartup(),
    (error: unknown) => {
      assert(error instanceof AggregateError);
      assert.equal(error.errors.length, 2);
      return true;
    },
  );

  assert.equal(context.records.get("issue-8")?.state, "pr_open");
  assert.match(context.records.get("issue-8")?.lastError ?? "", /GitHub outage for first run/);
  assert.equal(context.records.get("issue-9")?.state, "waiting_for_agent");
  assert.match(context.records.get("issue-9")?.lastError ?? "", /"delivery":"pending"/);
  assert.deepEqual(activitySessions, ["linear-session-9"]);
  assert.deepEqual(context.resumed.map((record) => record.linearIssueId), ["issue-10"]);
});

test("concurrent waiting webhooks claim one continuation delivery", async () => {
  let signalDeliveryStarted!: () => void;
  let releaseDelivery!: () => void;
  const deliveryStarted = new Promise<void>((resolve) => { signalDeliveryStarted = resolve; });
  const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
  const deliveries: unknown[] = [];
  const context = harness([run({
    state: "waiting_for_agent",
    prNumber: null,
    lastError: JSON.stringify({
      classification: "INTERRUPTED_EXECUTION",
      summary: "Execution was interrupted; explicit continuation is required.",
      evidence: [{ path: "bridge:issue-8", line: 1, detail: "interrupted" }],
    }),
  })], {
    createAgentActivity: async (_sessionId, content) => {
      deliveries.push(content);
      signalDeliveryStarted();
      await deliveryGate;
      return { id: "activity-1" };
    },
  });

  const first = context.lifecycle.handleIssueWebhook(webhook(inProgress));
  const second = context.lifecycle.handleIssueWebhook(webhook(inProgress));
  await deliveryStarted;
  assert.equal(deliveries.length, 1);

  releaseDelivery();
  await Promise.all([first, second]);
  assert.equal(deliveries.length, 1);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"delivery":"delivered"/);
});

test("failed continuation delivery restores a retryable pending marker", async () => {
  let attempts = 0;
  const context = harness([run({
    state: "waiting_for_agent",
    prNumber: null,
    lastError: JSON.stringify({
      classification: "INTERRUPTED_EXECUTION",
      summary: "Execution was interrupted; explicit continuation is required.",
      evidence: [{ path: "bridge:issue-8", line: 1, detail: "interrupted" }],
    }),
  })], {
    createAgentActivity: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Linear activity unavailable");
      return { id: "activity-retried" };
    },
  });

  await assert.rejects(context.lifecycle.handleIssueWebhook(webhook(inProgress)), /Linear activity unavailable/);
  const pending = JSON.parse(context.records.get("issue-8")?.lastError ?? "{}") as {
    delivery?: string;
    retryable?: { classification?: string };
  };
  assert.equal(pending.delivery, "pending");
  assert.equal(pending.retryable?.classification, "RECONCILIATION_RETRYABLE");

  await context.lifecycle.handleIssueWebhook(webhook(inProgress));
  assert.equal(attempts, 2);
  assert.match(context.records.get("issue-8")?.lastError ?? "", /"delivery":"delivered"/);
});

test("confirmed missing PR is a permanent reconciliation failure", async () => {
  const context = harness([run()], {
    getPullRequest: async () => { throw new Error("pull request #8 not found"); },
  });

  await context.lifecycle.reconcileStartup();

  assertFailure(context.records.get("issue-8"), /pull request.*not found/i);
});

test("PR repository mismatch is a permanent reconciliation failure", async () => {
  const context = harness([run()]);
  context.setPullRequest(pullRequest({ url: "https://github.com/other/repository/pull/8" }));

  await context.lifecycle.reconcileStartup();

  assertFailure(context.records.get("issue-8"), /repository mismatch/i);
});

for (const outage of ["rate limit exceeded", "network connection reset", "authentication failed", "GitHub server error 503"]) {
  test(`transient GitHub ${outage} remains retryable`, async () => {
    const context = harness([run()], {
      getPullRequest: async () => { throw new Error(outage); },
    });

    await assert.rejects(context.lifecycle.reconcileStartup(), new RegExp(outage));

    assert.equal(context.records.get("issue-8")?.state, "pr_open");
    assert.match(context.records.get("issue-8")?.lastError ?? "", /"classification":"RECONCILIATION_RETRYABLE"/);
  });
}

const artifactCases: Array<{
  name: string;
  record?: Partial<RunRecord>;
  configure?: (context: LifecycleHarness) => void;
  dependencies?: Partial<LifecycleDependencies>;
  detail: RegExp;
}> = [
    { name: "missing worktree", detail: /worktree/i },
    {
      name: "unregistered existing worktree",
      dependencies: {
        inspectWorktree: async () => { throw new Error("Git does not recognize worktree: /worktrees/REM-8"); },
      },
      detail: /worktree|recognize/i,
    },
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
