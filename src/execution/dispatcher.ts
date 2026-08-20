import path from "node:path";
import { performance } from "node:perf_hooks";
import { config } from "../config.js";
import {
  createDraftPullRequest,
  createIssueWorktree,
  fetchBase,
  inspectWorktree,
  listPullRequests,
  markPullRequestReady,
  pushStoredBranch,
  removeCleanWorktree,
  validateBranchName,
  validateImplementedWorktree,
  validateRepository,
  type RepositoryInfo,
} from "../git/repository.js";
import {
  createAgentActivity,
  getIssueExecutionContext,
  setIssueState,
  type IssueExecutionContext,
} from "../linear/api.js";
import {
  abortOmpSession,
  buildOmpFollowUpPrompt,
  MAX_LINEAR_BODY_CHARS,
  queueOmpFollowUp,
  runOmpImplementation,
  runOmpVerification,
  type OmpImplementationResult,
  type RunOmpImplementationOptions,
} from "../omp/runner.js";
import { formatElapsed } from "../progress.js";
import { openBridgeStore, type BridgeStore, type RunRecord } from "../state/store.js";
import {
  evaluateCheapIssueGates,
  runOmpPreflight,
  validateSpecificationPaths,
  type PreflightResult,
} from "./preflight.js";

type ActiveRun = {
  agentSessionId: string;
  lastStartedAtMs: number;
  pendingPayload?: AgentSessionWebhook;
  stopped: boolean;
};

export type AgentSessionWebhook = {
  action?: string;
  agentActivity?: {
    content?: {
      body?: string;
      type?: string;
    };
  };
  agentSession?: {
    id?: string;
    promptContext?: string;
    issue?: {
      id?: string;
      identifier?: string;
      title?: string;
      url?: string;
      description?: string | null;
    } | null;
  };
  promptContext?: string;
  guidance?: Array<{ body?: string; origin?: unknown }>;
};

type DispatcherDependencies = {
  store: BridgeStore;
  repoRoot: string;
  baseBranch: string;
  worktreeRoot: string;
  ompSessionDir: string;
  ompTimeoutMs: number;
  getIssueExecutionContext: typeof getIssueExecutionContext;
  setIssueState: typeof setIssueState;
  createAgentActivity: typeof createAgentActivity;
  validateRepository: typeof validateRepository;
  validateBranchName: typeof validateBranchName;
  fetchBase: typeof fetchBase;
  createIssueWorktree: typeof createIssueWorktree;
  removeCleanWorktree: typeof removeCleanWorktree;
  inspectWorktree?: typeof inspectWorktree;
  evaluateCheapIssueGates: typeof evaluateCheapIssueGates;
  validateSpecificationPaths: typeof validateSpecificationPaths;
  runOmpPreflight: typeof runOmpPreflight;
  executeReadyIssue(
    payload: AgentSessionWebhook,
    run: RunRecord,
    options: Pick<RunOmpImplementationOptions, "sessionId" | "onSessionCreated">,
  ): Promise<OmpImplementationResult>;
  validateImplementedWorktree: typeof validateImplementedWorktree;
  pushStoredBranch?: typeof pushStoredBranch;
  listPullRequests?: typeof listPullRequests;
  createDraftPullRequest?: typeof createDraftPullRequest;
  runOmpVerification?: typeof runOmpVerification;
  markPullRequestReady?: typeof markPullRequestReady;
  onImplemented?(
    record: RunRecord,
    result: OmpImplementationResult,
    issue: IssueExecutionContext,
  ): void | Promise<void>;
  abortOmpSession?: typeof abortOmpSession;
  buildOmpFollowUpPrompt?: typeof buildOmpFollowUpPrompt;
  queueOmpFollowUp?: typeof queueOmpFollowUp;
};
export type Dispatcher = {
  handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void>;
  resumePreflightRun(record: RunRecord): Promise<void>;
};


function issueLabel(payload: AgentSessionWebhook): string {
  const issue = payload.agentSession?.issue;
  return issue?.identifier ? `${issue.identifier}: ${issue.title ?? "Untitled"}` : "Linear agent session";
}

function isStopPayload(payload: AgentSessionWebhook): boolean {
  const action = payload.action?.toLowerCase();
  if (action && ["cancel", "canceled", "cancelled", "stop", "stopped", "abort", "aborted"].includes(action)) {
    return true;
  }

  const body = payload.agentActivity?.content?.body?.trim().toLowerCase();
  return body === "stop" || body === "stopped" || body === "cancel" || body === "cancelled" || body === "canceled";
}

function elapsedSince(startedAtMs?: number): number | undefined {
  if (startedAtMs === undefined) return undefined;
  return Math.max(0, Math.round(performance.now() - startedAtMs));
}


export function stopActivityBody(aborted: boolean, elapsedMs?: number): string {
  if (!aborted) return "Stop requested; no active OMP run was in progress.";
  return elapsedMs === undefined ? "Stopped by user." : `Stopped by user after ${formatElapsed(elapsedMs)}.`;
}

export function crashActivityBody(error: Error, elapsedMs?: number): string {
  const prefix = elapsedMs === undefined
    ? "OMP failed to start or run"
    : `OMP failed to start or run after ${formatElapsed(elapsedMs)}`;
  return `${prefix}: ${error.message}`;
}

function compactEvidence(value: unknown): string {
  return JSON.stringify(value);
}

function elicitationBody(
  result: Omit<PreflightResult, "classification"> & { classification: string },
): string {
  const evidence = result.evidence
    .map((item) => `- ${item.path}:${item.line} ${item.detail}`)
    .join("\n") || "- None";
  const specPaths = result.specPaths.map((specPath) => `- ${specPath}`).join("\n") || "- None";
  const assumptions = result.assumptions.map((assumption) => `- ${assumption}`).join("\n") || "- None";
  return [
    `${result.classification}: ${result.summary}`,
    `Evidence:\n${evidence}`,
    `Specification paths:\n${specPaths}`,
    `Assumptions:\n${assumptions}`,
  ].join("\n\n").slice(0, MAX_LINEAR_BODY_CHARS);
}

function preflightFinding(
  issue: IssueExecutionContext,
  classification: PreflightResult["classification"],
  summary: string,
  detail: string,
): PreflightResult {
  return {
    classification,
    summary,
    evidence: [{ path: `linear:${issue.identifier}`, line: 1, detail }],
    specPaths: [],
    assumptions: [],
  };
}

export function createDispatcher(dependencies: DispatcherDependencies): Dispatcher {
  const activeRuns = new Map<string, ActiveRun>();
  const resumingPreflights = new Set<string>();
  const abortSession = dependencies.abortOmpSession ?? abortOmpSession;
  const followUpPrompt = dependencies.buildOmpFollowUpPrompt ?? buildOmpFollowUpPrompt;
  const queueFollowUp = dependencies.queueOmpFollowUp ?? queueOmpFollowUp;
  const inspectStoredWorktree = dependencies.inspectWorktree ?? inspectWorktree;
  const pushBranch = dependencies.pushStoredBranch ?? pushStoredBranch;
  const queryPullRequests = dependencies.listPullRequests ?? listPullRequests;
  const createPullRequest = dependencies.createDraftPullRequest ?? createDraftPullRequest;
  const verifyPullRequest = dependencies.runOmpVerification ?? runOmpVerification;
  const readyPullRequest = dependencies.markPullRequestReady ?? markPullRequestReady;

  async function recordWaitingForAgent(
    issue: IssueExecutionContext,
    agentSessionId: string,
    expected: RunRecord["state"][],
    summary: string,
  ): Promise<void> {
    const result = {
      classification: "WAITING_FOR_AGENT",
      summary,
      evidence: [{ path: `linear:${issue.identifier}`, line: 1, detail: summary }],
      specPaths: [],
      assumptions: [],
    };
    dependencies.store.transition(issue.id, expected, "waiting_for_agent", {
      lastError: compactEvidence(result),
    });
    await dependencies.createAgentActivity(agentSessionId, {
      type: "elicitation",
      body: elicitationBody(result),
    });
  }

  async function blockRun(
    issue: IssueExecutionContext,
    agentSessionId: string,
    result: PreflightResult,
    worktreePath?: string,
  ): Promise<void> {
    dependencies.store.transition(issue.id, ["preflight"], "blocked", {
      lastError: compactEvidence(result),
    });
    try {
      await dependencies.createAgentActivity(agentSessionId, {
        type: "elicitation",
        body: elicitationBody(result),
      });
    } finally {
      if (worktreePath) {
        const cleanup = await dependencies.removeCleanWorktree(dependencies.repoRoot, worktreePath);
        if (!cleanup.removed) {
          dependencies.store.transition(issue.id, ["blocked"], "blocked", {
            lastError: compactEvidence({
              ...result,
              cleanup: cleanup.dirty ? "dirty_worktree_retained" : "worktree_retained",
            }),
          });
        }
      }
    }
  }

  async function reconcileExisting(
    issue: IssueExecutionContext,
    agentSessionId: string,
    run: RunRecord,
  ): Promise<void> {
    if (run.state === "preflight" && issue.state.type === "started") {
      await recordWaitingForAgent(
        issue,
        agentSessionId,
        ["preflight"],
        "Linear is already started while durable state is preflight; explicit continuation is required.",
      );
      return;
    }
    if (run.state === "running" && issue.state.name === "Ready" && issue.state.type === "unstarted") {
      const summary = "Inconsistent execution state: SQLite is running while Linear is still Ready.";
      dependencies.store.transition(issue.id, ["running"], "failed", {
        lastError: compactEvidence({
          classification: "INCONSISTENT_STATE",
          summary,
          evidence: [{ path: `linear:${issue.identifier}`, line: 1, detail: summary }],
          specPaths: [],
          assumptions: [],
        }),
      });
      await dependencies.createAgentActivity(agentSessionId, { type: "error", body: summary });
    }
  }
  async function validateRecoveredRun(
    issue: IssueExecutionContext,
    run: RunRecord,
  ): Promise<PreflightResult | undefined> {
    const details: string[] = [];
    let repository: RepositoryInfo | undefined;
    try {
      repository = await dependencies.validateRepository(dependencies.repoRoot);
    } catch (error) {
      details.push(`Configured repository is unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (run.issueIdentifier !== issue.identifier) {
      details.push(`Stored issue identifier ${run.issueIdentifier} does not match ${issue.identifier}`);
    }
    if (run.baseBranch !== dependencies.baseBranch) {
      details.push(`Stored base branch ${run.baseBranch} does not match ${dependencies.baseBranch}`);
    }
    if (!run.baseSha) details.push("Stored base SHA is missing");
    if (run.branch !== issue.branchName) {
      details.push(`Stored branch ${run.branch} does not match ${issue.branchName}`);
    }

    const expectedWorktree = path.resolve(dependencies.worktreeRoot, issue.identifier);
    const storedWorktree = path.resolve(run.worktree);
    if (storedWorktree !== expectedWorktree) {
      details.push(`Stored worktree ${storedWorktree} does not match ${expectedWorktree}`);
    }
    if (repository) {
      if (run.repo !== repository.remoteUrl) {
        details.push(`Stored repository ${run.repo} does not match ${repository.remoteUrl}`);
      }
      try {
        await dependencies.validateBranchName(repository.root, run.branch);
      } catch (error) {
        details.push(`Stored branch is invalid: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (storedWorktree === expectedWorktree) {
        try {
          const inspection = await inspectStoredWorktree(repository.root, run.worktree);
          if (inspection.path !== storedWorktree) {
            details.push(`Git resolved stored worktree to ${inspection.path}, expected ${storedWorktree}`);
          }
          if (inspection.branch !== run.branch) {
            details.push(`Worktree branch ${inspection.branch} does not match stored branch ${run.branch}`);
          }
          if (!inspection.locked) details.push("Stored worktree is not locked");
          const expectedLockReason = `Linear ${issue.identifier}`;
          if (inspection.lockReason !== expectedLockReason) {
            details.push(
              `Worktree lock reason ${inspection.lockReason ?? "missing"} does not match ${expectedLockReason}`,
            );
          }
        } catch (error) {
          details.push(`Stored worktree is unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    if (!details.length) return undefined;
    return {
      classification: "BLOCKED",
      summary: `Cannot safely recover ${issue.identifier} from preserved execution state.`,
      evidence: details.map((detail) => ({ path: `linear:${issue.identifier}`, line: 1, detail })),
      specPaths: [],
      assumptions: [],
    };
  }

  async function recordPreflightFailure(run: RunRecord, error: unknown): Promise<void> {
    const failure = error instanceof Error ? error : new Error(String(error));
    const current = dependencies.store.getByIssueId(run.linearIssueId);
    if (
      current?.linearSessionId === run.linearSessionId
      && (current.state === "queued" || current.state === "preflight")
    ) {
      dependencies.store.transition(run.linearIssueId, [current.state], "failed", {
        lastError: compactEvidence({
          classification: "FAILED",
          summary: failure.message,
          evidence: [],
          specPaths: [],
          assumptions: [],
        }),
      });
    }
    await dependencies.createAgentActivity(run.linearSessionId, {
      type: "error",
      body: `Preflight failed: ${failure.message}`,
    }).catch((activityError: Error) => {
      console.error("failed to create preflight error activity", { message: activityError.message });
    });
  }

  async function continuePreflight(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    initialRun: RunRecord,
    worktreePath?: string,
    reuseWorktree = false,
  ): Promise<void> {
    const agentSessionId = initialRun.linearSessionId;
    let run = initialRun;
    const gate = dependencies.evaluateCheapIssueGates(issue);

    if (issue.state.type === "started") {
      await recordWaitingForAgent(
        issue,
        agentSessionId,
        ["preflight"],
        "Linear is already started while durable state is preflight; explicit continuation is required.",
      );
      return;
    }
    if (!gate.ok) {
      await blockRun(issue, agentSessionId, gate.result, worktreePath);
      return;
    }

    if (!reuseWorktree) {
      const repository = await dependencies.validateRepository(dependencies.repoRoot);
      await dependencies.validateBranchName(repository.root, issue.branchName);
      let baseSha = run.baseSha;
      if (baseSha) {
        if (run.repo !== repository.remoteUrl) {
          throw new Error(`Stored repository ${run.repo} does not match ${repository.remoteUrl}`);
        }
        if (run.baseBranch !== dependencies.baseBranch) {
          throw new Error(`Stored base branch ${run.baseBranch} does not match ${dependencies.baseBranch}`);
        }
        if (run.branch !== issue.branchName) {
          throw new Error(`Stored branch ${run.branch} does not match ${issue.branchName}`);
        }
      } else {
        baseSha = await dependencies.fetchBase(repository.root, dependencies.baseBranch);
        run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
          repo: repository.remoteUrl,
          baseBranch: dependencies.baseBranch,
          baseSha,
          branch: issue.branchName,
        });
      }
      worktreePath = await dependencies.createIssueWorktree({
        repoRoot: repository.root,
        worktreeRoot: dependencies.worktreeRoot,
        issueIdentifier: issue.identifier,
        branch: issue.branchName,
        baseBranch: dependencies.baseBranch,
        baseSha,
      });
      run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
        worktree: worktreePath,
      });
    }
    if (!worktreePath) throw new Error("Preflight worktree is missing");

    const specPaths = await dependencies.validateSpecificationPaths(worktreePath, gate.task.specification);
    const preflight = await dependencies.runOmpPreflight({
      issue,
      worktreePath,
      specPaths,
      sessionDir: dependencies.ompSessionDir,
      timeoutMs: dependencies.ompTimeoutMs,
    });
    if (preflight.classification !== "READY") {
      await blockRun(issue, agentSessionId, preflight, worktreePath);
      return;
    }

    const finalIssue = await dependencies.getIssueExecutionContext(issue.identifier);
    if (finalIssue.state.type === "started") {
      await recordWaitingForAgent(
        finalIssue,
        agentSessionId,
        ["preflight"],
        "Linear became started before durable execution state advanced; explicit continuation is required.",
      );
      return;
    }
    const finalGate = dependencies.evaluateCheapIssueGates(finalIssue);
    if (!finalGate.ok) {
      await blockRun(finalIssue, agentSessionId, finalGate.result, worktreePath);
      return;
    }

    const startedStates = finalIssue.teamStates.filter((state) => state.type === "started");
    if (startedStates.length !== 1) {
      await blockRun(
        finalIssue,
        agentSessionId,
        preflightFinding(
          finalIssue,
          "BLOCKED",
          `Linear team must have exactly one started workflow state; found ${startedStates.length}.`,
          `Expected one state with type started; found ${startedStates.length}`,
        ),
        worktreePath,
      );
      return;
    }

    await dependencies.setIssueState(finalIssue.id, startedStates[0].id);
    try {
      run = dependencies.store.transition(finalIssue.id, ["preflight"], "running", { lastError: null });
    } catch (error) {
      const current = dependencies.store.getByIssueId(finalIssue.id);
      if (current?.state === "preflight") {
        await recordWaitingForAgent(
          finalIssue,
          agentSessionId,
          ["preflight"],
          "Linear was started, but durable state did not advance to running; explicit continuation is required.",
        );
        return;
      }
      console.error("SQLite running transition lost ownership after Linear started", {
        issueIdentifier: finalIssue.identifier,
        state: current?.state,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    await executeImplementation(payload, finalIssue, run);
  }

  async function resumePreflightRun(record: RunRecord): Promise<void> {
    if (record.state !== "queued" && record.state !== "preflight") return;
    if (resumingPreflights.has(record.linearIssueId)) return;
    resumingPreflights.add(record.linearIssueId);
    try {
      const current = dependencies.store.getByIssueId(record.linearIssueId);
      if (
        !current
        || current.linearSessionId !== record.linearSessionId
        || (current.state !== "queued" && current.state !== "preflight")
      ) return;

      const issue = await dependencies.getIssueExecutionContext(current.issueIdentifier);
      if (issue.id !== current.linearIssueId || issue.identifier !== current.issueIdentifier) {
        throw new Error(
          `Stored issue ${current.issueIdentifier} (${current.linearIssueId}) does not match `
          + `${issue.identifier} (${issue.id})`,
        );
      }

      let run = current;
      let worktreePath: string | undefined;
      let reuseWorktree = false;
      if (run.state === "queued") {
        run = dependencies.store.transition(run.linearIssueId, ["queued"], "preflight");
      } else if (run.baseSha) {
        const repository = await dependencies.validateRepository(dependencies.repoRoot);
        if (run.repo !== repository.remoteUrl) {
          throw new Error(`Stored repository ${run.repo} does not match ${repository.remoteUrl}`);
        }
        const expectedWorktree = path.resolve(dependencies.worktreeRoot, issue.identifier);
        if (path.resolve(run.worktree) !== expectedWorktree) {
          throw new Error(`Stored worktree ${run.worktree} does not match ${expectedWorktree}`);
        }
        let inspection: Awaited<ReturnType<typeof inspectWorktree>> | undefined;
        try {
          inspection = await inspectStoredWorktree(repository.root, run.worktree);
        } catch {
          inspection = undefined;
        }
        if (inspection) {
          if (inspection.path !== expectedWorktree) {
            throw new Error(`Git resolved stored worktree to ${inspection.path}, expected ${expectedWorktree}`);
          }
          if (inspection.branch !== run.branch) {
            throw new Error(`Worktree branch ${inspection.branch} does not match stored branch ${run.branch}`);
          }
          if (!inspection.clean) throw new Error(`Preflight worktree is dirty: ${inspection.path}`);
          if (!inspection.locked || inspection.lockReason !== `Linear ${issue.identifier}`) {
            throw new Error(`Preflight worktree lock does not match Linear ${issue.identifier}`);
          }
          worktreePath = run.worktree;
          reuseWorktree = true;
        }
      }

      await continuePreflight({
        action: "created",
        agentSession: {
          id: run.linearSessionId,
          issue: {
            id: issue.id,
            identifier: issue.identifier,
            title: issue.title,
            url: issue.url,
            description: issue.description,
          },
        },
      }, issue, run, worktreePath, reuseWorktree);
    } catch (error) {
      await recordPreflightFailure(record, error);
    } finally {
      resumingPreflights.delete(record.linearIssueId);
    }
  }

  async function queueActiveFollowUp(
    active: ActiveRun,
    payload: AgentSessionWebhook,
    activitySessionId: string,
  ): Promise<void> {
    if (await queueFollowUp(active.agentSessionId, followUpPrompt(payload))) {
      await dependencies.createAgentActivity(activitySessionId, {
        type: "thought",
        body: "OMP received your follow-up. It is queued in the active session.",
      });
      return;
    }
    active.pendingPayload = payload;
    await dependencies.createAgentActivity(activitySessionId, {
      type: "thought",
      body: "OMP received your follow-up. It will run after the current task finishes.",
    });
  }

  async function stopOwnedRun(active: ActiveRun | undefined, run: RunRecord): Promise<boolean> {
    if (active) {
      active.stopped = true;
      active.pendingPayload = undefined;
    }

    let aborted = false;
    let abortError: Error | undefined;
    try {
      aborted = await abortSession(active?.agentSessionId ?? run.linearSessionId);
    } catch (error) {
      abortError = error instanceof Error ? error : new Error(String(error));
    }

    const current = dependencies.store.getByIssueId(run.linearIssueId);
    if (
      current?.linearSessionId !== run.linearSessionId
      || (current.state !== "running" && current.state !== "waiting_for_agent")
    ) {
      return aborted;
    }

    const canCleanup = aborted || (!active && !abortError && current.state === "waiting_for_agent");
    const evidence = [{
      path: `linear:${run.issueIdentifier}`,
      line: 1,
      detail: abortError
        ? `Stop requested; OMP abort failed: ${abortError.message}`
        : canCleanup
          ? "Execution quiesced after its owning Agent Session requested a stop."
          : "OMP abort was not confirmed; the worktree was retained.",
    }];
    const cancellation = {
      classification: "CANCELLED",
      summary: "Stopped by user.",
      evidence,
      specPaths: [],
      assumptions: [],
    };
    const pendingCleanup = (detail: string) => ({
      classification: "CLEANUP_PENDING",
      summary: "Worktree cleanup is pending before cancelled.",
      evidence: [{ path: current.worktree, line: 1, detail }],
      targetState: "cancelled",
      terminalResult: cancellation,
    });
    if (!canCleanup) {
      dependencies.store.transition(
        run.linearIssueId,
        [current.state],
        current.state,
        {
          lastError: compactEvidence(pendingCleanup("OMP abort was not confirmed; cleanup is deferred")),
        },
      );
      return aborted;
    }
    const marked = dependencies.store.transition(
      run.linearIssueId,
      [current.state],
      current.state,
      {
        lastError: compactEvidence(pendingCleanup("durable cleanup marker recorded before terminal transition")),
      },
    );
    try {
      const cleanup = await dependencies.removeCleanWorktree(dependencies.repoRoot, marked.worktree);
      if (cleanup.removed) {
        dependencies.store.transition(run.linearIssueId, [marked.state], "cancelled", {
          lastError: null,
        });
      } else if (cleanup.dirty) {
        dependencies.store.transition(run.linearIssueId, [marked.state], "cancelled", {
          lastError: compactEvidence({
            ...cancellation,
            classification: "CLEANUP_RETAINED",
            cleanup: "dirty_worktree_retained",
            evidence: [...evidence, {
              path: marked.worktree,
              line: 1,
              detail: "Cancelled worktree is dirty and was retained.",
            }],
          }),
        });
      } else {
        dependencies.store.transition(run.linearIssueId, [marked.state], marked.state, {
          lastError: compactEvidence(pendingCleanup("worktree cleanup is still pending")),
        });
      }
    } catch (error) {
      const cleanupError = error instanceof Error ? error : new Error(String(error));
      dependencies.store.transition(run.linearIssueId, [marked.state], marked.state, {
        lastError: compactEvidence(pendingCleanup(`worktree cleanup failed: ${cleanupError.message}`)),
      });
    }
    return aborted;
  }

  async function handleImplementedPullRequest(
    run: RunRecord,
    result: OmpImplementationResult,
    issue: IssueExecutionContext,
  ): Promise<void> {
    const owned = dependencies.store.getByIssueId(run.linearIssueId);
    if (
      !owned
      || owned.state !== "running"
      || owned.linearSessionId !== run.linearSessionId
    ) return;

    await pushBranch(dependencies.repoRoot, owned.worktree, owned.branch);
    const existing = await queryPullRequests(
      dependencies.repoRoot,
      owned.branch,
      owned.baseBranch,
    );
    if (existing.length === 0) {
      await createPullRequest({
        repoRoot: dependencies.repoRoot,
        branch: owned.branch,
        baseBranch: owned.baseBranch,
        title: `${issue.identifier}: ${issue.title}`,
        body: issue.url,
      });
    }

    const pullRequests = (await queryPullRequests(
      dependencies.repoRoot,
      owned.branch,
      owned.baseBranch,
    )).filter((pullRequest) =>
      pullRequest.headRefName === owned.branch && pullRequest.baseRefName === owned.baseBranch
    );
    if (pullRequests.length !== 1) {
      throw new Error(
        `expected exactly one pull request for ${owned.branch} -> ${owned.baseBranch}; found ${pullRequests.length}`,
      );
    }
    const pullRequest = pullRequests[0]!;
    if (pullRequest.state !== "OPEN" || !pullRequest.isDraft) {
      throw new Error(
        `pull request #${pullRequest.number} is not an OPEN draft `
        + `(state=${pullRequest.state}, isDraft=${pullRequest.isDraft})`,
      );
    }
    try {
      dependencies.store.transition(owned.linearIssueId, ["running"], "pr_open", {
        prNumber: pullRequest.number,
        lastError: null,
      });
    } catch (error) {
      const current = dependencies.store.getByIssueId(owned.linearIssueId);
      if (current?.state === "pr_open" && current.prNumber === pullRequest.number) return;
      throw error;
    }

    try {
      const verification = await verifyPullRequest({
        issue,
        worktreePath: owned.worktree,
        baseBranch: owned.baseBranch,
        verificationCommands: result.verification.map(({ command }) => command),
        sessionDir: dependencies.ompSessionDir,
        timeoutMs: dependencies.ompTimeoutMs,
      });
      if (verification.classification === "FAIL") {
        dependencies.store.transition(owned.linearIssueId, ["pr_open"], "waiting_for_agent", {
          lastError: compactEvidence(verification),
        });
        await dependencies.createAgentActivity(owned.linearSessionId, {
          type: "elicitation",
          body: [
            verification.summary,
            ...verification.evidence.map(({ path: evidencePath, line, detail }) =>
              `${evidencePath}:${line} — ${detail}`
            ),
          ].join("\n").slice(0, MAX_LINEAR_BODY_CHARS),
        });
        return;
      }

      const current = dependencies.store.getByIssueId(owned.linearIssueId);
      if (current?.state !== "pr_open" || current.prNumber !== pullRequest.number) return;
      if (!current.baseSha) throw new Error("Stored base SHA is missing");
      if (!result.commit) throw new Error("IMPLEMENTED result is missing its commit");
      const inspection = await inspectStoredWorktree(dependencies.repoRoot, current.worktree);
      if (!inspection.clean) throw new Error(`verified worktree is dirty: ${inspection.path}`);
      if (inspection.branch !== current.branch) {
        throw new Error(
          `verified worktree branch mismatch: expected ${current.branch}, got ${inspection.branch || "(detached HEAD)"}`,
        );
      }
      if (inspection.head !== result.commit) {
        throw new Error(`verified worktree commit mismatch: expected ${result.commit}, got ${inspection.head}`);
      }
      if (inspection.head === current.baseSha) {
        throw new Error(`verified worktree did not advance base: HEAD is ${current.baseSha}`);
      }
      await readyPullRequest(dependencies.repoRoot, pullRequest.number);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const recovery = {
        classification: "PR_RECOVERY_REQUIRED",
        summary: `Draft PR #${pullRequest.number} requires explicit continuation: ${failure.message}`,
        evidence: [{
          path: `github:pr/${pullRequest.number}`,
          line: 1,
          detail: failure.message,
        }],
        specPaths: [],
        assumptions: [],
      };
      const current = dependencies.store.getByIssueId(owned.linearIssueId);
      if (current?.state === "pr_open" && current.prNumber === pullRequest.number) {
        dependencies.store.transition(owned.linearIssueId, ["pr_open"], "waiting_for_agent", {
          lastError: compactEvidence(recovery),
        });
        await dependencies.createAgentActivity(owned.linearSessionId, {
          type: "elicitation",
          body: elicitationBody(recovery),
        });
      }
    }
  }

  async function failImplementation(
    run: RunRecord,
    result: OmpImplementationResult,
    classification: string,
    detail: string,
  ): Promise<void> {
    dependencies.store.transition(run.linearIssueId, ["running"], "failed", {
      lastError: compactEvidence({ classification, detail, result }),
    });
    await dependencies.createAgentActivity(run.linearSessionId, {
      type: "error",
      body: detail.slice(0, MAX_LINEAR_BODY_CHARS),
    });
  }

  async function handleImplementationResult(
    run: RunRecord,
    result: OmpImplementationResult,
    issue: IssueExecutionContext,
  ): Promise<void> {
    const current = dependencies.store.getByIssueId(run.linearIssueId);
    if (
      !current
      || current.state !== "running"
      || current.linearSessionId !== run.linearSessionId
    ) return;

    if (result.outcome === "WAITING_FOR_AGENT") {
      dependencies.store.transition(run.linearIssueId, ["running"], "waiting_for_agent", {
        lastError: compactEvidence(result),
      });
      await dependencies.createAgentActivity(run.linearSessionId, {
        type: "elicitation",
        body: [result.summary, result.error].filter(Boolean).join("\n\n").slice(0, MAX_LINEAR_BODY_CHARS),
      });
      return;
    }

    if (result.outcome === "FAILED") {
      await failImplementation(
        current,
        result,
        "FAILED",
        [result.summary, result.error].filter(Boolean).join("\n\n").slice(0, MAX_LINEAR_BODY_CHARS),
      );
      return;
    }

    const failedVerification = result.verification.find((verification) => verification.exitCode !== 0);
    if (result.verification.length === 0 || failedVerification) {
      const detail = failedVerification
        ? `Verification failed: ${failedVerification.command} exited ${failedVerification.exitCode}. ${failedVerification.summary}`
        : "Verification failed: IMPLEMENTED returned no verification evidence.";
      await failImplementation(current, result, "FAILED_VERIFICATION", detail);
      return;
    }

    try {
      if (!current.baseSha) throw new Error("Stored base SHA is missing");
      if (!result.commit) throw new Error("IMPLEMENTED result is missing its commit");
      await dependencies.validateImplementedWorktree(
        dependencies.repoRoot,
        current.worktree,
        current.branch,
        current.baseSha,
        result.commit,
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await failImplementation(current, result, "INVALID_IMPLEMENTATION", detail);
      return;
    }

    const validated = dependencies.store.getByIssueId(run.linearIssueId);
    if (
      !validated
      || validated.state !== "running"
      || validated.linearSessionId !== run.linearSessionId
    ) return;
    await (dependencies.onImplemented ?? handleImplementedPullRequest)(validated, result, issue);
  }


  async function executeImplementation(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    run: RunRecord,
  ): Promise<void> {
    const agentSessionId = run.linearSessionId;
    const active: ActiveRun = {
      agentSessionId,
      lastStartedAtMs: performance.now(),
      stopped: false,
    };
    activeRuns.set(issue.id, active);

    try {
      let nextPayload: AgentSessionWebhook | undefined = payload;
      while (nextPayload && !active.stopped) {
        active.pendingPayload = undefined;
        let current = dependencies.store.getByIssueId(issue.id);
        const deliverySessionId = nextPayload.agentSession?.id;
        if (!current || !deliverySessionId || current.linearSessionId !== deliverySessionId) {
          if (deliverySessionId) {
            await dependencies.createAgentActivity(deliverySessionId, {
              type: "error",
              body: `${issue.identifier} durable execution ownership changed; no follow-up run was started.`,
            });
          }
          break;
        }
        if (nextPayload.action === "prompted" && current.state === "waiting_for_agent") {
          const waitingError = current.lastError;
          current = dependencies.store.transition(issue.id, ["waiting_for_agent"], "running", { lastError: null });
          if (current.linearSessionId !== deliverySessionId) {
            dependencies.store.transition(issue.id, ["running"], "waiting_for_agent", {
              lastError: waitingError,
            });
            await dependencies.createAgentActivity(deliverySessionId, {
              type: "thought",
              body: `${issue.identifier} recovery ownership changed; no follow-up run was started.`,
            });
            break;
          }
        }
        if (current.state !== "running") {
          await dependencies.createAgentActivity(deliverySessionId, {
            type: "thought",
            body: `${issue.identifier} is now in state ${current.state}; no follow-up run was started.`,
          });
          break;
        }
        const result = await dependencies.executeReadyIssue(nextPayload, current, {
          sessionId: current.ompSessionId ?? undefined,
          onSessionCreated: ({ sessionId }) => {
            dependencies.store.transition(issue.id, ["running"], "running", {
              ompSessionId: sessionId,
            });
          },
        });
        if (!active.stopped) await handleImplementationResult(current, result, issue);
        nextPayload = active.pendingPayload;
      }
    } catch (error) {
      if (active.stopped) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      const current = dependencies.store.getByIssueId(issue.id);
      if (current?.state === "running") {
        dependencies.store.transition(issue.id, ["running"], "failed", {
          lastError: compactEvidence({
            classification: "FAILED",
            summary: failure.message,
            evidence: [],
            specPaths: [],
            assumptions: [],
          }),
        });
      }
      await dependencies.createAgentActivity(current?.linearSessionId ?? agentSessionId, {
        type: "error",
        body: crashActivityBody(failure, elapsedSince(active.lastStartedAtMs)),
      }).catch((activityError: Error) => {
        console.error("failed to create OMP crash activity", { message: activityError.message });
      });
    } finally {
      if (activeRuns.get(issue.id) === active) activeRuns.delete(issue.id);
    }
  }

  async function handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void> {
    const agentSessionId = payload.agentSession?.id;
    if (!agentSessionId) {
      console.warn("agent session webhook missing agentSession.id");
      return;
    }

    const ownedRun = dependencies.store.getBySessionId(agentSessionId);
    const active = ownedRun ? activeRuns.get(ownedRun.linearIssueId) : undefined;

    if (isStopPayload(payload)) {
      const aborted = ownedRun
        ? await stopOwnedRun(active, ownedRun)
        : await abortSession(agentSessionId);
      await dependencies.createAgentActivity(agentSessionId, {
        type: "error",
        body: stopActivityBody(aborted, elapsedSince(active?.lastStartedAtMs)),
      });
      return;
    }

    if (payload.action === "prompted" && active) {
      await queueActiveFollowUp(active, payload, agentSessionId);
      return;
    }

    if (payload.action !== "created" && payload.action !== "prompted") return;
    const issueIdentifier = payload.agentSession?.issue?.identifier;
    if (!issueIdentifier) {
      await dependencies.createAgentActivity(agentSessionId, {
        type: "error",
        body: "Agent Session webhook is missing an attached Linear issue identifier.",
      });
      return;
    }

    const issue = await dependencies.getIssueExecutionContext(issueIdentifier);
    const claim = dependencies.store.claimRun({
      linearIssueId: issue.id,
      linearSessionId: agentSessionId,
      issueIdentifier: issue.identifier,
      repo: dependencies.repoRoot,
      baseBranch: dependencies.baseBranch,
      worktree: path.resolve(dependencies.worktreeRoot, issue.identifier),
      branch: issue.branchName,
      recover: payload.action === "prompted",
    });

    if (claim.conflict) {
      await dependencies.createAgentActivity(agentSessionId, {
        type: "thought",
        body: `${issue.identifier} is already owned by another Agent Session in state ${claim.record.state}.`,
      });
      return;
    }
    const recoveredActive = activeRuns.get(issue.id);
    if (payload.action === "prompted" && recoveredActive) {
      await queueActiveFollowUp(recoveredActive, payload, agentSessionId);
      return;
    }

    let run = claim.record;
    let worktreePath: string | undefined;
    let reuseWorktree = false;
    try {
      if (payload.action === "prompted" && run.state === "waiting_for_agent") {
        const recoveryFailure = issue.state.type === "started"
          ? await validateRecoveredRun(issue, run)
          : preflightFinding(
            issue,
            "BLOCKED",
            `Cannot resume ${issue.identifier} while Linear is ${issue.state.name}.`,
            `Expected a started Linear state; found ${issue.state.name} (${issue.state.type})`,
          );
        const recoveryOwner = dependencies.store.getByIssueId(issue.id);
        if (
          !recoveryOwner
          || recoveryOwner.linearSessionId !== agentSessionId
          || recoveryOwner.state !== "waiting_for_agent"
        ) {
          const resumedActive = activeRuns.get(issue.id);
          if (resumedActive) {
            await queueActiveFollowUp(resumedActive, payload, agentSessionId);
          } else {
            await dependencies.createAgentActivity(agentSessionId, {
              type: "thought",
              body: `${issue.identifier} recovery ownership changed before execution could resume.`,
            });
          }
          return;
        }
        if (recoveryFailure) {
          dependencies.store.transition(issue.id, ["waiting_for_agent"], "failed", {
            lastError: compactEvidence(recoveryFailure),
          });
          await dependencies.createAgentActivity(agentSessionId, {
            type: "error",
            body: elicitationBody(recoveryFailure),
          });
          return;
        }
        const waitingError = recoveryOwner.lastError;
        run = dependencies.store.transition(issue.id, ["waiting_for_agent"], "running", { lastError: null });
        if (run.linearSessionId !== agentSessionId) {
          dependencies.store.transition(issue.id, ["running"], "waiting_for_agent", {
            lastError: waitingError,
          });
          await dependencies.createAgentActivity(agentSessionId, {
            type: "thought",
            body: `${issue.identifier} recovery ownership changed before execution could resume.`,
          });
          return;
        }
        await executeImplementation(payload, issue, run);
        return;
      }

      if (payload.action === "prompted" && (run.state === "blocked" || run.state === "failed")) {
        const recoveryFailure = await validateRecoveredRun(issue, run);
        const recoveryOwner = dependencies.store.getByIssueId(issue.id);
        if (
          !recoveryOwner
          || recoveryOwner.linearSessionId !== agentSessionId
          || recoveryOwner.state !== run.state
        ) {
          await dependencies.createAgentActivity(agentSessionId, {
            type: "thought",
            body: `${issue.identifier} recovery ownership changed before execution could resume.`,
          });
          return;
        }
        run = recoveryOwner;
        if (recoveryFailure) {
          dependencies.store.transition(issue.id, [run.state], "failed", {
            lastError: compactEvidence(recoveryFailure),
          });
          await dependencies.createAgentActivity(agentSessionId, {
            type: "error",
            body: elicitationBody(recoveryFailure),
          });
          return;
        }
        const recoveredState = run.state;
        const recoveryError = run.lastError;
        try {
          run = dependencies.store.transition(issue.id, [recoveredState], "preflight", { lastError: null });
        } catch (error) {
          const current = dependencies.store.getByIssueId(issue.id);
          if (current && current.state !== recoveredState) {
            await dependencies.createAgentActivity(agentSessionId, {
              type: "thought",
              body: `${issue.identifier} recovery is already continuing in state ${current.state}.`,
            });
            return;
          }
          throw error;
        }
        if (run.linearSessionId !== agentSessionId) {
          dependencies.store.transition(issue.id, ["preflight"], recoveredState, {
            lastError: recoveryError,
          });
          await dependencies.createAgentActivity(agentSessionId, {
            type: "thought",
            body: `${issue.identifier} recovery ownership changed before preflight could resume.`,
          });
          return;
        }
        worktreePath = run.worktree;
        reuseWorktree = true;
      } else {
        if (!claim.claimed) {
          await reconcileExisting(issue, agentSessionId, run);
          return;
        }
        run = dependencies.store.transition(issue.id, ["queued"], "preflight");
      }

      await continuePreflight(payload, issue, run, worktreePath, reuseWorktree);
    } catch (error) {
      await recordPreflightFailure(run, error);
    }
  }

  return { handleAgentSessionWebhook, resumePreflightRun };
}

async function executeProductionIssue(
  payload: AgentSessionWebhook,
  run: RunRecord,
  options: Pick<RunOmpImplementationOptions, "sessionId" | "onSessionCreated">,
): Promise<OmpImplementationResult> {
  const agentSessionId = run.linearSessionId;
  console.log("OMP run started", { agentSessionId, issueId: run.linearIssueId });
  await createAgentActivity(agentSessionId, {
    type: "thought",
    body: `OMP received ${issueLabel(payload)} and started working.`,
  }).catch((error: Error) => {
    console.error("failed to create start activity", { agentSessionId, message: error.message });
  });

  const result = await runOmpImplementation(payload, run.worktree, options);
  console.log("OMP run finished", {
    agentSessionId,
    outcome: result.outcome,
    commit: result.commit,
  });
  return result;
}

let productionDispatcher: Dispatcher | undefined;

function getProductionDispatcher(): Dispatcher {
  if (productionDispatcher) return productionDispatcher;
  productionDispatcher = createDispatcher({
    store: openBridgeStore(config.BRIDGE_DB_PATH),
    repoRoot: config.REPO_ROOT,
    baseBranch: config.BASE_BRANCH,
    worktreeRoot: config.WORKTREE_ROOT,
    ompSessionDir: config.OMP_SESSION_DIR,
    ompTimeoutMs: config.OMP_TIMEOUT_MS,
    getIssueExecutionContext,
    setIssueState,
    createAgentActivity,
    validateRepository,
    validateBranchName,
    fetchBase,
    createIssueWorktree,
    removeCleanWorktree,
    evaluateCheapIssueGates,
    validateSpecificationPaths,
    runOmpPreflight,
    validateImplementedWorktree,
    executeReadyIssue: executeProductionIssue,
  });
  return productionDispatcher;
}

export async function resumePreflightRun(record: RunRecord): Promise<void> {
  await getProductionDispatcher().resumePreflightRun(record);
}

export async function handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void> {
  await getProductionDispatcher().handleAgentSessionWebhook(payload);
}
