import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { IssueExecutionContext } from "../src/linear/api.js";
import type {
  OmpImplementationResult,
  OmpVerificationResult,
  RunOmpVerificationInput,
} from "../src/omp/runner.js";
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

const promptedPayload = {
  ...payload,
  action: "prompted",
  agentActivity: { content: { type: "prompt", body: "Continue the PR phase." } },
};
const stopPayload = { ...payload, action: "stopped" };

const pullRequest: PullRequest = {
  number: 42,
  headRefOid: "implementation-sha",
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
  implementationResults?: OmpImplementationResult[];
  pullRequestLists?: PullRequest[][];
  verification?: OmpVerificationResult;
  verificationError?: Error;
  readyError?: Error;
  pushErrors?: Array<Error | undefined>;
  createErrors?: Array<Error | undefined>;
  validationErrors?: Array<Error | undefined>;
  contexts?: IssueExecutionContext[];
  deferVerification?: boolean;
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
  const implementationResults = [...(options.implementationResults ?? [])];
  const activities: Array<{ type: string; body?: string }> = [];
  let evidenceAtPush: string | null | undefined;
  const linearStateIds: string[] = [];
  const listedPullRequests: unknown[][] = [];
  const verificationInputs: RunOmpVerificationInput[] = [];
  const implementationVerificationCommands: string[][] = [];
  const implementationSessionIds: Array<string | undefined> = [];
  const readyPullRequests: number[] = [];
  const inspectedWorktrees: unknown[][] = [];
  const validatedWorktrees: unknown[][] = [];
  const lists = [...(options.pullRequestLists ?? [[], [pullRequest], [pullRequest]])];
  const contexts = options.contexts ?? [issue, issue];
  let contextIndex = 0;
  const createErrors = [...(options.createErrors ?? [])];
  const validationErrors = [...(options.validationErrors ?? [])];
  const pushErrors = [...(options.pushErrors ?? [])];
  let markVerificationStarted!: () => void;
  let finishVerification!: () => void;
  const verificationStarted = new Promise<void>((resolve) => {
    markVerificationStarted = resolve;
  });
  const verificationFinished = new Promise<void>((resolve) => {
    finishVerification = resolve;
  });
  let verificationSignal: AbortSignal | undefined;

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
      return contexts[Math.min(contextIndex++, contexts.length - 1)]!;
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
      implementationSessionIds.push(executionOptions.sessionId);
      implementationVerificationCommands.push([...executionOptions.verificationCommands]);
      await executionOptions.onSessionCreated?.({
        sessionId: "omp-session-id",
        sessionFile: "/sessions/omp-session-id.json",
      });
      return implementationResults.shift() ?? options.implementation ?? implemented();
    },
    async validateImplementedWorktree(...args) {
      calls.push("validate-implemented");
      validatedWorktrees.push(args);
      const error = validationErrors.shift();
      if (error) throw error;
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
      evidenceAtPush = underlying.getByIssueId(issue.id)?.lastError;
      const error = pushErrors.shift();
      if (error) throw error;
    },
    async listPullRequests(...args) {
      calls.push("list");
      listedPullRequests.push(args);
      return lists.shift() ?? [];
    },
    async createDraftPullRequest(input) {
      calls.push("create-draft");
      createdPullRequests.push(input);
      const error = createErrors.shift();
      if (error) throw error;
    },
    async runOmpVerification(input) {
      calls.push("verify");
      verificationSignal = input.signal;
      markVerificationStarted();
      if (options.verificationError) throw options.verificationError;
      if (options.deferVerification) {
        await Promise.race([
          verificationFinished,
          new Promise<never>((_, reject) => {
            input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true });
          }),
        ]);
      }
      verificationInputs.push(input);
      return options.verification ?? passed;
    },
    async markPullRequestReady(_repoRoot, number, implementationCommit) {
      calls.push("ready");
      assert.equal(implementationCommit, "implementation-sha");
      readyPullRequests.push(number);
      if (options.readyError) throw options.readyError;
    },
    async abortOmpSession() {
      calls.push("abort");
      return true;
    },
  });

  return {
    ...dispatcher,
    underlying,
    calls,
    get evidenceAtPush() {
      return evidenceAtPush;
    },
    activities,
    linearStateIds,
    createdPullRequests,
    listedPullRequests,
    verificationInputs,
    implementationSessionIds,
    implementationVerificationCommands,
    readyPullRequests,
    inspectedWorktrees,
    validatedWorktrees,
    verificationStarted,
    finishVerification,
    get verificationSignal() {
      return verificationSignal;
    },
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
  const validations = harness.calls.flatMap((call, callIndex) =>
    call === "validate-implemented" ? [callIndex] : []
  );
  assert.equal(validations.length, 2);
  assert.ok(validations[1]! < index(harness.calls, "push"));
  assert.ok(firstList < creation && creation < secondList && secondList < persisted);
  assert.ok(persisted < index(harness.calls, "verify"));
  assert.ok(index(harness.calls, "verify") < index(harness.calls, "inspect-worktree"));
  assert.ok(index(harness.calls, "inspect-worktree") < index(harness.calls, "ready"));
  assert.deepEqual(harness.listedPullRequests, [
    ["/repo", issue.branchName, "main"],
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
  assert.equal(JSON.parse(harness.evidenceAtPush ?? "").classification, "PR_PENDING");
  assert.equal(harness.verificationInputs.length, 1);
  const { signal, ...verificationInput } = harness.verificationInputs[0]!;
  assert.ok(signal instanceof AbortSignal);
  assert.deepEqual(verificationInput, {
    issue,
    worktreePath: "/worktrees/REM-8",
    baseBranch: "main",
    sessionDir: "/sessions",
    verificationCommands: ["bun test"],
    timeoutMs: 1_000,
  });
  assert.deepEqual(harness.inspectedWorktrees, [["/repo", "/worktrees/REM-8"]]);
  assert.deepEqual(harness.validatedWorktrees, [
    ["/repo", "/worktrees/REM-8", issue.branchName, "base-sha", "implementation-sha"],
    ["/repo", "/worktrees/REM-8", issue.branchName, "base-sha", "implementation-sha"],
  ]);
  assert.deepEqual(harness.linearStateIds, ["started-id"]);
});

for (const [name, pullRequestLists] of [
  ["multiple", [[pullRequest], [pullRequest, { ...pullRequest, number: 43, url: "https://github.com/example/repo/pull/43" }]]],
  ["mismatched", [[{ ...pullRequest, headRefName: "another-branch" }], [{ ...pullRequest, headRefName: "another-branch" }]]],
  ["closed", [[{ ...pullRequest, state: "CLOSED" }], [{ ...pullRequest, state: "CLOSED" }]]],
  ["merged", [[{ ...pullRequest, state: "MERGED", mergedAt: "2026-08-20T00:00:00Z" }], [{ ...pullRequest, state: "MERGED", mergedAt: "2026-08-20T00:00:00Z" }]]],
] as const) {
  test(`rejects ${name} pull request query results without verification or readying`, async () => {
    const harness = await createHarness({ pullRequestLists: pullRequestLists.map((list) => [...list]) });

    await harness.handleAgentSessionWebhook(payload);

    assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
    assert.equal(count(harness.calls, "create-draft"), name === "mismatched" ? 1 : 0);
    assert.equal(count(harness.calls, "verify"), 0);
    assert.equal(count(harness.calls, "ready"), 0);
  });
}

test("an already-ready matching PR still passes fresh verification without a second readiness mutation", async () => {
  const readyPr = { ...pullRequest, isDraft: false };
  const harness = await createHarness({ pullRequestLists: [[readyPr], [readyPr], [readyPr]] });

  await harness.handleAgentSessionWebhook(payload);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "pr_open");
  assert.equal(count(harness.calls, "create-draft"), 0);
  assert.equal(count(harness.calls, "verify"), 1);
  assert.equal(count(harness.calls, "inspect-worktree"), 1);
  assert.equal(count(harness.calls, "ready"), 0);
});

test("verification failure retains the draft and its number while returning execution to waiting", async () => {
  const harness = await createHarness({ verification: failed });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "waiting_for_agent");
  assert.equal(record?.prNumber, pullRequest.number);
  const evidence = JSON.parse(record?.lastError ?? "");
  assert.equal(evidence.classification, "PR_PENDING");
  assert.deepEqual(evidence.implementation, implemented());
  assert.deepEqual(evidence.verificationCommands, ["bun test"]);
  assert.deepEqual(evidence.verification, failed);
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
  test(`${name} exception after draft persistence records recoverable PR_PENDING evidence`, async () => {
    const harness = await createHarness(options);

    await harness.handleAgentSessionWebhook(payload);

    const record = harness.underlying.getByIssueId(issue.id);
    assert.equal(record?.state, "failed");
    assert.equal(record?.prNumber, pullRequest.number);
    assert.equal(count(harness.calls, failedCall), 1);
    assert.match(record?.lastError ?? "", new RegExp(message));
    const recovery = JSON.parse(record?.lastError ?? "");
    assert.equal(recovery.classification, "PR_PENDING");
    assert.deepEqual(recovery.implementation, implemented());
    assert.deepEqual(recovery.verificationCommands, ["bun test"]);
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

    assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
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

test("revalidates the exact implementation immediately before the initial push", async () => {
  const harness = await createHarness({
    validationErrors: [undefined, new Error("implementation moved before push")],
  });

  await harness.handleAgentSessionWebhook(payload);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
  assert.equal(count(harness.calls, "validate-implemented"), 2);
  assert.equal(count(harness.calls, "push"), 0);
  assert.equal(count(harness.calls, "verify"), 0);
});

test("a changed GitHub head after verification is never marked ready", async () => {
  const changedHead = { ...pullRequest, headRefOid: "new-commit" };
  const harness = await createHarness({
    pullRequestLists: [[], [pullRequest], [changedHead]],
  });

  await harness.handleAgentSessionWebhook(payload);

  const record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "failed");
  assert.match(record?.lastError ?? "", /head changed before ready/);
  assert.equal(count(harness.calls, "ready"), 0);
});

test("stopping a pr_open verification aborts its signal and prevents readiness", async () => {
  const harness = await createHarness({ deferVerification: true });
  const running = harness.handleAgentSessionWebhook(payload);
  await harness.verificationStarted;
  assert.equal(harness.verificationSignal?.aborted, false);

  await harness.handleAgentSessionWebhook(stopPayload);
  await running;

  assert.equal(harness.verificationSignal?.aborted, true);
  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "cancelled");
  assert.equal(count(harness.calls, "ready"), 0);
  assert.equal(count(harness.calls, "remove-worktree"), 1);
});

test("PR_PENDING recovery resumes GitHub work directly without rerunning implementation", async () => {
  const startedIssue: IssueExecutionContext = {
    ...issue,
    state: { id: "started-id", name: "In Progress", type: "started" },
  };
  const harness = await createHarness({
    pushErrors: [new Error("GitHub unavailable"), undefined],
    contexts: [issue, issue, startedIssue],
  });

  await harness.handleAgentSessionWebhook(payload);
  let record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "failed");
  assert.equal(JSON.parse(record?.lastError ?? "").classification, "PR_PENDING");
  assert.equal(count(harness.calls, "execute"), 1);

  await harness.handleAgentSessionWebhook(promptedPayload);

  record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "pr_open");
  assert.equal(count(harness.calls, "execute"), 1);
  assert.equal(count(harness.calls, "create-draft"), 1);
  assert.equal(count(harness.calls, "ready"), 1);
  assert.equal(count(harness.calls, "push"), 2);
  assert.equal(count(harness.calls, "validate-implemented"), 3);
  assert.deepEqual(
    harness.verificationInputs.map(({ verificationCommands }) => verificationCommands),
    [["bun test"]],
  );
});

test("PR_PENDING recovery revalidates before a second push and retains durable commands on failure", async () => {
  const startedIssue: IssueExecutionContext = {
    ...issue,
    state: { id: "started-id", name: "In Progress", type: "started" },
  };
  const harness = await createHarness({
    pushErrors: [new Error("GitHub unavailable")],
    validationErrors: [undefined, undefined, new Error("recovery HEAD moved")],
    contexts: [issue, issue, startedIssue],
  });
  await harness.handleAgentSessionWebhook(payload);

  await harness.handleAgentSessionWebhook(promptedPayload);

  const record = harness.underlying.getByIssueId(issue.id);
  const recovery = JSON.parse(record?.lastError ?? "");
  assert.equal(record?.state, "failed");
  assert.equal(count(harness.calls, "push"), 1);
  assert.equal(count(harness.calls, "validate-implemented"), 3);
  assert.deepEqual(recovery.implementation, implemented());
  assert.deepEqual(recovery.verificationCommands, ["bun test"]);
  assert.match(recovery.error, /recovery HEAD moved/);
});

test("resumePrPending continues durable implementation evidence without a webhook or implementation rerun", async () => {
  const startedIssue: IssueExecutionContext = {
    ...issue,
    state: { id: "started-id", name: "In Progress", type: "started" },
  };
  const harness = await createHarness({
    contexts: [startedIssue],
    pullRequestLists: [[pullRequest], [pullRequest], [pullRequest]],
  });
  harness.underlying.claimRun({
    linearIssueId: issue.id,
    linearSessionId: payload.agentSession.id,
    issueIdentifier: issue.identifier,
    repo: "https://github.com/example/repo",
    baseBranch: "main",
    worktree: "/worktrees/REM-8",
    branch: issue.branchName,
  });
  harness.underlying.transition(issue.id, ["queued"], "preflight", { baseSha: "base-sha" });
  harness.underlying.transition(issue.id, ["preflight"], "running");
  const pending = harness.underlying.transition(issue.id, ["running"], "pr_open", {
    prNumber: pullRequest.number,
    lastError: JSON.stringify({
      classification: "PR_PENDING",
      implementation: implemented(),
      summary: "Verification is pending.",
      verificationCommands: ["bun test"],
      evidence: [{ path: "linear:REM-8", line: 1, detail: "Durable PR recovery evidence." }],
    }),
  });

  await harness.resumePrPending(pending);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "pr_open");
  assert.equal(count(harness.calls, "execute"), 0);
  assert.equal(count(harness.calls, "push"), 1);
  assert.equal(count(harness.calls, "verify"), 1);
  assert.deepEqual(harness.verificationInputs[0]?.verificationCommands, ["bun test"]);
});

test("a stop after PR readiness cancels durable pr_open ownership without readying twice", async () => {
  const harness = await createHarness();
  await harness.handleAgentSessionWebhook(payload);
  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "pr_open");

  await harness.handleAgentSessionWebhook(stopPayload);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "cancelled");
  assert.equal(count(harness.calls, "ready"), 1);
  assert.equal(count(harness.calls, "remove-worktree"), 1);
});

test("recovery after draft creation does not create a second pull request", async () => {
  const startedIssue: IssueExecutionContext = {
    ...issue,
    state: { id: "started-id", name: "In Progress", type: "started" },
  };
  const harness = await createHarness({
    createErrors: [new Error("response lost after create")],
    pullRequestLists: [[], [pullRequest], [pullRequest], [pullRequest]],
    contexts: [issue, issue, startedIssue],
  });

  await harness.handleAgentSessionWebhook(payload);
  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
  assert.equal(count(harness.calls, "create-draft"), 1);

  await harness.handleAgentSessionWebhook(promptedPayload);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "pr_open");
  assert.equal(count(harness.calls, "execute"), 1);
  assert.equal(count(harness.calls, "create-draft"), 1);
  assert.equal(count(harness.calls, "ready"), 1);
});

test("recovery observes an already-ready PR and never calls readiness twice", async () => {
  const startedIssue: IssueExecutionContext = {
    ...issue,
    state: { id: "started-id", name: "In Progress", type: "started" },
  };
  const readyPr = { ...pullRequest, isDraft: false };
  const harness = await createHarness({
    readyError: new Error("response lost after ready"),
    pullRequestLists: [[], [pullRequest], [pullRequest], [readyPr], [readyPr], [readyPr]],
    contexts: [issue, issue, startedIssue],
  });

  await harness.handleAgentSessionWebhook(payload);
  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "failed");
  assert.equal(count(harness.calls, "ready"), 1);

  await harness.handleAgentSessionWebhook(promptedPayload);

  assert.equal(harness.underlying.getByIssueId(issue.id)?.state, "pr_open");
  assert.equal(count(harness.calls, "execute"), 1);
  assert.equal(count(harness.calls, "create-draft"), 1);
  assert.equal(count(harness.calls, "ready"), 1);
  assert.equal(count(harness.calls, "verify"), 2);
});

test("implementation failure recovery preserves canonical commands and the OMP session", async () => {
  const startedIssue: IssueExecutionContext = {
    ...issue,
    state: { id: "started-id", name: "In Progress", type: "started" },
  };
  const failure: OmpImplementationResult = {
    outcome: "FAILED",
    summary: "Implementation could not finish.",
    verification: [],
    changedFiles: [],
    commit: null,
    error: "The implementation dependency is unavailable.",
  };
  const harness = await createHarness({
    contexts: [issue, issue, startedIssue],
    implementationResults: [failure, implemented()],
  });

  await harness.handleAgentSessionWebhook(payload);

  let record = harness.underlying.getByIssueId(issue.id);
  const firstEvidence = JSON.parse(record?.lastError ?? "");
  assert.equal(record?.state, "failed");
  assert.equal(firstEvidence.classification, "IMPLEMENTATION_FAILED");
  assert.equal(firstEvidence.failureKind, "FAILED");
  assert.deepEqual(firstEvidence.result, failure);
  assert.equal(firstEvidence.phase, "implementation");
  assert.deepEqual(firstEvidence.verificationCommands, ["bun test"]);
  assert.equal(count(harness.calls, "push"), 0);
  const preflightCalls = count(harness.calls, "run-preflight");

  await harness.handleAgentSessionWebhook(promptedPayload);

  record = harness.underlying.getByIssueId(issue.id);
  assert.equal(record?.state, "pr_open");
  assert.equal(count(harness.calls, "run-preflight"), preflightCalls);
  assert.equal(count(harness.calls, "execute"), 2);
  assert.equal(count(harness.calls, "transition:failed->running"), 1);
  assert.deepEqual(harness.implementationSessionIds, [undefined, "omp-session-id"]);
  assert.deepEqual(harness.implementationVerificationCommands, [["bun test"], ["bun test"]]);
  assert.equal(record?.prNumber, pullRequest.number);
  assert.equal(count(harness.calls, "push"), 1);
  assert.equal(count(harness.calls, "ready"), 1);
});
