import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { config } from "../config.js";
import { resumePreflightRun } from "../execution/dispatcher.js";
import {
  getPullRequest,
  inspectWorktree,
  removeCleanWorktree,
  type PullRequest,
} from "../git/repository.js";
import { openBridgeStore, type BridgeStore, type RunRecord } from "../state/store.js";
import { createAgentActivity, getIssueExecutionContext, type IssueExecutionContext } from "./api.js";

export type IssueWebhookPayload = {
  action?: string;
  data?: {
    id?: string;
    identifier?: string;
    state?: { id?: string; name?: string; type?: string };
  };
};

export type LifecycleDependencies = {
  store: BridgeStore;
  repoRoot: string;
  ompSessionDir: string;
  getIssueExecutionContext: typeof getIssueExecutionContext;
  getPullRequest: typeof getPullRequest;
  inspectWorktree: typeof inspectWorktree;
  removeCleanWorktree: typeof removeCleanWorktree;
  resolveOmpSession(
    sessionId: string,
    worktree: string,
    sessionDir: string,
  ): Promise<string>;
  createAgentActivity: typeof createAgentActivity;
  resumePreflightRun(run: RunRecord): Promise<void>;
};

export type Lifecycle = {
  handleIssueWebhook(payload: IssueWebhookPayload): Promise<void>;
  reconcileStartup(): Promise<void>;
};

type Evidence = { path: string; line: number; detail: string };
type RecoveryResult = {
  classification: string;
  summary: string;
  evidence: Evidence[];
};
type TerminalState = "cancelled" | "completed";
type CleanupPending = RecoveryResult & {
  classification: "CLEANUP_PENDING";
  targetState: TerminalState;
  terminalResult: RecoveryResult;
};

class ArtifactError extends Error {
  constructor(readonly evidence: Evidence[]) {
    super(evidence.map(({ detail }) => detail).join("; "));
    this.name = "ArtifactError";
  }
}

const compact = (value: unknown): string => JSON.stringify(value);
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const prState = (pr: PullRequest): string => pr.state.toUpperCase();
const isMerged = (pr: PullRequest): boolean => pr.mergedAt != null || prState(pr) === "MERGED";
const isOpen = (pr: PullRequest): boolean => prState(pr) === "OPEN";
const isClosedUnmerged = (pr: PullRequest): boolean => prState(pr) === "CLOSED" && !isMerged(pr);
const isCanceled = (issue: IssueExecutionContext): boolean => issue.state.type === "canceled";
const isCompleted = (issue: IssueExecutionContext): boolean => issue.state.type === "completed";
const isReview = (issue: IssueExecutionContext): boolean =>
  issue.state.type === "started" && /(^|\s)review($|\s)/i.test(issue.state.name);
const isInProgress = (issue: IssueExecutionContext): boolean =>
  issue.state.type === "started" && /^in progress$/i.test(issue.state.name.trim());

function result(classification: string, summary: string, evidence: Evidence[]): RecoveryResult {
  return { classification, summary, evidence };
}

const isWithin = (parent: string, child: string): boolean => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};

async function resolveStoredOmpSession(
  sessionId: string,
  worktree: string,
  sessionDir: string,
): Promise<string> {
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const resolvedSessionDir = await realpath(sessionDir);
  const resolvedWorktree = await realpath(worktree);
  const matches = (await SessionManager.list(resolvedWorktree, resolvedSessionDir))
    .filter((session) => session.id === sessionId);
  if (matches.length === 0) throw new Error("Persisted OMP session id was not found");
  if (matches.length !== 1) throw new Error("Persisted OMP session id is ambiguous");

  const match = matches[0]!;
  const sessionFile = await realpath(match.path);
  if (!isWithin(resolvedSessionDir, sessionFile)) {
    throw new Error("Persisted OMP session file is outside OMP_SESSION_DIR");
  }
  if (!(await stat(sessionFile)).isFile()) throw new Error("Persisted OMP session path is not a file");
  if (!match.cwd || await realpath(match.cwd) !== resolvedWorktree) {
    throw new Error("Persisted OMP session belongs to a different worktree");
  }

  const manager = await SessionManager.open(sessionFile, resolvedSessionDir, undefined, {
    initialCwd: resolvedWorktree,
    suppressBreadcrumb: true,
  });
  try {
    if (await realpath(manager.getCwd()) !== resolvedWorktree) {
      throw new Error("Persisted OMP session belongs to a different worktree");
    }
  } finally {
    await manager.close();
  }
  return sessionFile;
}

export function createLifecycle(dependencies: LifecycleDependencies): Lifecycle {
  async function inspectArtifacts(
    run: RunRecord,
    options: { requireWorktree?: boolean; requireOmpSession?: boolean; requirePr?: boolean } = {},
  ): Promise<PullRequest | undefined> {
    const evidence: Evidence[] = [];
    const shouldInspectWorktree = options.requireWorktree || run.baseSha !== null;

    if (options.requireOmpSession) {
      if (!run.ompSessionId) {
        evidence.push({
          path: `bridge:${run.linearIssueId}`,
          line: 1,
          detail: "stored OMP session identifier is missing",
        });
      } else {
        try {
          await dependencies.resolveOmpSession(
            run.ompSessionId,
            run.worktree,
            dependencies.ompSessionDir,
          );
        } catch (error) {
          evidence.push({
            path: `omp:${run.ompSessionId}`,
            line: 1,
            detail: `stored OMP session is not reopenable: ${message(error)}`,
          });
        }
      }
    }

    if (shouldInspectWorktree) {
      try {
        const worktree = await dependencies.inspectWorktree(dependencies.repoRoot, run.worktree);
        if (worktree.path !== run.worktree) {
          evidence.push({
            path: run.worktree,
            line: 1,
            detail: `worktree path mismatch: expected ${run.worktree}, found ${worktree.path}`,
          });
        }
        if (worktree.branch !== run.branch) {
          evidence.push({
            path: run.worktree,
            line: 1,
            detail: `worktree branch mismatch: expected ${run.branch}, found ${worktree.branch || "(detached)"}`,
          });
        }
        const expectedReason = `Linear ${run.issueIdentifier}`;
        if (!worktree.locked || worktree.lockReason !== expectedReason) {
          evidence.push({
            path: run.worktree,
            line: 1,
            detail: `worktree lock mismatch: expected ${expectedReason}, found ${worktree.locked ? worktree.lockReason ?? "(empty)" : "unlocked"}`,
          });
        }
      } catch (error) {
        evidence.push({
          path: run.worktree || `bridge:${run.linearIssueId}`,
          line: 1,
          detail: `worktree inspection failed: ${message(error)}`,
        });
      }
    }

    let pullRequest: PullRequest | undefined;
    if (options.requirePr || run.prNumber !== null) {
      if (run.prNumber === null) {
        evidence.push({
          path: `bridge:${run.linearIssueId}`,
          line: 1,
          detail: "stored pull request number is missing",
        });
      } else {
        try {
          pullRequest = await dependencies.getPullRequest(dependencies.repoRoot, run.prNumber);
          if (pullRequest.number !== run.prNumber) {
            evidence.push({
              path: `github:pr/${run.prNumber}`,
              line: 1,
              detail: `pull request number mismatch: expected ${run.prNumber}, found ${pullRequest.number}`,
            });
          }
          if (pullRequest.headRefName !== run.branch) {
            evidence.push({
              path: `github:pr/${run.prNumber}`,
              line: 1,
              detail: `pull request head mismatch: expected ${run.branch}, found ${pullRequest.headRefName}`,
            });
          }
          if (pullRequest.baseRefName !== run.baseBranch) {
            evidence.push({
              path: `github:pr/${run.prNumber}`,
              line: 1,
              detail: `pull request base mismatch: expected ${run.baseBranch}, found ${pullRequest.baseRefName}`,
            });
          }
        } catch (error) {
          evidence.push({
            path: `github:pr/${run.prNumber}`,
            line: 1,
            detail: `pull request inspection failed: ${message(error)}`,
          });
        }
      }
    }

    if (evidence.length > 0) throw new ArtifactError(evidence);
    return pullRequest;
  }

  function markFailed(run: RunRecord, summary: string, evidence: Evidence[]): void {
    dependencies.store.transition(run.linearIssueId, [run.state], "failed", {
      lastError: compact(result("RECONCILIATION_FAILED", summary, evidence)),
    });
  }

  function parseCleanupPending(run: RunRecord): CleanupPending | undefined {
    if (!run.lastError) return undefined;
    try {
      const value = JSON.parse(run.lastError) as Partial<CleanupPending>;
      if (
        value.classification === "CLEANUP_PENDING"
        && (value.targetState === "cancelled" || value.targetState === "completed")
        && value.terminalResult
        && typeof value.terminalResult.summary === "string"
        && Array.isArray(value.terminalResult.evidence)
      ) {
        return value as CleanupPending;
      }
    } catch {
      // Non-cleanup recovery evidence is intentionally ignored.
    }
    return undefined;
  }

  async function requestContinuation(run: RunRecord, summary: string): Promise<void> {
    await dependencies.createAgentActivity(run.linearSessionId, {
      type: "elicitation",
      body: summary,
    });
  }

  async function loadIssue(run: RunRecord): Promise<IssueExecutionContext | undefined> {
    try {
      const issue = await dependencies.getIssueExecutionContext(run.issueIdentifier);
      const evidence: Evidence[] = [];
      if (issue.id !== run.linearIssueId) {
        evidence.push({
          path: `linear:${run.issueIdentifier}`,
          line: 1,
          detail: `Linear issue ID mismatch: expected ${run.linearIssueId}, found ${issue.id}`,
        });
      }
      if (issue.identifier !== run.issueIdentifier) {
        evidence.push({
          path: `linear:${run.issueIdentifier}`,
          line: 1,
          detail: `Linear issue identifier mismatch: expected ${run.issueIdentifier}, found ${issue.identifier}`,
        });
      }
      if (evidence.length > 0) markFailed(run, "Stored Linear issue metadata does not match Linear.", evidence);
      return evidence.length === 0 ? issue : undefined;
    } catch (error) {
      markFailed(run, "Linear issue could not be inspected during reconciliation.", [{
        path: `linear:${run.issueIdentifier}`,
        line: 1,
        detail: message(error),
      }]);
      return undefined;
    }
  }

  function pendingCleanup(
    targetState: TerminalState,
    terminalResult: RecoveryResult,
    evidence: Evidence[],
  ): CleanupPending {
    return {
      classification: "CLEANUP_PENDING",
      summary: `Worktree cleanup is pending before ${targetState}.`,
      evidence,
      targetState,
      terminalResult,
    };
  }

  function finishTerminal(run: RunRecord, pending: CleanupPending): void {
    dependencies.store.transition(run.linearIssueId, [run.state], pending.targetState, {
      lastError: pending.targetState === "completed" ? null : compact(pending.terminalResult),
    });
  }

  async function removedAfterInterruptedCleanup(run: RunRecord): Promise<boolean> {
    try {
      await dependencies.inspectWorktree(dependencies.repoRoot, run.worktree);
      return false;
    } catch {
      try {
        await stat(run.worktree);
        return false;
      } catch (error) {
        return error instanceof Error && "code" in error && error.code === "ENOENT";
      }
    }
  }

  async function retryTerminalCleanup(run: RunRecord, pending: CleanupPending): Promise<void> {
    if (run.baseSha === null) {
      finishTerminal(run, pending);
      return;
    }
    try {
      const cleanup = await dependencies.removeCleanWorktree(dependencies.repoRoot, run.worktree);
      if (cleanup.removed) {
        finishTerminal(run, pending);
      } else if (cleanup.dirty && pending.targetState === "cancelled") {
        dependencies.store.transition(run.linearIssueId, [run.state], "cancelled", {
          lastError: compact(result("CLEANUP_RETAINED", "Dirty cancellation worktree was retained.", [{
            path: run.worktree,
            line: 1,
            detail: "dirty worktree retained",
          }])),
        });
      } else {
        dependencies.store.transition(run.linearIssueId, [run.state], run.state, {
          lastError: compact(pendingCleanup(pending.targetState, pending.terminalResult, [{
            path: run.worktree,
            line: 1,
            detail: cleanup.dirty ? "dirty worktree retained; cleanup is still pending" : "worktree cleanup is still pending",
          }])),
        });
      }
    } catch (error) {
      if (await removedAfterInterruptedCleanup(run)) {
        finishTerminal(run, pending);
        return;
      }
      dependencies.store.transition(run.linearIssueId, [run.state], run.state, {
        lastError: compact(pendingCleanup(pending.targetState, pending.terminalResult, [{
          path: run.worktree,
          line: 1,
          detail: `worktree cleanup failed: ${message(error)}`,
        }])),
      });
    }
  }

  async function beginTerminal(
    run: RunRecord,
    targetState: TerminalState,
    terminalResult: RecoveryResult,
  ): Promise<void> {
    const pending = pendingCleanup(targetState, terminalResult, [{
      path: run.worktree || `bridge:${run.linearIssueId}`,
      line: 1,
      detail: "durable cleanup marker recorded before terminal transition",
    }]);
    const marked = dependencies.store.transition(run.linearIssueId, [run.state], run.state, {
      lastError: compact(pending),
    });
    await retryTerminalCleanup(marked, pending);
  }

  async function cancel(run: RunRecord): Promise<void> {
    try {
      await inspectArtifacts(run, { requireWorktree: run.baseSha !== null });
    } catch (error) {
      const evidence = error instanceof ArtifactError ? error.evidence : [{ path: run.worktree, line: 1, detail: message(error) }];
      markFailed(run, "Cancellation metadata validation failed.", evidence);
      return;
    }
    const cancellation = result("CANCELLED", "Linear issue was canceled; execution stopped.", [{
      path: `linear:${run.issueIdentifier}`,
      line: 1,
      detail: "Linear workflow state is canceled",
    }]);
    await beginTerminal(run, "cancelled", cancellation);
  }

  async function reconcilePullRequest(run: RunRecord, issue: IssueExecutionContext): Promise<void> {
    let pullRequest: PullRequest;
    try {
      pullRequest = (await inspectArtifacts(run, {
        requireWorktree: true,
        requireOmpSession: true,
        requirePr: true,
      }))!;
    } catch (error) {
      const evidence = error instanceof ArtifactError ? error.evidence : [{ path: run.worktree, line: 1, detail: message(error) }];
      markFailed(run, "Stored execution artifacts do not match Git or GitHub.", evidence);
      return;
    }

    if (isCompleted(issue) && isMerged(pullRequest)) {
      await beginTerminal(run, "completed", result("COMPLETED", "GitHub merge and Linear completion were confirmed.", [{
        path: `github:pr/${pullRequest.number}`,
        line: 1,
        detail: "GitHub reports the pull request merged and Linear reports the issue completed",
      }]));
      return;
    }
    if (isClosedUnmerged(pullRequest) && isInProgress(issue)) {
      const recovery = result("PR_CLOSED_UNMERGED", "Pull request closed without merge; explicit continuation is required.", [{
        path: `github:pr/${pullRequest.number}`,
        line: 1,
        detail: "GitHub reports the pull request closed without merge while Linear remains In Progress",
      }]);
      const waiting = dependencies.store.transition(run.linearIssueId, [run.state], "waiting_for_agent", {
        lastError: compact(recovery),
      });
      await requestContinuation(waiting, recovery.summary);
      return;
    }
    if (run.state === "pr_open" && isOpen(pullRequest) && !pullRequest.isDraft && isReview(issue)) {
      dependencies.store.transition(run.linearIssueId, ["pr_open"], "review", { lastError: null });
    }
  }

  async function reconcileRun(run: RunRecord): Promise<void> {
    const cleanup = parseCleanupPending(run);
    if (cleanup) {
      await retryTerminalCleanup(run, cleanup);
      return;
    }

    if (run.state === "queued" || run.state === "preflight") {
      try {
        await dependencies.resumePreflightRun(run);
      } catch (error) {
        markFailed(run, "Interrupted preflight could not be resumed safely.", [{
          path: `bridge:${run.linearIssueId}`,
          line: 1,
          detail: message(error),
        }]);
      }
      return;
    }

    if (run.state === "running") {
      try {
        await inspectArtifacts(run, { requireWorktree: true, requireOmpSession: true });
      } catch (error) {
        const evidence = error instanceof ArtifactError ? error.evidence : [{ path: run.worktree, line: 1, detail: message(error) }];
        markFailed(run, "Interrupted execution artifacts are missing or inconsistent.", evidence);
        return;
      }
      const recovery = result("INTERRUPTED_EXECUTION", "Execution was interrupted; explicit continuation is required.", [{
        path: `bridge:${run.linearIssueId}`,
        line: 1,
        detail: "startup found a run still marked running and did not duplicate its OMP turn",
      }]);
      const waiting = dependencies.store.transition(run.linearIssueId, ["running"], "waiting_for_agent", {
        lastError: compact(recovery),
      });
      await requestContinuation(waiting, recovery.summary);
      return;
    }

    if (run.state === "waiting_for_agent") {
      try {
        await inspectArtifacts(run, {
          requireWorktree: true,
          requireOmpSession: true,
          requirePr: run.prNumber !== null,
        });
      } catch (error) {
        const evidence = error instanceof ArtifactError ? error.evidence : [{ path: run.worktree, line: 1, detail: message(error) }];
        markFailed(run, "Retained execution artifacts are missing or inconsistent.", evidence);
        return;
      }
      let summary = "Explicit continuation is required to resume this retained execution.";
      if (run.lastError) {
        try {
          const recovery = JSON.parse(run.lastError) as { summary?: unknown };
          if (typeof recovery.summary === "string" && recovery.summary.trim()) summary = recovery.summary;
        } catch {
          // Keep the safe generic continuation request for legacy evidence.
        }
      }
      await requestContinuation(run, summary);
      return;
    }

    const issue = await loadIssue(run);
    if (!issue) return;
    if (isCanceled(issue)) {
      await cancel(run);
      return;
    }
    await reconcilePullRequest(run, issue);
  }

  return {
    async handleIssueWebhook(payload: IssueWebhookPayload): Promise<void> {
      const run = payload.data?.id
        ? dependencies.store.getByIssueId(payload.data.id)
        : payload.data?.identifier
          ? dependencies.store.listNonTerminal().find((candidate) => candidate.issueIdentifier === payload.data?.identifier)
          : undefined;
      if (!run || !["queued", "preflight", "running", "waiting_for_agent", "pr_open", "review"].includes(run.state)) return;
      const cleanup = parseCleanupPending(run);
      if (cleanup) {
        await retryTerminalCleanup(run, cleanup);
        return;
      }
      const issue = await loadIssue(run);
      if (!issue) return;
      if (isCanceled(issue)) {
        await cancel(run);
      } else if (run.state === "pr_open" || run.state === "review") {
        await reconcilePullRequest(run, issue);
      }
    },

    async reconcileStartup(): Promise<void> {
      for (const run of dependencies.store.listNonTerminal()) await reconcileRun(run);
    },
  };
}

let productionLifecycle: Lifecycle | undefined;

function getProductionLifecycle(): Lifecycle {
  if (productionLifecycle) return productionLifecycle;
  productionLifecycle = createLifecycle({
    store: openBridgeStore(config.BRIDGE_DB_PATH),
    repoRoot: config.REPO_ROOT,
    ompSessionDir: config.OMP_SESSION_DIR,
    getIssueExecutionContext,
    getPullRequest,
    inspectWorktree,
    removeCleanWorktree,
    resolveOmpSession: resolveStoredOmpSession,
    createAgentActivity,
    resumePreflightRun,
  });
  return productionLifecycle;
}

export async function handleIssueWebhook(payload: IssueWebhookPayload): Promise<void> {
  await getProductionLifecycle().handleIssueWebhook(payload);
}

export async function reconcileStartup(): Promise<void> {
  await getProductionLifecycle().reconcileStartup();
}
