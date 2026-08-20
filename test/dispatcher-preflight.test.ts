import assert from "node:assert/strict";
import { afterEach, test } from "bun:test";
import type { AgentTaskSections, CheapIssueGateResult, PreflightClassification, PreflightResult } from "../src/execution/preflight.js";
import type { OmpImplementationResult } from "../src/omp/runner.js";
import type { IssueExecutionContext } from "../src/linear/api.js";
import { openBridgeStore, type BridgeStore, type RunRecord } from "../src/state/store.js";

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

const description = [
  "# Agent Task",
  "## Outcome\nShip it.",
  "## Context\nThe bridge needs the change.",
  "## Specification\n`docs/spec.md`",
  "## Scope\nThe requested behavior.",
  "## Out of scope\nEverything else.",
  "## Acceptance criteria\nThe behavior is observable.",
  "## Verification\n`bun test`",
  "## Deliverable\nA committed change.",
].join("\n\n");

function issue(overrides: Partial<IssueExecutionContext> = {}): IssueExecutionContext {
  return {
    id: "issue-id",
    identifier: "REM-8",
    title: "Durable preflight",
    description,
    url: "https://linear.app/example/REM-8",
    branchName: "rem-8-durable-preflight",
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

function preflightResult(classification: PreflightClassification): PreflightResult {
  return {
    classification,
    summary: `${classification} summary`,
    evidence: [{ path: "docs/spec.md", line: 1, detail: `${classification} evidence` }],
    specPaths: ["docs/spec.md"],
    assumptions: ["origin/main is current"],
  };
}

function implementationResult(overrides: Partial<OmpImplementationResult> = {}): OmpImplementationResult {
  return {
    outcome: "IMPLEMENTED",
    summary: "Implemented and verified.",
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
    issue: { identifier: "REM-8", title: "Durable preflight", url: "https://linear.app/example/REM-8", description },
  },
};
const promptedPayload = {
  ...payload,
  action: "prompted",
  agentActivity: { content: { type: "prompt", body: "Please continue." } },
};
const stopPayload = { ...payload, action: "stopped" };

type HarnessOptions = {
  contexts?: IssueExecutionContext[];
  classification?: PreflightClassification;
  gate?: (context: IssueExecutionContext) => CheapIssueGateResult;
  preflightError?: Error;
  executionResults?: OmpImplementationResult[];
  executionError?: Error;
  validationError?: Error;
  deferExecution?: boolean;
  prError?: Error;
};

async function createHarness(options: HarnessOptions = {}) {
  const { createDispatcher } = await import("../src/execution/dispatcher.js");
  const underlying = openBridgeStore(":memory:");
  stores.push(underlying);
  const calls: string[] = [];
  const activities: Array<{ sessionId: string; type: string; body?: string }> = [];
  const executions: Array<{ run: RunRecord; sessionId?: string }> = [];
  const contexts = options.contexts ?? [issue(), issue()];
  let contextIndex = 0;
  const executionResults = [...(options.executionResults ?? [])];
  let prCreated = false;
  let prFailures = options.prError ? 1 : 0;
  let resolveExecutionStarted!: () => void;
  let resolveExecution!: () => void;
  const executionStarted = new Promise<void>((resolve) => { resolveExecutionStarted = resolve; });
  const executionFinished = new Promise<void>((resolve) => { resolveExecution = resolve; });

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
    async createAgentActivity(sessionId, content) {
      activities.push({ sessionId, type: content.type, body: "body" in content ? content.body : undefined });
      return { id: `activity-${activities.length}` };
    },
    async validateRepository() {
      calls.push("validate-repository");
      return { root: "/repo", remoteUrl: "https://github.com/example/repo" };
    },
    async validateBranchName() { calls.push("validate-branch"); },
    async fetchBase() {
      calls.push("fetch-base");
      return "base-sha";
    },
    async createIssueWorktree() {
      calls.push("create-worktree");
      return "/worktrees/REM-8";
    },
    async inspectWorktree(_repoRoot, worktreePath) {
      calls.push("inspect-worktree");
      return {
        path: worktreePath,
        branch: "rem-8-durable-preflight",
        head: "implementation-sha",
        clean: true,
        locked: true,
        lockReason: "Linear REM-8",
      };
    },
    evaluateCheapIssueGates(context) {
      calls.push("cheap-gates");
      return options.gate?.(context) ?? { ok: true, task };
    },
    async validateSpecificationPaths() {
      calls.push("validate-spec-paths");
      return ["docs/spec.md"];
    },
    async runOmpPreflight() {
      calls.push("run-preflight");
      if (options.preflightError) throw options.preflightError;
      return preflightResult(options.classification ?? "READY");
    },
    async executeReadyIssue(_payload, run, executionOptions) {
      calls.push("execute");
      executions.push({ run, sessionId: executionOptions.sessionId });
      await executionOptions.onSessionCreated!({ sessionId: "omp-session-id", sessionFile: "/sessions/omp.jsonl" });
      resolveExecutionStarted();
      if (options.deferExecution) await executionFinished;
      if (options.executionError) throw options.executionError;
      return executionResults.shift() ?? implementationResult();
    },
    async validateImplementedWorktree() {
      calls.push("validate-implemented");
      if (options.validationError) throw options.validationError;
    },
    async pushStoredBranch() {
      calls.push("push");
      if (prFailures > 0) {
        prFailures -= 1;
        throw options.prError;
      }
    },
    async listPullRequests() {
      calls.push("list");
      return prCreated ? [{
        number: 42,
        state: "OPEN",
        isDraft: true,
        headRefName: "rem-8-durable-preflight",
        headRefOid: "implementation-sha",
        baseRefName: "main",
        url: "https://github.com/example/repo/pull/42",
        mergedAt: null,
      }] : [];
    },
    async createDraftPullRequest() {
      calls.push("create-draft");
      prCreated = true;
    },
    async abortOmpSession() {
      calls.push("abort");
      return true;
    },
  });
  return {
    ...dispatcher,
    store,
    underlying,
    calls,
    activities,
    executions,
    executionStarted,
    finishExecution: resolveExecution,
  };
}

function count(calls: readonly string[], value: string): number {
  return calls.filter((call) => call === value).length;
}

test("duplicate created deliveries claim one run and execute one implementation", async () => {
  const harness = await createHarness();
  await Promise.all([harness.handleAgentSessionWebhook(payload), harness.handleAgentSessionWebhook(payload)]);
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "pr_open");
  assert.equal(count(harness.calls, "create-worktree"), 1);
  assert.equal(count(harness.calls, "execute"), 1);
  assert.equal(count(harness.calls, "create-draft"), 1);
});

test("every non-READY classification waits with an explicit preflight phase", async () => {
  for (const classification of ["BLOCKED", "STALE", "UNDERSPECIFIED", "SPEC_CONFLICT"] as const) {
    const harness = await createHarness({ classification });
    await harness.handleAgentSessionWebhook(payload);
    const record = harness.underlying.getByIssueId("issue-id");
    assert.equal(record?.state, "waiting_for_agent");
    assert.equal(record?.resumePhase, "preflight");
    assert.equal(count(harness.calls, "execute"), 0);
  }
});

test("prompted preflight recovery reuses the locked worktree and does not claim a second run", async () => {
  const harness = await createHarness({ classification: "BLOCKED" });
  await harness.handleAgentSessionWebhook(payload);
  const before = count(harness.calls, "create-worktree");
  const waiting = harness.underlying.getByIssueId("issue-id");
  assert.equal(waiting?.resumePhase, "preflight");

  const recovery = await createHarness({ contexts: [issue(), issue()] });
  recovery.store.claimRun({
    linearIssueId: "issue-id",
    linearSessionId: "session-id",
    issueIdentifier: "REM-8",
    repo: "https://github.com/example/repo",
    baseBranch: "main",
    worktree: "/worktrees/REM-8",
    branch: "rem-8-durable-preflight",
  });
  recovery.store.transition("issue-id", ["queued"], "waiting_for_agent", {
    baseSha: "base-sha",
    worktree: "/worktrees/REM-8",
    resumePhase: "preflight",
    lastError: JSON.stringify({ phase: "preflight" }),
  });
  await recovery.handleAgentSessionWebhook(promptedPayload);
  assert.equal(count(recovery.calls, "create-worktree"), 0);
  assert.ok(count(recovery.calls, "run-preflight") >= 1);
  assert.equal(recovery.underlying.getByIssueId("issue-id")?.state, "pr_open");
  assert.equal(before, 1);
});

test("WAITING_FOR_AGENT implementation resumes the stored OMP session only on prompt", async () => {
  const started = issue({ state: { id: "started-id", name: "In Progress", type: "started" } });
  const harness = await createHarness({
    contexts: [issue(), started, started],
    executionResults: [implementationResult({ outcome: "WAITING_FOR_AGENT", error: "Need input" }), implementationResult()],
  });
  await harness.handleAgentSessionWebhook(payload);
  let record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "waiting_for_agent");
  assert.equal(record?.resumePhase, "implementation");
  assert.equal(count(harness.calls, "execute"), 1);
  await harness.handleAgentSessionWebhook(promptedPayload);
  record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "pr_open");
  assert.equal(count(harness.calls, "execute"), 2);
  assert.equal(harness.executions[1]?.sessionId, "omp-session-id");
});

test("PR failure waits in the PR phase and prompt retries PR without rerunning OMP", async () => {
  const started = issue({ state: { id: "started-id", name: "In Progress", type: "started" } });
  const harness = await createHarness({ contexts: [issue(), started, started], prError: new Error("GitHub unavailable") });
  await harness.handleAgentSessionWebhook(payload);
  let record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "waiting_for_agent");
  assert.equal(record?.resumePhase, "pr");
  const executions = count(harness.calls, "execute");
  await harness.handleAgentSessionWebhook(promptedPayload);
  record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "pr_open");
  assert.equal(count(harness.calls, "execute"), executions);
});

test("prompt during an active run is acknowledged instead of queued", async () => {
  const harness = await createHarness({ deferExecution: true });
  const running = harness.handleAgentSessionWebhook(payload);
  await harness.executionStarted;
  await harness.handleAgentSessionWebhook(promptedPayload);
  assert.ok(harness.activities.some(({ type, body }) => type === "thought" && body?.includes("retry after")));
  assert.equal(count(harness.calls, "execute"), 1);
  const stopping = harness.handleAgentSessionWebhook(stopPayload);
  harness.finishExecution();
  await stopping;
  await running;
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "cancelled");
  assert.equal(count(harness.calls, "remove-worktree"), 0);
});

test("implementation failures wait for explicit implementation continuation", async () => {
  const started = issue({ state: { id: "started-id", name: "In Progress", type: "started" } });
  const harness = await createHarness({
    contexts: [issue(), started, started],
    executionResults: [implementationResult({ outcome: "FAILED", error: "Tests failed" })],
  });
  await harness.handleAgentSessionWebhook(payload);
  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "waiting_for_agent");
  assert.equal(record?.resumePhase, "implementation");
  assert.equal(JSON.parse(record?.lastError ?? "{}").phase, "implementation");
});
