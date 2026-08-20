import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AgentTaskSections, CheapIssueGateResult, PreflightClassification, PreflightResult } from "../src/execution/preflight.js";
import type { OmpImplementationResult } from "../src/omp/runner.js";
import type { IssueExecutionContext } from "../src/linear/api.js";
import {
  openBridgeStore,
  type BridgeStore,
  type ClaimRunInput,
  type RunPatch,
  type RunRecord,
  type RunState,
} from "../src/state/store.js";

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

function issue(overrides: Partial<IssueExecutionContext> = {}): IssueExecutionContext {
  return {
    id: "issue-id",
    identifier: "REM-8",
    title: "Durable preflight",
    description: "# Agent Task",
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

function implementationResult(
  overrides: Partial<OmpImplementationResult> = {},
): OmpImplementationResult {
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
    issue: {
      identifier: "REM-8",
      title: "Durable preflight",
      url: "https://linear.app/example/REM-8",
      description: "# Agent Task",
    },
  },
};

type HarnessOptions = {
  contexts?: IssueExecutionContext[];
  classification?: PreflightClassification;
  gate?: (context: IssueExecutionContext) => CheapIssueGateResult;
  deferExecution?: boolean;
  executionResult?: OmpImplementationResult;
  validationError?: Error;
  queueFollowUpResult?: boolean;
  abortResult?: boolean;
  cleanupResult?: { removed: boolean; dirty: boolean };
  cleanupError?: Error;
};

type Activity = { sessionId: string; content: { type: string; body?: string } };
type TransitionEvent = { expected: RunState[]; next: RunState; patch?: RunPatch };
type CleanupSnapshot = {
  state: RunState | undefined;
  lastError: string | null;
  lastTransition: TransitionEvent | undefined;
};


const promptedPayload = {
  ...payload,
  action: "prompted",
  agentActivity: { content: { type: "prompt", body: "Please continue with the preserved work." } },
};

const stopPayload = {
  ...payload,
  action: "stopped",
};

async function createHarness(options: HarnessOptions = {}) {
  // Dispatcher imports eagerly parsed config, so load it only after the test environment above is set.
  const { createDispatcher } = await import("../src/execution/dispatcher.js");
  const underlying = openBridgeStore(":memory:");
  stores.push(underlying);
  const calls: string[] = [];
  const transitions: TransitionEvent[] = [];
  const cleanupSnapshots: CleanupSnapshot[] = [];
  const activities: Activity[] = [];
  const executedRuns: RunRecord[] = [];
  const executedPayloads: unknown[] = [];
  const queuedFollowUps: Array<{ sessionId: string; prompt: string }> = [];
  const validatedWorktrees: unknown[][] = [];
  const implementedResults: Array<{ run: RunRecord; result: OmpImplementationResult }> = [];
  const contexts = options.contexts ?? [issue(), issue()];
  let contextIndex = 0;

  let markExecutionStarted!: () => void;
  let finishExecution!: () => void;
  const executionStarted = new Promise<void>((resolve) => {
    markExecutionStarted = resolve;
  });
  const executionFinished = new Promise<void>((resolve) => {
    finishExecution = resolve;
  });
  const store: BridgeStore = {
    claimRun(input) {
      calls.push("claim");
      return underlying.claimRun(input);
    },
    transition(issueId, expected, next, patch) {
      calls.push(`transition:${expected.join("|")}->${next}`);
      if (patch?.lastError?.includes("CLEANUP_PENDING")) calls.push("cleanup-pending");
      transitions.push({ expected: [...expected], next, patch });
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
      return contexts[Math.min(contextIndex++, contexts.length - 1)]!;
    },
    async setIssueState(_issueId: string, stateId: string) {
      calls.push(`set-state:${stateId}`);
    },
    async createAgentActivity(sessionId: string, content: Activity["content"]) {
      calls.push(`activity:${content.type}`);
      activities.push({ sessionId, content });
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
      const record = underlying.getByIssueId("issue-id");
      cleanupSnapshots.push({
        state: record?.state,
        lastError: record?.lastError ?? null,
        lastTransition: transitions[transitions.length - 1],
      });
      if (options.cleanupError) throw options.cleanupError;
      return options.cleanupResult ?? { removed: true, dirty: false };
    },
    async inspectWorktree(_repoRoot: string, worktreePath: string) {
      calls.push("inspect-worktree");
      return {
        path: worktreePath,
        branch: "rem-8-durable-preflight",
        head: "base-sha",
        clean: true,
        locked: true,
        lockReason: "Linear REM-8",
      };
    },
    evaluateCheapIssueGates(context: IssueExecutionContext) {
      calls.push("cheap-gates");
      return options.gate?.(context) ?? { ok: true, task };
    },
    async validateSpecificationPaths() {
      calls.push("validate-spec-paths");
      return ["docs/spec.md"];
    },
    async runOmpPreflight() {
      calls.push("run-preflight");
      return preflightResult(options.classification ?? "READY");
    },
    async executeReadyIssue(incomingPayload, run, executionOptions) {
      calls.push("execute");
      executedPayloads.push(incomingPayload);
      executedRuns.push(run);
      assert.ok(executionOptions.onSessionCreated);
      await executionOptions.onSessionCreated({
        sessionId: "omp-session-id",
        sessionFile: "/sessions/omp-session-id.json",
      });
      markExecutionStarted();
      if (options.deferExecution) await executionFinished;
      return options.executionResult ?? implementationResult();
    },
    async validateImplementedWorktree(...args) {
      calls.push("validate-implemented");
      validatedWorktrees.push(args);
      if (options.validationError) throw options.validationError;
    },
    async onImplemented(run, result) {
      calls.push("on-implemented");
      implementedResults.push({ run, result });
    },
    async abortOmpSession(sessionId: string) {
      calls.push("abort");
      assert.equal(sessionId, payload.agentSession.id);
      return options.abortResult ?? true;
    },
    buildOmpFollowUpPrompt(incomingPayload) {
      calls.push("build-follow-up");
      return incomingPayload.agentActivity?.content?.body ?? "";
    },
    async queueOmpFollowUp(sessionId: string, prompt: string) {
      calls.push("queue-follow-up");
      queuedFollowUps.push({ sessionId, prompt });
      return options.queueFollowUpResult ?? true;
    },
  });

  return {
    ...dispatcher,
    store,
    underlying,
    calls,
    transitions,
    cleanupSnapshots,
    activities,
    executedRuns,
    executedPayloads,
    queuedFollowUps,
    executionStarted,
    finishExecution,
    validatedWorktrees,
    implementedResults,
  };
}

function seedRun(
  store: BridgeStore,
  state: "queued" | "preflight" | "running" | "waiting_for_agent",
  context = issue(),
): void {
  const input: ClaimRunInput = {
    linearIssueId: context.id,
    linearSessionId: payload.agentSession.id,
    issueIdentifier: context.identifier,
    repo: "https://github.com/example/repo",
    baseBranch: "main",
    worktree: "/worktrees/REM-8",
    branch: context.branchName,
  };
  store.claimRun(input);
  if (state === "queued") return;
  store.transition(context.id, ["queued"], "preflight", {
    baseSha: "base-sha",
    ompSessionId: "omp-session-id",
  });
  if (state === "running" || state === "waiting_for_agent") {
    store.transition(context.id, ["preflight"], "running");
  }
  if (state === "waiting_for_agent") {
    store.transition(context.id, ["running"], "waiting_for_agent", {
      lastError: JSON.stringify({ classification: "WAITING_FOR_AGENT", summary: "Needs input" }),
    });
  }
}

function callCount(calls: readonly string[], name: string): number {
  return calls.filter((call) => call === name).length;
}


type CleanupEvidence = {
  classification?: string;
  targetState?: string;
  terminalResult?: { classification?: string };
  cleanup?: string;
  evidence?: Array<{ detail?: string }>;
};

function parseCleanupEvidence(lastError: string | null | undefined): CleanupEvidence {
  assert.ok(lastError);
  return JSON.parse(lastError) as CleanupEvidence;
}

function assertCleanupPending(snapshot: CleanupSnapshot, state: RunState): CleanupEvidence {
  assert.equal(snapshot.state, state);
  const transition = snapshot.lastTransition;
  assert.ok(transition);
  assert.ok(transition.expected.includes(state));
  assert.equal(transition.next, state);
  const pending = parseCleanupEvidence(snapshot.lastError);
  assert.equal(pending.classification, "CLEANUP_PENDING");
  assert.equal(pending.targetState, "cancelled");
  assert.equal(pending.terminalResult?.classification, "CANCELLED");
  return pending;
}

test("duplicate created webhooks claim one run and create and execute once", async () => {
  const harness = await createHarness();

  await Promise.all([
    harness.handleAgentSessionWebhook(payload),
    harness.handleAgentSessionWebhook(payload),
  ]);

  assert.equal(harness.underlying.listNonTerminal().length, 1);
  assert.equal(callCount(harness.calls, "create-worktree"), 1);
  assert.equal(callCount(harness.calls, "execute"), 1);
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "running");
});

test("startup resumes a queued run without another claim and creates one execution worktree", async () => {
  const harness = await createHarness();
  seedRun(harness.underlying, "queued");
  const queued = harness.underlying.getByIssueId("issue-id");
  assert.ok(queued);

  await harness.resumePreflightRun(queued);

  assert.equal(callCount(harness.calls, "claim"), 0);
  assert.equal(callCount(harness.calls, "create-worktree"), 1);
  assert.equal(callCount(harness.calls, "run-preflight"), 1);
  assert.equal(callCount(harness.calls, "execute"), 1);
  assert.equal(callCount(harness.calls, "transition:queued->preflight"), 1);
  assert.equal(harness.executedRuns[0]?.worktree, "/worktrees/REM-8");
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "running");
});

test("repeated startup resume of preflight reuses its worktree and starts implementation once", async () => {
  const harness = await createHarness();
  seedRun(harness.underlying, "preflight");
  const preflight = harness.underlying.getByIssueId("issue-id");
  assert.ok(preflight);

  await Promise.all([
    harness.resumePreflightRun(preflight),
    harness.resumePreflightRun(preflight),
  ]);

  assert.equal(callCount(harness.calls, "claim"), 0);
  assert.equal(callCount(harness.calls, "fetch-base"), 0);
  assert.equal(callCount(harness.calls, "create-worktree"), 0);
  assert.equal(callCount(harness.calls, "inspect-worktree"), 1);
  assert.equal(callCount(harness.calls, "run-preflight"), 1);
  assert.equal(callCount(harness.calls, "execute"), 1);
  assert.equal(callCount(harness.calls, "transition:preflight->running"), 1);
  assert.equal(harness.executedRuns[0]?.worktree, "/worktrees/REM-8");
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "running");
});

for (const classification of ["BLOCKED", "STALE", "UNDERSPECIFIED", "SPEC_CONFLICT"] as const) {
  test(`${classification} preflight blocks, elicits, cleans up, and never executes`, async () => {
    const harness = await createHarness({ classification });

    await harness.handleAgentSessionWebhook(payload);

    const record = harness.underlying.getByIssueId("issue-id");
    assert.equal(record?.state, "blocked");
    assert.deepEqual(JSON.parse(record?.lastError ?? ""), preflightResult(classification));
    assert.equal(callCount(harness.calls, "execute"), 0);
    assert.equal(callCount(harness.calls, "remove-worktree"), 1);
    const elicitations = harness.activities.filter(({ content }) => content.type === "elicitation");
    assert.equal(elicitations.length, 1);
    assert.equal(elicitations[0]?.sessionId, payload.agentSession.id);
    assert.match(elicitations[0]?.content.body ?? "", new RegExp(classification));
    assert.match(elicitations[0]?.content.body ?? "", new RegExp(`${classification} summary`));
    assert.match(elicitations[0]?.content.body ?? "", /docs\/spec\.md:1/);
    assert.match(elicitations[0]?.content.body ?? "", new RegExp(`${classification} evidence`));
    const blocked = harness.calls.indexOf("transition:preflight->blocked");
    const elicited = harness.calls.indexOf("activity:elicitation");
    const cleanup = harness.calls.indexOf("remove-worktree");
    assert.ok(blocked < elicited);
    assert.ok(elicited < cleanup);
  });
}

test("READY refetches and revalidates before Linear mutation, CAS, and execution", async () => {
  const harness = await createHarness();

  await harness.handleAgentSessionWebhook(payload);

  const contextCalls = harness.calls.flatMap((call, index) => call === "context" ? [index] : []);
  const finalGate = harness.calls.lastIndexOf("cheap-gates");
  const mutation = harness.calls.indexOf("set-state:started-id");
  const cas = harness.calls.indexOf("transition:preflight->running");
  const execute = harness.calls.indexOf("execute");
  assert.equal(contextCalls.length, 2);
  assert.ok(contextCalls[1]! < finalGate);
  assert.ok(finalGate < mutation);
  assert.ok(mutation < cas);
  assert.ok(cas < execute);
  assert.equal(harness.executedRuns.length, 1);
  assert.equal(harness.executedRuns[0]?.state, "running");
});

test("persists the OMP session before implementation execution settles", async () => {
  const harness = await createHarness({ deferExecution: true });

  const running = harness.handleAgentSessionWebhook(payload);
  await harness.executionStarted;

  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "running");
  assert.equal(record?.ompSessionId, "omp-session-id");
  assert.equal(harness.implementedResults.length, 0);

  harness.finishExecution();
  await running;
});

test("WAITING_FOR_AGENT persists evidence and elicits without validation", async () => {
  const result = implementationResult({
    outcome: "WAITING_FOR_AGENT",
    summary: "A product decision is required.",
    verification: [],
    changedFiles: [],
    commit: null,
    error: "Choose strict or permissive behavior.",
  });
  const harness = await createHarness({ executionResult: result });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "waiting_for_agent");
  assert.deepEqual(JSON.parse(record?.lastError ?? ""), result);
  assert.equal(callCount(harness.calls, "validate-implemented"), 0);
  assert.equal(harness.implementedResults.length, 0);
  const activity = harness.activities.at(-1);
  assert.equal(activity?.content.type, "elicitation");
  assert.match(activity?.content.body ?? "", /A product decision is required/);
  assert.match(activity?.content.body ?? "", /Choose strict or permissive behavior/);
});

test("FAILED persists the strict result and reports its error", async () => {
  const result = implementationResult({
    outcome: "FAILED",
    summary: "Implementation could not finish.",
    verification: [],
    changedFiles: [],
    commit: null,
    error: "The required API is unavailable.",
  });
  const harness = await createHarness({ executionResult: result });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId("issue-id");
  const evidence = JSON.parse(record?.lastError ?? "");
  assert.equal(record?.state, "failed");
  assert.equal(evidence.classification, "FAILED");
  assert.deepEqual(evidence.result, result);
  assert.equal(callCount(harness.calls, "validate-implemented"), 0);
  assert.equal(harness.implementedResults.length, 0);
  assert.equal(harness.activities.at(-1)?.content.type, "error");
  assert.match(harness.activities.at(-1)?.content.body ?? "", /The required API is unavailable/);
});

test("IMPLEMENTED with failed verification is rejected before repository validation", async () => {
  const result = implementationResult({
    verification: [{ command: "bun test", exitCode: 1, summary: "One assertion failed." }],
  });
  const harness = await createHarness({ executionResult: result });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId("issue-id");
  const evidence = JSON.parse(record?.lastError ?? "");
  assert.equal(record?.state, "failed");
  assert.equal(evidence.classification, "FAILED_VERIFICATION");
  assert.deepEqual(evidence.result, result);
  assert.equal(callCount(harness.calls, "validate-implemented"), 0);
  assert.equal(harness.implementedResults.length, 0);
  assert.match(harness.activities.at(-1)?.content.body ?? "", /bun test exited 1/);
});

test("repository validation failure rejects IMPLEMENTED without invoking the next phase", async () => {
  const result = implementationResult();
  const harness = await createHarness({
    executionResult: result,
    validationError: new Error("HEAD does not equal the returned commit"),
  });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId("issue-id");
  const evidence = JSON.parse(record?.lastError ?? "");
  assert.equal(record?.state, "failed");
  assert.equal(evidence.classification, "INVALID_IMPLEMENTATION");
  assert.equal(evidence.detail, "HEAD does not equal the returned commit");
  assert.deepEqual(harness.validatedWorktrees, [[
    "/repo",
    "/worktrees/REM-8",
    "rem-8-durable-preflight",
    "base-sha",
    "implementation-sha",
  ]]);
  assert.equal(harness.implementedResults.length, 0);
  assert.equal(harness.activities.at(-1)?.content.type, "error");
  assert.equal(harness.activities.at(-1)?.content.body, "HEAD does not equal the returned commit");
});

test("valid IMPLEMENTED invokes onImplemented only after repository validation", async () => {
  const result = implementationResult();
  const harness = await createHarness({ executionResult: result });

  await harness.handleAgentSessionWebhook(payload);

  const validation = harness.calls.indexOf("validate-implemented");
  const implemented = harness.calls.indexOf("on-implemented");
  assert.ok(validation >= 0);
  assert.ok(validation < implemented);
  assert.deepEqual(harness.validatedWorktrees, [[
    "/repo",
    "/worktrees/REM-8",
    "rem-8-durable-preflight",
    "base-sha",
    "implementation-sha",
  ]]);
  assert.equal(harness.implementedResults.length, 1);
  assert.deepEqual(harness.implementedResults[0]?.result, result);
  assert.equal(harness.implementedResults[0]?.run.state, "running");
  assert.equal(harness.implementedResults[0]?.run.ompSessionId, "omp-session-id");
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "running");
});

test("failed final revalidation leaves Linear unchanged and never executes", async () => {
  const ready = issue();
  const noLongerReady = issue({ state: { id: "backlog-id", name: "Backlog", type: "unstarted" } });
  const harness = await createHarness({
    contexts: [ready, noLongerReady],
    gate: (context) => context.state.name === "Ready"
      ? { ok: true, task }
      : { ok: false, result: preflightResult("BLOCKED") },
  });

  await harness.handleAgentSessionWebhook(payload);

  assert.equal(callCount(harness.calls, "context"), 2);
  assert.equal(callCount(harness.calls, "set-state:started-id"), 0);
  assert.equal(callCount(harness.calls, "execute"), 0);
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "blocked");
});

test("an interrupted preflight already started in Linear waits for explicit continuation", async () => {
  const started = issue({ state: { id: "started-id", name: "In Progress", type: "started" } });
  const harness = await createHarness({ contexts: [started] });
  seedRun(harness.store, "preflight", started);
  harness.calls.length = 0;

  await harness.handleAgentSessionWebhook(payload);

  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "waiting_for_agent");
  assert.equal(callCount(harness.calls, "create-worktree"), 0);
  assert.equal(callCount(harness.calls, "execute"), 0);
});

test("running SQLite state with a Ready Linear issue records inconsistency without execution", async () => {
  const ready = issue();
  const harness = await createHarness({ contexts: [ready] });
  seedRun(harness.store, "running", ready);
  harness.calls.length = 0;

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "failed");
  assert.doesNotThrow(() => JSON.parse(record?.lastError ?? ""));
  assert.match(record?.lastError ?? "", /inconsisten|ready/i);
  assert.equal(callCount(harness.calls, "execute"), 0);
});

test("an active prompted follow-up uses the native OMP queue without starting a concurrent run", async () => {
  const harness = await createHarness({ deferExecution: true, queueFollowUpResult: true });
  const running = harness.handleAgentSessionWebhook(payload);
  await harness.executionStarted;

  await harness.handleAgentSessionWebhook(promptedPayload);

  assert.deepEqual(harness.queuedFollowUps, [{
    sessionId: payload.agentSession.id,
    prompt: "Please continue with the preserved work.",
  }]);
  assert.equal(callCount(harness.calls, "execute"), 1);
  assert.ok(harness.calls.indexOf("execute") < harness.calls.indexOf("queue-follow-up"));
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "running");

  harness.finishExecution();
  await running;
  assert.equal(callCount(harness.calls, "execute"), 1);
});

test("a rejected native follow-up queue defers the prompted payload until the active run finishes", async () => {
  const harness = await createHarness({ deferExecution: true, queueFollowUpResult: false });
  const running = harness.handleAgentSessionWebhook(payload);
  await harness.executionStarted;

  await harness.handleAgentSessionWebhook(promptedPayload);

  assert.equal(callCount(harness.calls, "queue-follow-up"), 1);
  assert.equal(callCount(harness.calls, "execute"), 1);
  assert.equal(harness.underlying.getByIssueId("issue-id")?.state, "running");

  harness.finishExecution();
  await running;
  assert.equal(callCount(harness.calls, "execute"), 2);
  assert.equal(harness.executedPayloads[1], promptedPayload);
});

test("a prompted waiting run resumes its preserved execution without rerunning preflight", async () => {
  const started = issue({ state: { id: "started-id", name: "In Progress", type: "started" } });
  const harness = await createHarness({ contexts: [started] });
  seedRun(harness.store, "waiting_for_agent", started);
  harness.calls.length = 0;

  await harness.handleAgentSessionWebhook(promptedPayload);

  const record = harness.underlying.getByIssueId("issue-id");
  const resume = harness.calls.indexOf("transition:waiting_for_agent->running");
  const execute = harness.calls.indexOf("execute");
  const repository = harness.calls.indexOf("validate-repository");
  const branch = harness.calls.indexOf("validate-branch");
  const inspection = harness.calls.indexOf("inspect-worktree");
  assert.ok(repository >= 0);
  assert.ok(repository < branch);
  assert.ok(branch < inspection);
  assert.ok(inspection < resume);
  assert.ok(resume >= 0);
  assert.ok(resume < execute);
  assert.equal(record?.state, "running");
  assert.equal(record?.worktree, "/worktrees/REM-8");
  assert.equal(record?.baseSha, "base-sha");
  assert.equal(record?.ompSessionId, "omp-session-id");
  assert.equal(record?.lastError, null);
  assert.equal(harness.executedPayloads[0], promptedPayload);
  assert.equal(record?.branch, "rem-8-durable-preflight");
  assert.equal(record?.baseBranch, "main");
  assert.equal(callCount(harness.calls, "set-state:started-id"), 0);
  assert.equal(callCount(harness.calls, "create-worktree"), 0);
  assert.equal(callCount(harness.calls, "run-preflight"), 0);
  assert.equal(harness.calls.some((call) => call.includes("queued->preflight")), false);
});
for (const state of ["running", "waiting_for_agent"] as const) {
  test(`stopping a ${state} run records cleanup pending before clean removal`, async () => {
    const harness = await createHarness({ deferExecution: state === "running", abortResult: true });
    let execution: Promise<void> | undefined;
    if (state === "running") {
      execution = harness.handleAgentSessionWebhook(payload);
      await harness.executionStarted;
    } else {
      seedRun(harness.store, state, issue({
        state: { id: "started-id", name: "In Progress", type: "started" },
      }));
    }

    await harness.handleAgentSessionWebhook(stopPayload);

    const snapshot = harness.cleanupSnapshots[0];
    assert.ok(snapshot);
    assertCleanupPending(snapshot, state);
    const abort = harness.calls.indexOf("abort");
    const pending = harness.calls.indexOf("cleanup-pending");
    const cleanup = harness.calls.indexOf("remove-worktree");
    const cancel = harness.calls.findIndex((call, index) =>
      index > cleanup && call.endsWith("->cancelled")
    );
    assert.ok(abort >= 0);
    assert.ok(abort < pending);
    assert.ok(pending < cleanup);
    assert.ok(cleanup < cancel);

    const record = harness.underlying.getByIssueId("issue-id");
    assert.equal(record?.state, "cancelled");
    assert.equal(record?.lastError, null);
    assert.equal(record?.worktree, "/worktrees/REM-8");
    assert.equal(callCount(harness.calls, "remove-worktree"), 1);
    assert.equal(harness.activities.at(-1)?.content.type, "error");
    assert.match(harness.activities.at(-1)?.content.body ?? "", /Stopped by user/);

    if (execution) {
      harness.finishExecution();
      await execution;
    }
  });
}

test("stopping with a dirty worktree cancels while retaining durable cleanup evidence", async () => {
  const harness = await createHarness({
    deferExecution: true,
    abortResult: true,
    cleanupResult: { removed: false, dirty: true },
  });
  const running = harness.handleAgentSessionWebhook(payload);
  await harness.executionStarted;

  await harness.handleAgentSessionWebhook(stopPayload);

  const snapshot = harness.cleanupSnapshots[0];
  assert.ok(snapshot);
  assertCleanupPending(snapshot, "running");
  const pending = harness.calls.indexOf("cleanup-pending");
  const cleanup = harness.calls.indexOf("remove-worktree");
  const cancel = harness.calls.findIndex((call, index) =>
    index > cleanup && call.endsWith("->cancelled")
  );
  assert.ok(pending < cleanup);
  assert.ok(cleanup < cancel);
  const record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "cancelled");
  assert.equal(record?.worktree, "/worktrees/REM-8");
  assert.equal(callCount(harness.calls, "remove-worktree"), 1);
  const evidence = parseCleanupEvidence(record?.lastError);
  assert.match(JSON.stringify(evidence), /dirty_worktree_retained/);

  harness.finishExecution();
  await running;
});

test("cleanup failure leaves a nonterminal cleanup-pending run for startup retry", async () => {
  const harness = await createHarness({
    deferExecution: true,
    abortResult: true,
    cleanupError: new Error("simulated cleanup interruption"),
  });
  const running = harness.handleAgentSessionWebhook(payload);
  await harness.executionStarted;

  await harness.handleAgentSessionWebhook(stopPayload);

  const snapshot = harness.cleanupSnapshots[0];
  assert.ok(snapshot);
  assertCleanupPending(snapshot, "running");
  const cleanup = harness.calls.indexOf("remove-worktree");
  const cancel = harness.calls.findIndex((call, index) =>
    index > cleanup && call.endsWith("->cancelled")
  );
  assert.ok(cleanup >= 0);
  assert.equal(cancel, -1);
  let record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "running");
  const finalPending = parseCleanupEvidence(record?.lastError);
  assert.equal(finalPending.classification, "CLEANUP_PENDING");
  assert.match(JSON.stringify(finalPending), /simulated cleanup interruption/);
  assert.equal(callCount(harness.calls, "remove-worktree"), 1);

  harness.finishExecution();
  await running;
  record = harness.underlying.getByIssueId("issue-id");
  assert.equal(record?.state, "running");
  assert.equal(parseCleanupEvidence(record?.lastError).classification, "CLEANUP_PENDING");
  assert.equal(callCount(harness.calls, "on-implemented"), 0);
});
