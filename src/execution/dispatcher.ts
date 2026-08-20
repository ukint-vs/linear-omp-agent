import path from "node:path";
import { performance } from "node:perf_hooks";
import { config } from "../config.js";
import {
  canonicalRepositoryUrl,
  createDraftPullRequest,
  createIssueWorktree,
  fetchBase,
  inspectWorktree,
  listPullRequests,
  markPullRequestReady,
  pushStoredBranch,
  removeCleanWorktree,
  restoreIssueWorktree,
  validateBranchName,
  validateImplementedWorktree,
  validateRepository,
  type RepositoryInfo,
  type WorktreeInspection,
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
  OmpNotQuiescedError,
  type OmpImplementationResult,
  type OmpVerificationResult,
  type RunOmpImplementationOptions,
} from "../omp/runner.js";
import { formatElapsed } from "../progress.js";
import { openBridgeStore, type BridgeStore, type RunRecord } from "../state/store.js";
import {
  evaluateCheapIssueGates,
  extractVerificationCommands,
  runOmpPreflight,
  OmpPreflightNotQuiescedError,
  SpecificationPathError,
  validateSpecificationPaths,
  type PreflightResult,
} from "./preflight.js";

type PreflightFailureStage = "repository" | "fetch" | "worktree" | "validation";

type ActiveRun = {
  agentSessionId: string;
  cleanupStarted: boolean;
  controller: AbortController;
  lastStartedAtMs: number;
  ownerToken: symbol;
  pendingPayload?: AgentSessionWebhook;
  preflightBaseSha?: string;
  preflightWorktreePath?: string;
  preflightRepo?: string;
  preflightStage: PreflightFailureStage;
  preflightVerificationCommands?: string[];
  quiesced: Promise<void>;
  quiescenceError?: Error;
  resolveQuiesced(): void;
  stopped: boolean;
  worktreeReady: boolean;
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
  restoreIssueWorktree?: typeof restoreIssueWorktree;
  inspectWorktree?: typeof inspectWorktree;
  evaluateCheapIssueGates: typeof evaluateCheapIssueGates;
  validateSpecificationPaths: typeof validateSpecificationPaths;
  runOmpPreflight: typeof runOmpPreflight;
  executeReadyIssue(
    payload: AgentSessionWebhook,
    run: RunRecord,
    options: Pick<
      RunOmpImplementationOptions,
      "sessionId" | "onSessionCreated" | "signal" | "verificationCommands"
    >,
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
  abortRunByIssue(issueId: string): Promise<void>;
  handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void>;
  resumePrPending(run: RunRecord): Promise<void>;
  resumePreflightRun(record: RunRecord): Promise<void>;
};

type PrPendingEvidence = {
  classification: "PR_PENDING";
  implementation: OmpImplementationResult;
  summary: string;
  evidence: Array<{ path: string; line: number; detail: string }>;
  verificationCommands: string[];
  verification?: OmpVerificationResult;
  error?: string;
};

type ImplementationFailureEvidence = {
  classification: "IMPLEMENTATION_FAILED";
  phase: "implementation";
  failureKind: string;
  summary: string;
  detail: string;
  evidence: Array<{ path: string; line: number; detail: string }>;
  specPaths: string[];
  assumptions: string[];
  result: OmpImplementationResult;
  verificationCommands: string[];
  error?: string;
};

type PreflightFailureEvidence = {
  classification: "PREFLIGHT_FAILED";
  phase: "preflight";
  stage: PreflightFailureStage;
  summary: string;
  detail: string;
  evidence: Array<{ path: string; line: number; detail: string }>;
  specPaths: string[];
  assumptions: string[];
  repo: string;
  baseBranch: string;
  baseSha: string | null;
  worktree: string;
  branch: string;
  verificationCommands: string[];
  error?: string;
};

class OperationOwnershipLostError extends Error {
  constructor() {
    super("Durable execution ownership changed or the operation was stopped.");
    this.name = "OperationOwnershipLostError";
  }
}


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
function canonicalRepositoryIdentity(value: string): string {
  try {
    return canonicalRepositoryUrl(value);
  } catch {
    return "[invalid repository URL]";
  }
}

function safeErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(
    /\b[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi,
    (candidate) => canonicalRepositoryIdentity(candidate.replace(/[),.;]+$/, "")),
  );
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
  const restoreWorktree = dependencies.restoreIssueWorktree ?? restoreIssueWorktree;

  function beginActiveRun(issueId: string, agentSessionId: string): ActiveRun | undefined {
    if (activeRuns.has(issueId)) return undefined;
    let resolveQuiesced!: () => void;
    const quiesced = new Promise<void>((resolve) => {
      resolveQuiesced = resolve;
    });
    const active: ActiveRun = {
      agentSessionId,
      cleanupStarted: false,
      controller: new AbortController(),
      lastStartedAtMs: performance.now(),
      ownerToken: Symbol(issueId),
      pendingPayload: undefined,
      preflightStage: "repository",
      quiesced,
      resolveQuiesced,
      stopped: false,
      worktreeReady: false,
    };
    activeRuns.set(issueId, active);
    return active;
  }

  function ownedRecord(
    active: ActiveRun,
    issueId: string,
    states: readonly RunRecord["state"][],
  ): RunRecord | undefined {
    const registered = activeRuns.get(issueId);
    if (
      registered?.ownerToken !== active.ownerToken
      || active.stopped
      || active.controller.signal.aborted
    ) return undefined;
    const current = dependencies.store.getByIssueId(issueId);
    return current?.linearSessionId === active.agentSessionId && states.includes(current.state)
      ? current
      : undefined;
  }

  function requireOwnedRecord(
    active: ActiveRun,
    issueId: string,
    states: readonly RunRecord["state"][],
  ): RunRecord {
    const current = ownedRecord(active, issueId, states);
    if (!current) throw new OperationOwnershipLostError();
    return current;
  }

  function readPrPending(lastError: string | null): PrPendingEvidence | undefined {
    if (!lastError) return undefined;
    try {
      const value = JSON.parse(lastError) as Partial<PrPendingEvidence>;
      if (
        value.classification !== "PR_PENDING"
        || value.implementation?.outcome !== "IMPLEMENTED"
        || !Array.isArray(value.verificationCommands)
        || value.verificationCommands.some((command) => typeof command !== "string")
      ) return undefined;
      return value as PrPendingEvidence;
    } catch {
      return undefined;
    }
  }
  function readImplementationFailure(lastError: string | null): ImplementationFailureEvidence | undefined {
    if (!lastError) return undefined;
    try {
      const value = JSON.parse(lastError) as Partial<ImplementationFailureEvidence>;
      if (
        value.classification !== "IMPLEMENTATION_FAILED"
        || value.phase !== "implementation"
        || !value.result
        || typeof value.result.outcome !== "string"
        || !Array.isArray(value.verificationCommands)
        || value.verificationCommands.some((command) => typeof command !== "string")
      ) return undefined;
      return value as ImplementationFailureEvidence;
    } catch {
      return undefined;
    }
  }

  function readPreflightFailure(lastError: string | null): PreflightFailureEvidence | undefined {
    if (!lastError) return undefined;
    try {
      const value = JSON.parse(lastError) as Partial<PreflightFailureEvidence>;
      if (
        value.classification !== "PREFLIGHT_FAILED"
        || value.phase !== "preflight"
        || !["repository", "fetch", "worktree", "validation"].includes(value.stage ?? "")
        || typeof value.repo !== "string"
        || typeof value.baseBranch !== "string"
        || (value.baseSha !== null && typeof value.baseSha !== "string")
        || typeof value.worktree !== "string"
        || typeof value.branch !== "string"
        || !Array.isArray(value.verificationCommands)
        || value.verificationCommands.some((command) => typeof command !== "string")
      ) return undefined;
      return value as PreflightFailureEvidence;
    } catch {
      return undefined;
    }
  }

  function readVerificationCommands(lastError: string | null): string[] | undefined {
    if (!lastError) return undefined;
    try {
      const value = JSON.parse(lastError) as { verificationCommands?: unknown };
      return Array.isArray(value.verificationCommands)
          && value.verificationCommands.every((command) => typeof command === "string")
        ? value.verificationCommands
        : undefined;
    } catch {
      return undefined;
    }
  }

  async function recordWaitingForAgent(
    issue: IssueExecutionContext,
    agentSessionId: string,
    expected: RunRecord["state"][],
    summary: string,
  ): Promise<void> {
    const verificationCommands = readVerificationCommands(
      dependencies.store.getByIssueId(issue.id)?.lastError ?? null,
    );
    const result = {
      classification: "WAITING_FOR_AGENT",
      summary,
      evidence: [{ path: `linear:${issue.identifier}`, line: 1, detail: summary }],
      specPaths: [],
      assumptions: [],
      ...(verificationCommands ? { verificationCommands } : {}),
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
      details.push(`Configured repository is unavailable: ${safeErrorMessage(error)}`);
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
      const storedRepo = canonicalRepositoryIdentity(run.repo);
      const liveRepo = canonicalRepositoryIdentity(repository.remoteUrl);
      if (run.repo !== storedRepo) {
        try {
          dependencies.store.transition(run.linearIssueId, [run.state], run.state, { repo: storedRepo });
        } catch (error) {
          details.push(`Stored repository could not be migrated: ${safeErrorMessage(error)}`);
        }
      }
      if (storedRepo !== liveRepo) {
        details.push(`Stored repository ${storedRepo} does not match ${liveRepo}`);
      }
      try {
        await dependencies.validateBranchName(repository.root, run.branch);
      } catch (error) {
        details.push(`Stored branch is invalid: ${safeErrorMessage(error)}`);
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
          if (!inspection.clean) {
            details.push("Stored worktree is dirty; manual recovery is required before retry");
          }
          if (!inspection.locked) details.push("Stored worktree is not locked");
          const expectedLockReason = `Linear ${issue.identifier}`;
          if (inspection.lockReason !== expectedLockReason) {
            details.push(
              `Worktree lock reason ${inspection.lockReason ?? "missing"} does not match ${expectedLockReason}`,
            );
          }
        } catch (error) {
          details.push(`Stored worktree is unavailable: ${safeErrorMessage(error)}`);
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

  async function recordPreflightFailure(
    run: RunRecord,
    error: unknown,
    stage: PreflightFailureStage = "validation",
    partial: Partial<Pick<PreflightFailureEvidence, "repo" | "baseSha" | "worktree" | "verificationCommands">> = {},
  ): Promise<void> {
    const current = dependencies.store.getByIssueId(run.linearIssueId);
    if (!current || current.linearSessionId !== run.linearSessionId) return;
    const detail = safeErrorMessage(error);
    const repo = canonicalRepositoryIdentity(partial.repo ?? current.repo);
    const baseSha = partial.baseSha !== undefined ? partial.baseSha : current.baseSha;
    const worktree = partial.worktree ?? current.worktree;
    const verificationCommands = partial.verificationCommands
      ?? readVerificationCommands(current.lastError)
      ?? [];
    const evidence: PreflightFailureEvidence = {
      classification: "PREFLIGHT_FAILED",
      phase: "preflight",
      stage,
      summary: `Preflight failed during ${stage} setup.`,
      detail,
      evidence: [{ path: `linear:${current.issueIdentifier}`, line: 1, detail }],
      specPaths: [],
      assumptions: [],
      repo,
      baseBranch: current.baseBranch,
      baseSha,
      worktree,
      branch: current.branch,
      verificationCommands,
      error: detail,
    };
    const expected = ["queued", "preflight", "failed", "blocked"] as const;
    if (expected.includes(current.state as typeof expected[number])) {
      dependencies.store.transition(run.linearIssueId, [current.state], "failed", {
        repo,
        baseSha,
        worktree,
        lastError: compactEvidence(evidence),
      });
    }
    const owner = dependencies.store.getByIssueId(run.linearIssueId);
    if (!owner || owner.linearSessionId !== run.linearSessionId) return;
    await dependencies.createAgentActivity(owner.linearSessionId, {
      type: "error",
      body: `Preflight failed during ${stage}: ${detail}`.slice(0, MAX_LINEAR_BODY_CHARS),
    }).catch((activityError: Error) => {
      console.error("failed to create preflight error activity", { message: activityError.message });
    });

  }
  async function continuePreflight(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    initialRun: RunRecord,
    active: ActiveRun,
    worktreePath?: string,
    reuseWorktree = false,
  ): Promise<void> {
    const agentSessionId = initialRun.linearSessionId;
    let run = requireOwnedRecord(active, issue.id, ["preflight"]);
    active.preflightStage = "validation";
    const gate = dependencies.evaluateCheapIssueGates(issue);
    if (issue.state.type === "started") {
      requireOwnedRecord(active, issue.id, ["preflight"]);
      await recordWaitingForAgent(
        issue,
        agentSessionId,
        ["preflight"],
        "Linear is already started while durable state is preflight; explicit continuation is required.",
      );
      return;
    }
    if (!gate.ok) {
      requireOwnedRecord(active, issue.id, ["preflight"]);
      await blockRun(issue, agentSessionId, gate.result, worktreePath);
      return;
    }
    const verificationCommands = extractVerificationCommands(gate.task.verification);
    active.preflightVerificationCommands = verificationCommands;
    if (verificationCommands.length === 0) {
      await blockRun(
        issue,
        agentSessionId,
        preflightFinding(
          issue,
          "UNDERSPECIFIED",
          "Verification must contain at least one executable command.",
          "No canonical command could be extracted from the Verification Markdown.",
        ),
        worktreePath,
      );
      return;
    }

    if (!reuseWorktree) {
      active.preflightStage = "repository";
      const repository = await dependencies.validateRepository(dependencies.repoRoot);
      const repositoryUrl = canonicalRepositoryIdentity(repository.remoteUrl);
      active.preflightRepo = repositoryUrl;
      requireOwnedRecord(active, issue.id, ["preflight"]);
      active.preflightStage = "validation";
      await dependencies.validateBranchName(repository.root, issue.branchName);
      requireOwnedRecord(active, issue.id, ["preflight"]);
      let baseSha = run.baseSha;
      if (baseSha) {
        const storedRepo = canonicalRepositoryIdentity(run.repo);
        if (storedRepo !== repositoryUrl) {
          throw new Error(`Stored repository ${storedRepo} does not match ${repositoryUrl}`);
        }
        if (run.repo !== repositoryUrl) {
          requireOwnedRecord(active, issue.id, ["preflight"]);
          run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
            repo: repositoryUrl,
          });
        }
        if (run.baseBranch !== dependencies.baseBranch) {
          throw new Error(`Stored base branch ${run.baseBranch} does not match ${dependencies.baseBranch}`);
        }
        if (run.branch !== issue.branchName) {
          throw new Error(`Stored branch ${run.branch} does not match ${issue.branchName}`);
        }
      } else {
        run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
          repo: repositoryUrl,
          baseBranch: dependencies.baseBranch,
          branch: issue.branchName,
        });
        requireOwnedRecord(active, issue.id, ["preflight"]);
        active.preflightStage = "fetch";
        baseSha = await dependencies.fetchBase(repository.root, dependencies.baseBranch);
        active.preflightBaseSha = baseSha;
        requireOwnedRecord(active, issue.id, ["preflight"]);
        run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
          repo: repositoryUrl,
          baseBranch: dependencies.baseBranch,
          baseSha,
          branch: issue.branchName,
        });
      }
      active.preflightStage = "worktree";
      worktreePath = await dependencies.createIssueWorktree({
        repoRoot: repository.root,
        worktreeRoot: dependencies.worktreeRoot,
        issueIdentifier: issue.identifier,
        branch: issue.branchName,
        baseBranch: dependencies.baseBranch,
        baseSha,
      });
      active.preflightWorktreePath = worktreePath;
      active.worktreeReady = true;
      requireOwnedRecord(active, issue.id, ["preflight"]);
      run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
        worktree: worktreePath,
      });
    }
    active.preflightStage = "validation";
    if (!worktreePath) throw new Error("Preflight worktree is missing");
    let specPaths: string[];
    try {
      specPaths = await dependencies.validateSpecificationPaths(worktreePath, gate.task.specification);
    } catch (error) {
      if (!(error instanceof SpecificationPathError)) throw error;
      requireOwnedRecord(active, issue.id, ["preflight"]);
      await blockRun(
        issue,
        agentSessionId,
        preflightFinding(
          issue,
          "BLOCKED",
          "A referenced specification path cannot be validated.",
          error.message,
        ),
        worktreePath,
      );
      return;
    }
    requireOwnedRecord(active, issue.id, ["preflight"]);
    const preflight = await dependencies.runOmpPreflight({
      issue,
      worktreePath,
      specPaths,
      sessionDir: dependencies.ompSessionDir,
      timeoutMs: dependencies.ompTimeoutMs,
      signal: active.controller.signal,
    });
    requireOwnedRecord(active, issue.id, ["preflight"]);
    if (preflight.classification !== "READY") {
      await blockRun(issue, agentSessionId, preflight, worktreePath);
      return;
    }

    const finalIssue = await dependencies.getIssueExecutionContext(issue.identifier);
    requireOwnedRecord(active, issue.id, ["preflight"]);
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
    const finalVerificationCommands = extractVerificationCommands(finalGate.task.verification);
    if (
      finalVerificationCommands.length !== verificationCommands.length
      || finalVerificationCommands.some((command, index) => command !== verificationCommands[index])
    ) {
      await blockRun(
        finalIssue,
        agentSessionId,
        preflightFinding(
          finalIssue,
          "BLOCKED",
          "The Verification contract changed during preflight.",
          "Retry after the issue's ordered Verification commands are stable.",
        ),
        worktreePath,
      );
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

    run = dependencies.store.transition(finalIssue.id, ["preflight"], "preflight", {
      lastError: compactEvidence({
        classification: "IMPLEMENTATION_PENDING",
        summary: "Preflight passed; implementation is pending.",
        verificationCommands,
      }),
    });
    requireOwnedRecord(active, finalIssue.id, ["preflight"]);
    await dependencies.setIssueState(finalIssue.id, startedStates[0].id);
    if (!ownedRecord(active, finalIssue.id, ["preflight"])) return;
    try {
      run = dependencies.store.transition(finalIssue.id, ["preflight"], "running");
    } catch (error) {
      const current = dependencies.store.getByIssueId(finalIssue.id);
      if (current?.state === "preflight" && current.linearSessionId === agentSessionId) {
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

    requireOwnedRecord(active, finalIssue.id, ["running"]);
    await executeImplementation(payload, finalIssue, run, verificationCommands, active);
  }

  async function resumePreflightRun(record: RunRecord): Promise<void> {
    if (record.state !== "queued" && record.state !== "preflight") return;
    if (resumingPreflights.has(record.linearIssueId)) return;
    const active = beginActiveRun(record.linearIssueId, record.linearSessionId);
    if (!active) return;
    resumingPreflights.add(record.linearIssueId);
    try {
      const current = dependencies.store.getByIssueId(record.linearIssueId);
      if (
        !current
        || current.linearSessionId !== record.linearSessionId
        || (current.state !== "queued" && current.state !== "preflight")
      ) return;

      const issue = await dependencies.getIssueExecutionContext(current.issueIdentifier);
      requireOwnedRecord(active, current.linearIssueId, ["queued", "preflight"]);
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
        requireOwnedRecord(active, run.linearIssueId, ["queued"]);
        run = dependencies.store.transition(run.linearIssueId, ["queued"], "preflight");
      } else if (run.baseSha) {
        active.preflightStage = "repository";
        const repository = await dependencies.validateRepository(dependencies.repoRoot);
        const repositoryUrl = canonicalRepositoryIdentity(repository.remoteUrl);
        active.preflightRepo = repositoryUrl;
        requireOwnedRecord(active, run.linearIssueId, ["preflight"]);
        const storedRepo = canonicalRepositoryIdentity(run.repo);
        if (storedRepo !== repositoryUrl) {
          throw new Error(`Stored repository ${storedRepo} does not match ${repositoryUrl}`);
        }
        if (run.repo !== repositoryUrl) {
          run = dependencies.store.transition(run.linearIssueId, ["preflight"], "preflight", {
            repo: repositoryUrl,
          });
        }
        const expectedWorktree = path.resolve(dependencies.worktreeRoot, issue.identifier);
        if (path.resolve(run.worktree) !== expectedWorktree) {
          throw new Error(`Stored worktree ${run.worktree} does not match ${expectedWorktree}`);
        }
        active.preflightStage = "validation";
        let inspection: WorktreeInspection | undefined;
        try {
          inspection = await inspectStoredWorktree(repository.root, run.worktree);
        } catch {
          inspection = undefined;
        }
        requireOwnedRecord(active, run.linearIssueId, ["preflight"]);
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
          active.preflightWorktreePath = run.worktree;
          active.worktreeReady = true;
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
      }, issue, run, active, worktreePath, reuseWorktree);
    } catch (error) {
      if (error instanceof OmpPreflightNotQuiescedError) active.quiescenceError = error;
      if (!(error instanceof OperationOwnershipLostError) && !active.stopped) {
        await recordPreflightFailure(record, error, active.preflightStage, {
          repo: active.preflightRepo,
          baseSha: active.preflightBaseSha,
          worktree: active.preflightWorktreePath,
          verificationCommands: active.preflightVerificationCommands,
        });
      }
    } finally {
      try {
        await finishLatePreflightCleanup(active, record.linearIssueId);
      } finally {
        active.resolveQuiesced();
        if (activeRuns.get(record.linearIssueId)?.ownerToken === active.ownerToken) {
          activeRuns.delete(record.linearIssueId);
        }
        resumingPreflights.delete(record.linearIssueId);
      }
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

  async function quiesceRun(
    issueId: string,
    fallbackSessionId?: string,
  ): Promise<{ aborted: boolean; abortError?: Error }> {
    const active = activeRuns.get(issueId);
    if (active) {
      active.stopped = true;
      active.pendingPayload = undefined;
      active.controller.abort(new Error("Stopped by owning Agent Session."));
    }

    const run = dependencies.store.getByIssueId(issueId);
    const sessionId = active?.agentSessionId ?? run?.linearSessionId ?? fallbackSessionId;
    let aborted = Boolean(active);
    let abortError: Error | undefined;
    if (sessionId) {
      try {
        aborted = await abortSession(sessionId) || aborted;
      } catch (error) {
        abortError = error instanceof Error ? error : new Error(String(error));
      }
    }
    if (active) await active.quiesced;
    return { aborted, abortError: active?.quiescenceError ?? abortError };
  }
  async function abortRunByIssue(issueId: string): Promise<void> {
    const { abortError } = await quiesceRun(issueId);
    if (abortError) throw abortError;
  }

  async function stopOwnedRun(active: ActiveRun | undefined, run: RunRecord): Promise<boolean> {
    const { aborted, abortError } = await quiesceRun(run.linearIssueId, run.linearSessionId);
    const current = dependencies.store.getByIssueId(run.linearIssueId);
    if (
      current?.linearSessionId !== run.linearSessionId
      || !["queued", "preflight", "running", "waiting_for_agent", "pr_open"].includes(current.state)
    ) return aborted;

    if (current.state === "queued" || (current.state === "preflight" && !active?.worktreeReady)) {
      dependencies.store.transition(run.linearIssueId, [current.state], "cancelled", {
        lastError: null,
      });
      return true;
    }

    const canCleanup = !active?.quiescenceError && (
      Boolean(active)
      || aborted
      || (!abortError && ["preflight", "waiting_for_agent", "pr_open"].includes(current.state))
    );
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
      dependencies.store.transition(run.linearIssueId, [current.state], current.state, {
        lastError: compactEvidence(pendingCleanup("OMP abort was not confirmed; cleanup is deferred")),
      });
      return aborted;
    }
    const marked = dependencies.store.transition(run.linearIssueId, [current.state], current.state, {
      lastError: compactEvidence(pendingCleanup("durable cleanup marker recorded before terminal transition")),
    });
    if (active) active.cleanupStarted = true;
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

  async function finishLatePreflightCleanup(active: ActiveRun, issueId: string): Promise<void> {
    if (!active.stopped || active.cleanupStarted || !active.worktreeReady) return;
    const current = dependencies.store.getByIssueId(issueId);
    if (current?.state !== "cancelled" || current.linearSessionId !== active.agentSessionId) return;
    active.cleanupStarted = true;
    try {
      const cleanup = await dependencies.removeCleanWorktree(dependencies.repoRoot, current.worktree);
      if (!cleanup.removed) {
        dependencies.store.transition(issueId, ["cancelled"], "cancelled", {
          lastError: compactEvidence({
            classification: "CLEANUP_RETAINED",
            summary: "Stopped preflight worktree was retained.",
            cleanup: cleanup.dirty ? "dirty_worktree_retained" : "worktree_retained",
          }),
        });
      }
    } catch (error) {
      dependencies.store.transition(issueId, ["cancelled"], "cancelled", {
        lastError: compactEvidence({
          classification: "CLEANUP_RETAINED",
          summary: "Stopped preflight worktree cleanup failed.",
          error: error instanceof Error ? error.message : String(error),
        }),
      });
    }
  }

  async function handleImplementedPullRequest(
    run: RunRecord,
    result: OmpImplementationResult,
    issue: IssueExecutionContext,
    verificationCommands: string[],
    active: ActiveRun,
  ): Promise<void> {
    const pending: PrPendingEvidence = {
      classification: "PR_PENDING",
      evidence: [{
        path: `linear:${issue.identifier}`,
        line: 1,
        detail: "Implementation commit and canonical verification commands are retained for PR recovery.",
      }],
      implementation: result,
      summary: "Validated implementation is pending GitHub pull request processing.",
      verificationCommands,
    };
    let pullRequestNumber = run.prNumber;
    const initialState = run.state === "pr_open" ? "pr_open" : "running";
    try {
      let owned = requireOwnedRecord(active, run.linearIssueId, [initialState]);
      if (!owned.baseSha) throw new Error("Stored base SHA is missing");
      if (!result.commit) throw new Error("IMPLEMENTED result is missing its commit");
      await dependencies.validateImplementedWorktree(
        dependencies.repoRoot,
        owned.worktree,
        owned.branch,
        owned.baseSha,
        result.commit,
      );
      owned = requireOwnedRecord(active, run.linearIssueId, [initialState]);
      await pushBranch(dependencies.repoRoot, owned.worktree, owned.branch);
      owned = requireOwnedRecord(active, run.linearIssueId, [initialState]);

      const existing = (await queryPullRequests(
        dependencies.repoRoot,
        owned.branch,
        owned.baseBranch,
      )).filter((pullRequest) =>
        pullRequest.headRefName === owned.branch && pullRequest.baseRefName === owned.baseBranch
      );
      requireOwnedRecord(active, run.linearIssueId, [initialState]);
      if (existing.length > 1) {
        throw new Error(
          `expected at most one pull request for ${owned.branch} -> ${owned.baseBranch}; found ${existing.length}`,
        );
      }
      if (existing.length === 0) {
        await createPullRequest({
          repoRoot: dependencies.repoRoot,
          branch: owned.branch,
          baseBranch: owned.baseBranch,
          title: `${issue.identifier}: ${issue.title}`,
          body: issue.url,
        });
        requireOwnedRecord(active, run.linearIssueId, [initialState]);
      }

      const pullRequests = (await queryPullRequests(
        dependencies.repoRoot,
        owned.branch,
        owned.baseBranch,
      )).filter((pullRequest) =>
        pullRequest.headRefName === owned.branch && pullRequest.baseRefName === owned.baseBranch
      );
      requireOwnedRecord(active, run.linearIssueId, [initialState]);
      if (pullRequests.length !== 1) {
        throw new Error(
          `expected exactly one pull request for ${owned.branch} -> ${owned.baseBranch}; found ${pullRequests.length}`,
        );
      }
      const pullRequest = pullRequests[0]!;
      pullRequestNumber = pullRequest.number;
      if (pullRequest.headRefOid !== result.commit) {
        throw new Error(
          `pull request #${pullRequest.number} head mismatch: expected ${result.commit}, got ${pullRequest.headRefOid}`,
        );
      }
      if (pullRequest.state !== "OPEN") {
        throw new Error(`pull request #${pullRequest.number} is not OPEN (state=${pullRequest.state})`);
      }
      owned = dependencies.store.transition(owned.linearIssueId, [initialState], "pr_open", {
        prNumber: pullRequest.number,
        lastError: compactEvidence(pending),
      });
      requireOwnedRecord(active, run.linearIssueId, ["pr_open"]);

      const verification = await verifyPullRequest({
        issue,
        worktreePath: owned.worktree,
        baseBranch: owned.baseBranch,
        verificationCommands,
        sessionDir: dependencies.ompSessionDir,
        timeoutMs: dependencies.ompTimeoutMs,
        signal: active.controller.signal,
      });
      owned = requireOwnedRecord(active, run.linearIssueId, ["pr_open"]);
      if (verification.classification === "FAIL") {
        dependencies.store.transition(owned.linearIssueId, ["pr_open"], "waiting_for_agent", {
          lastError: compactEvidence({
            ...pending,
            summary: verification.summary,
            evidence: verification.evidence,
            verification,
          }),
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

      if (!owned.baseSha) throw new Error("Stored base SHA is missing");
      if (!result.commit) throw new Error("IMPLEMENTED result is missing its commit");
      const inspection = await inspectStoredWorktree(dependencies.repoRoot, owned.worktree);
      owned = requireOwnedRecord(active, run.linearIssueId, ["pr_open"]);
      if (!inspection.clean) throw new Error(`verified worktree is dirty: ${inspection.path}`);
      if (inspection.branch !== owned.branch) {
        throw new Error(
          `verified worktree branch mismatch: expected ${owned.branch}, got ${inspection.branch || "(detached HEAD)"}`,
        );
      }
      if (inspection.head !== result.commit) {
        throw new Error(`verified worktree commit mismatch: expected ${result.commit}, got ${inspection.head}`);
      }
      if (inspection.head === owned.baseSha) {
        throw new Error(`verified worktree did not advance base: HEAD is ${owned.baseSha}`);
      }

      const beforeReady = (await queryPullRequests(
        dependencies.repoRoot,
        owned.branch,
        owned.baseBranch,
      )).filter((candidate) =>
        candidate.number === pullRequest.number
        && candidate.headRefName === owned.branch
        && candidate.baseRefName === owned.baseBranch
      );
      requireOwnedRecord(active, run.linearIssueId, ["pr_open"]);
      if (beforeReady.length !== 1) {
        throw new Error(`pull request #${pullRequest.number} disappeared or changed branches before ready`);
      }
      const readyCandidate = beforeReady[0]!;
      if (readyCandidate.headRefOid !== result.commit) {
        throw new Error(
          `pull request #${pullRequest.number} head changed before ready: `
          + `expected ${result.commit}, got ${readyCandidate.headRefOid}`,
        );
      }
      if (readyCandidate.state !== "OPEN") {
        throw new Error(`pull request #${pullRequest.number} is not OPEN before ready`);
      }
      if (readyCandidate.isDraft) {
        requireOwnedRecord(active, run.linearIssueId, ["pr_open"]);
        await readyPullRequest(dependencies.repoRoot, pullRequest.number, result.commit);
        requireOwnedRecord(active, run.linearIssueId, ["pr_open"]);
      }
      dependencies.store.transition(run.linearIssueId, ["pr_open"], "pr_open", {
        lastError: null,
      });
    } catch (error) {
      if (error instanceof OmpNotQuiescedError) active.quiescenceError = error;
      if (error instanceof OperationOwnershipLostError || active.stopped) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      const safeFailure = safeErrorMessage(failure);
      const recovery: PrPendingEvidence = {
        ...pending,
        summary: pullRequestNumber
          ? `Draft PR #${pullRequestNumber} requires explicit continuation.`
          : "Pull request creation requires explicit continuation.",
        error: safeFailure,
      };
      const current = dependencies.store.getByIssueId(run.linearIssueId);
      if (
        current?.linearSessionId === run.linearSessionId
        && (current.state === "running" || current.state === "pr_open")
      ) {
        dependencies.store.transition(run.linearIssueId, [current.state], "failed", {
          lastError: compactEvidence(recovery),
        });
        await dependencies.createAgentActivity(current.linearSessionId, {
          type: "elicitation",
          body: `${recovery.summary}\n\n${safeFailure}`.slice(0, MAX_LINEAR_BODY_CHARS),
        });
      }
    }
  }

  async function failImplementation(
    run: RunRecord,
    result: OmpImplementationResult,
    verificationCommands: string[],
    failureKind: string,
    detail: string,
    active: ActiveRun,
  ): Promise<void> {
    const safeDetail = safeErrorMessage(detail);
    requireOwnedRecord(active, run.linearIssueId, ["running"]);
    dependencies.store.transition(run.linearIssueId, ["running"], "failed", {
      lastError: compactEvidence({
        classification: "IMPLEMENTATION_FAILED",
        phase: "implementation",
        failureKind,
        summary: safeDetail,
        detail: safeDetail,
        evidence: [{ path: `linear:${run.issueIdentifier}`, line: 1, detail: safeDetail }],
        specPaths: [],
        assumptions: [],
        result,
        verificationCommands,
        error: safeDetail,
      } satisfies ImplementationFailureEvidence & { failureKind: string }),
    });
    const owner = dependencies.store.getByIssueId(run.linearIssueId);
    if (!owner || owner.linearSessionId !== run.linearSessionId || owner.state !== "failed") return;
    await dependencies.createAgentActivity(owner.linearSessionId, {
      type: "error",
      body: safeDetail.slice(0, MAX_LINEAR_BODY_CHARS),
    });

  }
  async function handleImplementationResult(
    run: RunRecord,
    result: OmpImplementationResult,
    issue: IssueExecutionContext,
    verificationCommands: string[],
    active: ActiveRun,
  ): Promise<void> {
    const current = ownedRecord(active, run.linearIssueId, ["running"]);
    if (!current) return;

    if (result.outcome === "WAITING_FOR_AGENT") {
      dependencies.store.transition(run.linearIssueId, ["running"], "waiting_for_agent", {
        lastError: compactEvidence({
          classification: "WAITING_FOR_AGENT",
          result,
          verificationCommands,
        }),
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
        verificationCommands,
        "FAILED",
        [result.summary, result.error].filter(Boolean).join("\n\n").slice(0, MAX_LINEAR_BODY_CHARS),
        active,
      );
      return;
    }

    const returnedCommands = result.verification.map(({ command }) => command);
    if (
      returnedCommands.length !== verificationCommands.length
      || returnedCommands.some((command, index) => command !== verificationCommands[index])
    ) {
      await failImplementation(
        current,
        result,
        verificationCommands,
        "VERIFICATION_COMMAND_MISMATCH",
        `IMPLEMENTED verification commands must exactly equal the ordered preflight commands. `
        + `Expected ${JSON.stringify(verificationCommands)}, got ${JSON.stringify(returnedCommands)}.`,
        active,
      );
      return;
    }
    const failedVerification = result.verification.find((verification) => verification.exitCode !== 0);
    if (result.verification.length === 0 || failedVerification) {
      const detail = failedVerification
        ? `Verification failed: ${failedVerification.command} exited ${failedVerification.exitCode}. ${failedVerification.summary}`
        : "Verification failed: IMPLEMENTED returned no verification evidence.";
      await failImplementation(current, result, verificationCommands, "FAILED_VERIFICATION", detail, active);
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
      requireOwnedRecord(active, run.linearIssueId, ["running"]);
    } catch (error) {
      if (error instanceof OperationOwnershipLostError || active.stopped) return;
      const owned = ownedRecord(active, run.linearIssueId, ["running"]);
      if (!owned) return;
      const detail = safeErrorMessage(error);
      await failImplementation(owned, result, verificationCommands, "INVALID_IMPLEMENTATION", detail, active);
      return;
    }
    const pending: PrPendingEvidence = {
      classification: "PR_PENDING",
      evidence: [{
        path: `linear:${issue.identifier}`,
        line: 1,
        detail: "Implementation commit and canonical verification commands are retained for PR recovery.",
      }],
      implementation: result,
      summary: "Validated implementation is pending GitHub pull request processing.",
      verificationCommands,
    };
    const validated = dependencies.store.transition(run.linearIssueId, ["running"], "running", {
      lastError: compactEvidence(pending),
    });
    requireOwnedRecord(active, run.linearIssueId, ["running"]);
    if (dependencies.onImplemented) {
      await dependencies.onImplemented(validated, result, issue);
    } else {
      await handleImplementedPullRequest(validated, result, issue, verificationCommands, active);
    }
  }


  async function executeImplementation(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    run: RunRecord,
    verificationCommands: string[],
    active: ActiveRun,
  ): Promise<void> {
    const agentSessionId = run.linearSessionId;
    active.worktreeReady = true;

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
          current = dependencies.store.transition(issue.id, ["waiting_for_agent"], "running", {
            lastError: compactEvidence({
              classification: "IMPLEMENTATION_PENDING",
              summary: "Agent follow-up accepted; implementation is pending.",
              verificationCommands,
            }),
          });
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
        if (
          current.state !== "running"
          || !ownedRecord(active, issue.id, ["running"])
        ) {
          await dependencies.createAgentActivity(deliverySessionId, {
            type: "thought",
            body: `${issue.identifier} is now in state ${current.state}; no follow-up run was started.`,
          });
          break;
        }
        const result = await dependencies.executeReadyIssue(nextPayload, current, {
          signal: active.controller.signal,
          verificationCommands,
          sessionId: current.ompSessionId ?? undefined,
          onSessionCreated: ({ sessionId }) => {
            requireOwnedRecord(active, issue.id, ["running"]);
            dependencies.store.transition(issue.id, ["running"], "running", {
              ompSessionId: sessionId,
            });
          },
        });
        if (!active.stopped && ownedRecord(active, issue.id, ["running"])) {
          await handleImplementationResult(current, result, issue, verificationCommands, active);
        }
        nextPayload = active.pendingPayload;
      }
    } catch (error) {
      if (error instanceof OmpNotQuiescedError) active.quiescenceError = error;
      if (active.stopped || error instanceof OperationOwnershipLostError) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      const detail = safeErrorMessage(failure);
      const current = ownedRecord(active, issue.id, ["running"]);
      const prPending = current ? readPrPending(current.lastError) : undefined;
      if (current) {
        if (prPending) {
          requireOwnedRecord(active, issue.id, ["running"]);
          dependencies.store.transition(issue.id, ["running"], "failed", {
            lastError: compactEvidence({ ...prPending, error: detail }),
          });
        } else {
          await failImplementation(
            current,
            {
              outcome: "FAILED",
              summary: detail,
              verification: [],
              changedFiles: [],
              commit: null,
              error: detail,
            },
            verificationCommands,
            "EXECUTION_ERROR",
            detail,
            active,
          );
        }
      }
      await dependencies.createAgentActivity(current?.linearSessionId ?? agentSessionId, {
        type: "error",
        body: crashActivityBody(new Error(detail), elapsedSince(active.lastStartedAtMs)),
      }).catch((activityError: Error) => {
        console.error("failed to create OMP crash activity", { message: activityError.message });
      });
    }
  }

  async function resumePrPending(record: RunRecord): Promise<void> {
    const current = dependencies.store.getByIssueId(record.linearIssueId);
    if (
      !current
      || current.linearSessionId !== record.linearSessionId
      || current.state !== "pr_open"
    ) return;
    const pending = readPrPending(current.lastError);
    if (!pending) throw new Error("PR_PENDING recovery evidence is missing or invalid");
    const existing = activeRuns.get(current.linearIssueId);
    if (existing) {
      await existing.quiesced;
      return;
    }
    const active = beginActiveRun(current.linearIssueId, current.linearSessionId);
    if (!active) return;
    active.worktreeReady = true;
    try {
      const issue = await dependencies.getIssueExecutionContext(current.issueIdentifier);
      requireOwnedRecord(active, current.linearIssueId, ["pr_open"]);
      if (issue.state.type !== "started") {
        throw new Error(`Cannot resume ${issue.identifier} PR processing while Linear is ${issue.state.name}`);
      }
      const recoveryFailure = await validateRecoveredRun(issue, current);
      requireOwnedRecord(active, current.linearIssueId, ["pr_open"]);
      if (recoveryFailure) throw new Error(recoveryFailure.summary);
      await handleImplementedPullRequest(
        current,
        pending.implementation,
        issue,
        pending.verificationCommands,
        active,
      );
    } finally {
      active.resolveQuiesced();
      if (activeRuns.get(current.linearIssueId)?.ownerToken === active.ownerToken) {
        activeRuns.delete(current.linearIssueId);
      }
    }
  }

  async function handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void> {
    const agentSessionId = payload.agentSession?.id;
    if (!agentSessionId) {
      console.warn("agent session webhook missing agentSession.id");
      return;
    }

    const ownedRun = dependencies.store.getBySessionId(agentSessionId);
    const candidateActive = ownedRun ? activeRuns.get(ownedRun.linearIssueId) : undefined;
    const ownedActive = candidateActive?.agentSessionId === agentSessionId ? candidateActive : undefined;

    if (isStopPayload(payload)) {
      const aborted = ownedRun
        ? await stopOwnedRun(ownedActive, ownedRun)
        : await abortSession(agentSessionId);
      await dependencies.createAgentActivity(agentSessionId, {
        type: "error",
        body: stopActivityBody(aborted, elapsedSince(ownedActive?.lastStartedAtMs)),
      });
      return;
    }

    if (payload.action === "prompted" && ownedActive) {
      await queueActiveFollowUp(ownedActive, payload, agentSessionId);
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
    const existingActive = activeRuns.get(issue.id);
    if (existingActive) {
      if (existingActive.agentSessionId === agentSessionId) {
        if (payload.action === "prompted") {
          await queueActiveFollowUp(existingActive, payload, agentSessionId);
        }
        return;
      }
      await existingActive.quiesced;
      if (existingActive.quiescenceError) throw existingActive.quiescenceError;
      const recovered = dependencies.store.getByIssueId(issue.id);
      if (recovered?.linearSessionId !== agentSessionId) {
        await dependencies.createAgentActivity(agentSessionId, {
          type: "thought",
          body: `${issue.identifier} recovery ownership changed; no follow-up run was started.`,
        });
        return;
      }
    }
    const active = beginActiveRun(issue.id, agentSessionId);
    if (!active) return;

    let run = claim.record;
    let worktreePath: string | undefined;
    let reuseWorktree = false;
    try {
      if (payload.action === "prompted" && run.state === "waiting_for_agent") {
        const prPending = readPrPending(run.lastError);
        const recoveryFailure = issue.state.type === "started"
          ? await validateRecoveredRun(issue, run)
          : preflightFinding(
            issue,
            "BLOCKED",
            `Cannot resume ${issue.identifier} while Linear is ${issue.state.name}.`,
            `Expected a started Linear state; found ${issue.state.name} (${issue.state.type})`,
          );
        const recoveryOwner = ownedRecord(active, issue.id, ["waiting_for_agent"]);
        if (!recoveryOwner) return;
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
        const verificationCommands = prPending?.verificationCommands
          ?? readVerificationCommands(recoveryOwner.lastError)
          ?? (() => {
            const gate = dependencies.evaluateCheapIssueGates(issue);
            return gate.ok ? extractVerificationCommands(gate.task.verification) : [];
          })();
        if (verificationCommands.length === 0) {
          throw new Error("Cannot resume without the canonical preflight verification commands");
        }
        run = dependencies.store.transition(issue.id, ["waiting_for_agent"], "running", {
          lastError: prPending
            ? compactEvidence(prPending)
            : compactEvidence({
              classification: "IMPLEMENTATION_PENDING",
              summary: "Agent follow-up accepted; implementation is pending.",
              verificationCommands,
            }),
        });
        requireOwnedRecord(active, issue.id, ["running"]);
        active.worktreeReady = true;
        if (prPending) {
          await handleImplementedPullRequest(
            run,
            prPending.implementation,
            issue,
            verificationCommands,
            active,
          );
        } else {
          await executeImplementation(payload, issue, run, verificationCommands, active);
        }
        return;
      }

      const implementationFailure = run.state === "failed"
        ? readImplementationFailure(run.lastError)
        : undefined;
      if (payload.action === "prompted" && implementationFailure) {
        const recoveryFailure = issue.state.type === "started"
          ? await validateRecoveredRun(issue, run)
          : preflightFinding(
            issue,
            "BLOCKED",
            `Cannot resume ${issue.identifier} while Linear is ${issue.state.name}.`,
            `Expected a started Linear state; found ${issue.state.name} (${issue.state.type})`,
          );
        const recoveryOwner = ownedRecord(active, issue.id, ["failed"]);
        if (!recoveryOwner) return;
        if (recoveryFailure) {
          dependencies.store.transition(issue.id, ["failed"], "failed", {
            lastError: compactEvidence({
              ...implementationFailure,
              recovery: recoveryFailure,
            }),
          });
          await dependencies.createAgentActivity(agentSessionId, {
            type: "error",
            body: elicitationBody(recoveryFailure),
          });
          return;
        }
        run = dependencies.store.transition(issue.id, ["failed"], "running", {
          lastError: compactEvidence({
            classification: "IMPLEMENTATION_PENDING",
            phase: "implementation",
            summary: "Agent follow-up accepted; implementation is pending.",
            verificationCommands: implementationFailure.verificationCommands,
          }),
        });
        requireOwnedRecord(active, issue.id, ["running"]);
        active.worktreeReady = true;
        await executeImplementation(
          payload,
          issue,
          run,
          implementationFailure.verificationCommands,
          active,
        );
        return;
      }

      const failedPrPending = run.state === "failed" ? readPrPending(run.lastError) : undefined;
      if (payload.action === "prompted" && failedPrPending) {
        const recoveryFailure = issue.state.type === "started"
          ? await validateRecoveredRun(issue, run)
          : preflightFinding(
            issue,
            "BLOCKED",
            `Cannot resume ${issue.identifier} while Linear is ${issue.state.name}.`,
            `Expected a started Linear state; found ${issue.state.name} (${issue.state.type})`,
          );
        const recoveryOwner = ownedRecord(active, issue.id, ["failed"]);
        if (!recoveryOwner) return;
        if (recoveryFailure) {
          dependencies.store.transition(issue.id, ["failed"], "failed", {
            lastError: compactEvidence(recoveryFailure),
          });
          await dependencies.createAgentActivity(agentSessionId, {
            type: "error",
            body: elicitationBody(recoveryFailure),
          });
          return;
        }
        run = dependencies.store.transition(issue.id, ["failed"], "running", {
          lastError: compactEvidence(failedPrPending),
        });
        requireOwnedRecord(active, issue.id, ["running"]);
        active.worktreeReady = true;
        await handleImplementedPullRequest(
          run,
          failedPrPending.implementation,
          issue,
          failedPrPending.verificationCommands,
          active,
        );
        return;
      }

      if (payload.action === "prompted" && (run.state === "blocked" || run.state === "failed")) {
        const preflightFailure = readPreflightFailure(run.lastError);
        let recoveryFailure: PreflightResult | undefined;
        const recoveryState = run.state;
        const shouldInspectWorktree = Boolean(run.baseSha)
          && !(preflightFailure && ["repository", "fetch"].includes(preflightFailure.stage));
        if (shouldInspectWorktree) {
          active.preflightStage = "repository";
          const repository = await dependencies.validateRepository(dependencies.repoRoot);
          const repositoryUrl = canonicalRepositoryIdentity(repository.remoteUrl);
          active.preflightRepo = repositoryUrl;
          requireOwnedRecord(active, issue.id, [recoveryState]);
          const storedRepo = canonicalRepositoryIdentity(run.repo);
          if (storedRepo !== repositoryUrl) {
            throw new Error(`Stored repository ${storedRepo} does not match ${repositoryUrl}`);
          }
          if (run.repo !== repositoryUrl) {
            requireOwnedRecord(active, issue.id, [recoveryState]);
            run = dependencies.store.transition(issue.id, [recoveryState], recoveryState, {
              repo: repositoryUrl,
            });
          }
          active.preflightStage = "validation";
          try {
            await inspectStoredWorktree(repository.root, run.worktree);
            active.preflightWorktreePath = run.worktree;
            active.worktreeReady = true;
          } catch {
            try {
              active.preflightStage = "worktree";
              worktreePath = await restoreWorktree({
                repoRoot: repository.root,
                worktreeRoot: dependencies.worktreeRoot,
                issueIdentifier: issue.identifier,
                branch: run.branch,
                baseSha: run.baseSha!,
              });
              requireOwnedRecord(active, issue.id, [recoveryState]);
              run = dependencies.store.transition(issue.id, [recoveryState], recoveryState, {
                worktree: worktreePath,
              });
              active.preflightWorktreePath = worktreePath;
              active.worktreeReady = true;
            } catch (error) {
              if (preflightFailure) {
                worktreePath = undefined;
                reuseWorktree = false;
                active.preflightStage = "worktree";
              } else {
                recoveryFailure = preflightFinding(
                  issue,
                  "BLOCKED",
                  `Cannot safely restore ${issue.identifier}'s preflight worktree.`,
                  safeErrorMessage(error),
                );
              }
            }
          }
          worktreePath = recoveryFailure || !active.worktreeReady ? undefined : run.worktree;
          reuseWorktree = Boolean(worktreePath);
        }
        if (
          !recoveryFailure
          && run.baseSha
          && active.worktreeReady
          && !(preflightFailure && ["repository", "fetch"].includes(preflightFailure.stage))
        ) {
          recoveryFailure = await validateRecoveredRun(issue, run);
        }
        const recoveryOwner = ownedRecord(active, issue.id, [run.state]);
        if (!recoveryOwner) return;
        run = recoveryOwner;
        if (recoveryFailure) {
          if (preflightFailure) {
            const detail = recoveryFailure.evidence.map(({ detail }) => detail).join("; ");
            await recordPreflightFailure(run, new Error(detail), "validation", {
              repo: active.preflightRepo ?? run.repo,
              baseSha: run.baseSha,
              worktree: run.worktree,
            });
          } else {
            dependencies.store.transition(issue.id, [run.state], "failed", {
              lastError: compactEvidence(recoveryFailure),
            });
            await dependencies.createAgentActivity(agentSessionId, {
              type: "error",
              body: elicitationBody(recoveryFailure),
            });
          }
          return;
        }
        const recoveredState = run.state;
        const recoveryError = run.lastError;
        run = dependencies.store.transition(issue.id, [recoveredState], "preflight", { lastError: null });
        if (!ownedRecord(active, issue.id, ["preflight"])) {
          const current = dependencies.store.getByIssueId(issue.id);
          if (current?.state === "preflight" && current.linearSessionId === agentSessionId) {
            dependencies.store.transition(issue.id, ["preflight"], recoveredState, {
              lastError: recoveryError,
            });
          }
          return;
        }
        if (
          run.baseSha === null
          || (preflightFailure && ["repository", "fetch"].includes(preflightFailure.stage))
        ) {
          worktreePath = undefined;
          reuseWorktree = false;
        } else if (!reuseWorktree && !preflightFailure) {
          worktreePath = run.worktree;
          reuseWorktree = true;
          active.preflightWorktreePath = run.worktree;
          active.worktreeReady = true;
        }
      } else {
        if (!claim.claimed) {
          await reconcileExisting(issue, agentSessionId, run);
          return;
        }
        requireOwnedRecord(active, issue.id, ["queued"]);
        run = dependencies.store.transition(issue.id, ["queued"], "preflight");
      }

      requireOwnedRecord(active, issue.id, ["preflight"]);
      await continuePreflight(payload, issue, run, active, worktreePath, reuseWorktree);
    } catch (error) {
      if (error instanceof OmpPreflightNotQuiescedError) active.quiescenceError = error;
      if (!(error instanceof OperationOwnershipLostError) && !active.stopped) {
        await recordPreflightFailure(run, error, active.preflightStage, {
          repo: active.preflightRepo,
          baseSha: active.preflightBaseSha,
          worktree: active.preflightWorktreePath,
          verificationCommands: active.preflightVerificationCommands,
        });
      }
    } finally {
      try {
        await finishLatePreflightCleanup(active, issue.id);
      } finally {
        active.resolveQuiesced();
        if (activeRuns.get(issue.id)?.ownerToken === active.ownerToken) activeRuns.delete(issue.id);
      }
    }
  }

  return { abortRunByIssue, handleAgentSessionWebhook, resumePrPending, resumePreflightRun };
}

async function executeProductionIssue(
  payload: AgentSessionWebhook,
  run: RunRecord,
  options: Pick<
    RunOmpImplementationOptions,
    "sessionId" | "onSessionCreated" | "signal" | "verificationCommands"
  >,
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

export async function abortRunByIssue(issueId: string): Promise<void> {
  await getProductionDispatcher().abortRunByIssue(issueId);
}

export async function resumePrPending(record: RunRecord): Promise<void> {
  await getProductionDispatcher().resumePrPending(record);
}

export async function resumePreflightRun(record: RunRecord): Promise<void> {
  await getProductionDispatcher().resumePreflightRun(record);
}

export async function handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void> {
  await getProductionDispatcher().handleAgentSessionWebhook(payload);
}
