import { mkdir, realpath, stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { config } from "../config.js";
import { abortRunByIssue, resumePreflightRun, resumePrPending } from "../execution/dispatcher.js";
import {
  canonicalRepositoryUrl,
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
  abortRunByIssue: typeof abortRunByIssue;
  createAgentActivity: typeof createAgentActivity;
  resumePreflightRun(run: RunRecord): Promise<void>;
  resumePrPending: typeof resumePrPending;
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
  delivery?: "pending" | "claimed" | "delivered";
  claimId?: string;
  retryable?: RecoveryResult;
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

class RetryableArtifactError extends Error {
  constructor(readonly evidence: Evidence[]) {
    super(evidence.map(({ detail }) => detail).join("; "));
    this.name = "RetryableArtifactError";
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

function statusCode(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  for (const candidate of [value.status, value.statusCode, value.response?.status]) {
    if (typeof candidate === "number") return candidate;
  }
  return undefined;
}

function isRetryableExternalError(error: unknown): boolean {
  const text = message(error);
  const status = statusCode(error);
  if (status === 401 || status === 403 || status === 429 || (status !== undefined && status >= 500)) return true;
  return /(rate limit|too many requests|network|timed out|timeout|connection|socket|reset|econn|enotfound|etimedout|eai_again|dns|tls|fetch failed|unavailable|unauthori[sz]|forbidden|permission denied|authentication|credentials|token|logged in|login|server error|internal server|bad gateway|gateway timeout|\b(?:401|403|429|5\d\d)\b)/i.test(text);
}

function isPermanentPullRequestError(error: unknown): boolean {
  const text = message(error);
  if (isRetryableExternalError(error)) return false;
  const status = statusCode(error);
  if (status === 404) return true;
  return /(pull request.*(?:not found|does not exist)|(?:not found|does not exist).*pull request|could not resolve .*pull\s*request|no pull request|repository\s+mismatch|wrong repository|different repository|\b404\b|\bnot found\b)/i.test(text);
}

function isInvalidWorktreeError(error: unknown): boolean {
  return /(does not recognize worktree|worktree.*(?:not registered|unregistered|metadata|register)|not a (?:git )?worktree|top level mismatch)/i.test(message(error));
}

function repositoryFromPullRequestUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (parts.length < 3 || parts[2] !== "pull") return undefined;
    return canonicalRepositoryUrl(`${parsed.protocol}//${parsed.host}/${parts[0]}/${parts[1]}`);
  } catch {
    return undefined;
  }
}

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
    const retryableEvidence: Evidence[] = [];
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
        let missing = false;
        let exists = false;
        try {
          await stat(run.worktree);
          exists = true;
        } catch (statError) {
          missing = statError instanceof Error && "code" in statError && statError.code === "ENOENT";
          if (!missing && !isInvalidWorktreeError(error)) {
            retryableEvidence.push({
              path: run.worktree || `bridge:${run.linearIssueId}`,
              line: 1,
              detail: `worktree availability could not be confirmed: ${message(statError)}`,
            });
          }
        }
        const permanent = missing || exists || isInvalidWorktreeError(error);
        (permanent ? evidence : retryableEvidence).push({
          path: run.worktree || `bridge:${run.linearIssueId}`,
          line: 1,
          detail: missing ? "stored worktree does not exist" : `worktree inspection failed: ${message(error)}`,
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
          if (!pullRequest) {
            evidence.push({
              path: `github:pr/${run.prNumber}`,
              line: 1,
              detail: `stored pull request #${run.prNumber} was not found`,
            });
          } else {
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
            let expectedRepository: string | undefined;
            try {
              expectedRepository = canonicalRepositoryUrl(run.repo);
            } catch {
              // Invalid stored repository metadata is handled as permanent evidence below.
            }
            const actualRepository = repositoryFromPullRequestUrl(pullRequest.url);
            if (!expectedRepository || !actualRepository || expectedRepository !== actualRepository) {
              evidence.push({
                path: `github:pr/${run.prNumber}`,
                line: 1,
                detail: `pull request repository mismatch: expected ${expectedRepository ?? run.repo}, found ${actualRepository ?? pullRequest.url}`,
              });
            }
          }
        } catch (error) {
          const target = `github:pr/${run.prNumber}`;
          const detail = `GitHub pull request inspection failed: ${message(error)}`;
          (isPermanentPullRequestError(error) ? evidence : retryableEvidence).push({
            path: target,
            line: 1,
            detail,
          });
        }
      }
    }

    if (evidence.length > 0) throw new ArtifactError(evidence);
    if (retryableEvidence.length > 0) throw new RetryableArtifactError(retryableEvidence);
    return pullRequest;
  }

  function markFailed(run: RunRecord, summary: string, evidence: Evidence[]): void {
    dependencies.store.transition(run.linearIssueId, [run.state], "failed", {
      lastError: compact(result("RECONCILIATION_FAILED", summary, evidence)),
    });
  }

  function parseRecovery(run: RunRecord): RecoveryResult | undefined {
    if (!run.lastError) return undefined;
    try {
      const value = JSON.parse(run.lastError) as Partial<RecoveryResult> & {
        implementation?: { outcome?: unknown };
        verificationCommands?: unknown;
      };
      if (
        value.classification === "PR_PENDING"
        && typeof value.summary === "string"
        && value.implementation?.outcome === "IMPLEMENTED"
        && Array.isArray(value.verificationCommands)
        && value.verificationCommands.every((command) => typeof command === "string")
      ) {
        return { ...value, evidence: Array.isArray(value.evidence) ? value.evidence : [] } as RecoveryResult;
      }
      if (
        typeof value.classification === "string"
        && typeof value.summary === "string"
        && Array.isArray(value.evidence)
      ) return value as RecoveryResult;
    } catch {
      // Invalid historical evidence is replaced only when a new recovery event is recorded.
    }
    return undefined;
  }

  function recordRetryable(run: RunRecord, summary: string, evidence: Evidence[]): RunRecord {
    const retryable = result("RECONCILIATION_RETRYABLE", summary, evidence);
    const recovery = parseRecovery(run);
    const durable = recovery
      && recovery.classification !== "RECONCILIATION_RETRYABLE"
      && recovery.classification !== "CLEANUP_PENDING"
      && (run.state === "waiting_for_agent" || recovery.classification === "PR_PENDING")
      ? { ...recovery, retryable }
      : retryable;
    return dependencies.store.transition(run.linearIssueId, [run.state], run.state, {
      lastError: compact(durable),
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

  async function requestContinuation(run: RunRecord, recovery: RecoveryResult): Promise<void> {
    const { retryable: _retryable, claimId: _claimId, ...withoutRetryable } = recovery;
    const pending = { ...withoutRetryable, delivery: "pending" as const };
    const claimed = { ...withoutRetryable, delivery: "claimed" as const, claimId: randomUUID() };
    const claimedRun = dependencies.store.compareAndSetLastError(
      run.linearIssueId,
      run.state,
      run.lastError,
      compact(claimed),
    );
    if (!claimedRun) return;

    try {
      await dependencies.createAgentActivity(claimedRun.linearSessionId, {
        type: "elicitation",
        body: pending.summary,
      });
    } catch (error) {
      const retryable = result("RECONCILIATION_RETRYABLE", "Linear continuation elicitation delivery failed.", [{
        path: `linear-session:${claimedRun.linearSessionId}`,
        line: 1,
        detail: message(error),
      }]);
      const restored = recovery.classification !== "RECONCILIATION_RETRYABLE"
        && recovery.classification !== "CLEANUP_PENDING"
        && (run.state === "waiting_for_agent" || recovery.classification === "PR_PENDING")
        ? { ...pending, retryable }
        : retryable;
      dependencies.store.compareAndSetLastError(
        claimedRun.linearIssueId,
        claimedRun.state,
        compact(claimed),
        compact(restored),
      );
      throw error;
    }

    dependencies.store.compareAndSetLastError(
      claimedRun.linearIssueId,
      claimedRun.state,
      compact(claimed),
      compact({ ...withoutRetryable, delivery: "delivered" as const }),
    );
  }

  async function retryWaitingContinuation(run: RunRecord): Promise<void> {
    const stored = parseRecovery(run);
    const recovery = stored && stored.classification !== "RECONCILIATION_RETRYABLE"
      ? stored
      : {
          ...result(
            "WAITING_FOR_AGENT",
            "Explicit continuation is required to resume this retained execution.",
            [{
              path: `bridge:${run.linearIssueId}`,
              line: 1,
              detail: "retained execution requires an explicit continuation",
            }],
          ),
          retryable: stored,
        };
    if (recovery.delivery === "delivered") return;
    await requestContinuation(run, recovery);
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
      recordRetryable(run, "Linear issue inspection failed and will be retried.", [{
        path: `linear:${run.issueIdentifier}`,
        line: 1,
        detail: message(error),
      }]);
      throw error;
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
    if (pending.targetState === "cancelled") {
      try {
        await dependencies.abortRunByIssue(run.linearIssueId);
      } catch (error) {
        dependencies.store.transition(run.linearIssueId, [run.state], run.state, {
          lastError: compact(pendingCleanup(pending.targetState, pending.terminalResult, [{
            path: `bridge:${run.linearIssueId}`,
            line: 1,
            detail: `Execution quiescence could not be confirmed; cleanup deferred: ${message(error)}`,
          }])),
        });
        throw error;
      }
      try {
        await inspectArtifacts(run, { requireWorktree: run.baseSha !== null });
      } catch (error) {
        if (error instanceof ArtifactError) {
          markFailed(run, "Cancellation metadata validation failed.", error.evidence);
          return;
        }
        const evidence = error instanceof RetryableArtifactError
          ? error.evidence
          : [{ path: run.worktree, line: 1, detail: message(error) }];
        dependencies.store.transition(run.linearIssueId, [run.state], run.state, {
          lastError: compact(pendingCleanup(
            pending.targetState,
            pending.terminalResult,
            evidence,
          )),
        });
        throw error;
      }
    }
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
      if (error instanceof ArtifactError) {
        markFailed(run, "Stored execution artifacts do not match Git or GitHub.", error.evidence);
        return;
      }
      const evidence = error instanceof RetryableArtifactError
        ? error.evidence
        : [{ path: run.worktree, line: 1, detail: message(error) }];
      recordRetryable(run, "Execution artifacts could not be inspected and will be retried.", evidence);
      throw error;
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
      await requestContinuation(waiting, recovery);
      return;
    }
    const recovery = parseRecovery(run);
    if (
      run.state === "pr_open"
      && recovery?.classification === "PR_PENDING"
      && isOpen(pullRequest)
    ) {
      try {
        await dependencies.resumePrPending(run);
      } catch (error) {
        recordRetryable(run, "Pull request verification/readiness could not be resumed and will be retried.", [{
          path: `github:pr/${pullRequest.number}`,
          line: 1,
          detail: message(error),
        }]);
        throw error;
      }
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
        recordRetryable(run, "Interrupted preflight could not be resumed and will be retried.", [{
          path: `bridge:${run.linearIssueId}`,
          line: 1,
          detail: message(error),
        }]);
        throw error;
      }
      return;
    }

    if (run.state === "running") {
      try {
        await inspectArtifacts(run, { requireWorktree: true, requireOmpSession: true });
      } catch (error) {
        if (error instanceof ArtifactError) {
          markFailed(run, "Interrupted execution artifacts are missing or inconsistent.", error.evidence);
          return;
        }
        const evidence = error instanceof RetryableArtifactError
          ? error.evidence
          : [{ path: run.worktree, line: 1, detail: message(error) }];
        recordRetryable(run, "Interrupted execution artifacts could not be inspected and will be retried.", evidence);
        throw error;
      }
      const storedRecovery = parseRecovery(run);
      const recovery = storedRecovery?.classification === "PR_PENDING"
        ? storedRecovery
        : result("INTERRUPTED_EXECUTION", "Execution was interrupted; explicit continuation is required.", [{
            path: `bridge:${run.linearIssueId}`,
            line: 1,
            detail: "startup found a run still marked running and did not duplicate its OMP turn",
          }]);
      const waiting = dependencies.store.transition(run.linearIssueId, ["running"], "waiting_for_agent", {
        lastError: compact(recovery),
      });
      await requestContinuation(waiting, recovery);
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
        if (error instanceof ArtifactError) {
          markFailed(run, "Retained execution artifacts are missing or inconsistent.", error.evidence);
          return;
        }
        const evidence = error instanceof RetryableArtifactError
          ? error.evidence
          : [{ path: run.worktree, line: 1, detail: message(error) }];
        recordRetryable(run, "Retained execution artifacts could not be inspected and will be retried.", evidence);
        throw error;
      }
      await retryWaitingContinuation(run);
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
      } else if (run.state === "waiting_for_agent") {
        await retryWaitingContinuation(run);
      }
    },

    async reconcileStartup(): Promise<void> {
      const errors: Error[] = [];
      for (const run of dependencies.store.listNonTerminal()) {
        try {
          await reconcileRun(run);
        } catch (error) {
          errors.push(new Error(`${run.issueIdentifier}: ${message(error)}`));
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `Lifecycle reconciliation completed with retryable errors: ${errors.map((error) => error.message).join("; ")}`,
        );
      }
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
    abortRunByIssue,
    createAgentActivity,
    resumePreflightRun,
    resumePrPending,
  });
  return productionLifecycle;
}

export async function handleIssueWebhook(payload: IssueWebhookPayload): Promise<void> {
  await getProductionLifecycle().handleIssueWebhook(payload);
}

export async function reconcileStartup(): Promise<void> {
  await getProductionLifecycle().reconcileStartup();
}
