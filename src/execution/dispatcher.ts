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
  pushStoredBranch,
  validateBranchName,
  validateImplementedWorktree,
  validateRepository,
  type RepositoryInfo,
} from "../git/repository.js";
import {
  createAgentActivity,
  getIssueExecutionContext,
  setIssueState,
  type AgentActivityContent,
  type IssueExecutionContext,
} from "../linear/api.js";
import {
  abortOmpSession,
  MAX_LINEAR_BODY_CHARS,
  runOmpImplementation,
  OmpNotQuiescedError,
  type OmpImplementationResult,
  type RunOmpImplementationOptions,
} from "../omp/runner.js";
import { formatElapsed } from "../progress.js";
import {
  openBridgeStore,
  type BridgeStore,
  type ClaimRunResult,
  type RunRecord,
  type RunState,
} from "../state/store.js";
import {
  evaluateCheapIssueGates,
  extractVerificationCommands,
  runOmpPreflight,
  OmpPreflightNotQuiescedError,
  SpecificationPathError,
  validateSpecificationPaths,
  type PreflightResult,
} from "./preflight.js";

type ResumePhase = "preflight" | "implementation" | "pr";

type ActiveRun = {
  agentSessionId: string;
  controller: AbortController;
  lastStartedAtMs: number;
  ownerToken: symbol;
  quiesced: Promise<void>;
  quiescenceError?: Error;
  resolveQuiesced(): void;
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
  inspectWorktree?: typeof inspectWorktree;
  abortOmpSession?: typeof abortOmpSession;
};

export type Dispatcher = {
  abortRunByIssue(issueId: string): Promise<void>;
  handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void>;
};

type StoredEvidence = {
  phase?: string;
  summary?: string;
  detail?: string;
  error?: string;
  verificationCommands?: string[];
  implementation?: OmpImplementationResult;
  result?: OmpImplementationResult;
  preflight?: PreflightResult;
  prNumber?: number | null;
  evidence?: Array<{ path: string; line: number; detail: string }>;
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

function bounded(value: string): string {
  return value.slice(0, MAX_LINEAR_BODY_CHARS);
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

function readEvidence(lastError: string | null): StoredEvidence | undefined {
  if (!lastError) return undefined;
  try {
    const value = JSON.parse(lastError) as StoredEvidence;
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

function evidenceForPhase(
  phase: ResumePhase,
  summary: string,
  detail: string,
  extra: Partial<StoredEvidence> = {},
): StoredEvidence {
  return {
    phase,
    summary,
    detail,
    evidence: [{ path: "bridge", line: 1, detail }],
    ...extra,
  };
}

function elicitationBody(result: {
  classification?: string;
  summary?: string;
  evidence?: readonly { path: string; line: number; detail: string }[];
  specPaths?: readonly string[];
  assumptions?: readonly string[];
}): string {
  const evidence = result.evidence?.map((item) => `- ${item.path}:${item.line} ${item.detail}`).join("\n") || "- None";
  const specPaths = result.specPaths?.map((item) => `- ${item}`).join("\n") || "- None";
  const assumptions = result.assumptions?.map((item) => `- ${item}`).join("\n") || "- None";
  return bounded([
    `${result.classification ?? "WAITING_FOR_AGENT"}: ${result.summary ?? "Explicit continuation is required."}`,
    `Evidence:\n${evidence}`,
    `Specification paths:\n${specPaths}`,
    `Assumptions:\n${assumptions}`,
  ].join("\n\n"));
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

function sameCommands(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((command, index) => command === right[index]);
}

export function createDispatcher(dependencies: DispatcherDependencies): Dispatcher {
  const activeRuns = new Map<string, ActiveRun>();
  const abortSession = dependencies.abortOmpSession ?? abortOmpSession;
  const pushBranch = dependencies.pushStoredBranch ?? pushStoredBranch;
  const queryPullRequests = dependencies.listPullRequests ?? listPullRequests;
  const createPullRequest = dependencies.createDraftPullRequest ?? createDraftPullRequest;
  const inspectStoredWorktree = dependencies.inspectWorktree ?? inspectWorktree;

  function beginActiveRun(issueId: string, agentSessionId: string): ActiveRun | undefined {
    if (activeRuns.has(issueId)) return undefined;
    let resolveQuiesced!: () => void;
    const quiesced = new Promise<void>((resolve) => {
      resolveQuiesced = resolve;
    });
    const active: ActiveRun = {
      agentSessionId,
      controller: new AbortController(),
      lastStartedAtMs: performance.now(),
      ownerToken: Symbol(issueId),
      quiesced,
      resolveQuiesced,
      stopped: false,
    };
    activeRuns.set(issueId, active);
    return active;
  }

  function ownedRecord(
    active: ActiveRun,
    issueId: string,
    states: readonly RunState[],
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
    states: readonly RunState[],
  ): RunRecord {
    const current = ownedRecord(active, issueId, states);
    if (!current) throw new OperationOwnershipLostError();
    return current;
  }

  type ActivityContentWithBody = {
    type: Extract<AgentActivityContent, { body: string }>["type"];
    body: string;
  };

  async function activity(sessionId: string, content: ActivityContentWithBody): Promise<void> {
    try {
      await dependencies.createAgentActivity(sessionId, {
        ...content,
        body: bounded(content.body),
      } as AgentActivityContent);
    } catch (error) {
      console.error("failed to create Linear activity", { message: safeErrorMessage(error) });
    }
  }

  async function waitForAgent(
    issue: IssueExecutionContext,
    expected: RunState[],
    phase: ResumePhase,
    summary: string,
    detail: string,
    extra: Partial<StoredEvidence> = {},
    activityType: "elicitation" | "error" = "elicitation",
  ): Promise<void> {
    const evidence = evidenceForPhase(phase, summary, detail, extra);
    const current = dependencies.store.getByIssueId(issue.id);
    if (!current || !expected.includes(current.state)) return;
    const record = dependencies.store.transition(issue.id, expected, "waiting_for_agent", {
      resumePhase: phase,
      lastError: compactEvidence(evidence),
    });
    await activity(record.linearSessionId, {
      type: activityType,
      body: extra.preflight ? elicitationBody(extra.preflight) : `${summary}\n\n${detail}`,
    });
  }

  async function waitForPreflight(
    issue: IssueExecutionContext,
    result: PreflightResult,
  ): Promise<void> {
    await waitForAgent(
      issue,
      ["preflight"],
      "preflight",
      result.summary,
      result.evidence.map(({ detail }) => detail).join("; ") || result.classification,
      { preflight: result },
    );
  }
  async function continuePreflight(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    active: ActiveRun,
    reuseWorktree: boolean,
  ): Promise<void> {
    let run = requireOwnedRecord(active, issue.id, ["preflight"]);
    const gate = dependencies.evaluateCheapIssueGates(issue);
    if (!gate.ok) {
      await waitForPreflight(issue, gate.result);
      return;
    }

    const verificationCommands = extractVerificationCommands(gate.task.verification);
    if (!verificationCommands.length) {
      await waitForPreflight(issue, preflightFinding(
        issue,
        "UNDERSPECIFIED",
        "Verification must contain at least one executable command.",
        "No canonical command could be extracted from Verification.",
      ));
      return;
    }

    let repository: RepositoryInfo;
    try {
      repository = await dependencies.validateRepository(dependencies.repoRoot);
      requireOwnedRecord(active, issue.id, ["preflight"]);
      await dependencies.validateBranchName(repository.root, issue.branchName);
      requireOwnedRecord(active, issue.id, ["preflight"]);
    } catch (error) {
      if (active.stopped) return;
      await waitForAgent(
        issue,
        ["preflight"],
        "preflight",
        "Repository preflight failed.",
        safeErrorMessage(error),
        { verificationCommands },
        "error",
      );
      return;
    }

    const repositoryUrl = canonicalRepositoryIdentity(repository.remoteUrl);
    if (run.baseSha) {
      if (canonicalRepositoryIdentity(run.repo) !== repositoryUrl) {
        await waitForAgent(
          issue,
          ["preflight"],
          "preflight",
          "Stored repository does not match the configured repository.",
          `Expected ${repositoryUrl}, found ${canonicalRepositoryIdentity(run.repo)}.`,
          { verificationCommands },
          "error",
        );
        return;
      }
      if (run.baseBranch !== dependencies.baseBranch || run.branch !== issue.branchName) {
        await waitForAgent(
          issue,
          ["preflight"],
          "preflight",
          "Stored execution inputs no longer match the issue.",
          `Expected ${dependencies.baseBranch}/${issue.branchName}; found ${run.baseBranch}/${run.branch}.`,
          { verificationCommands },
          "error",
        );
        return;
      }
    } else {
      run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
        repo: repositoryUrl,
        baseBranch: dependencies.baseBranch,
        branch: issue.branchName,
        resumePhase: null,
      });
      requireOwnedRecord(active, issue.id, ["preflight"]);
      const baseSha = await dependencies.fetchBase(repository.root, dependencies.baseBranch);
      requireOwnedRecord(active, issue.id, ["preflight"]);
      run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
        baseSha,
      });
    }

    let worktreePath = run.worktree;
    if (run.baseSha && reuseWorktree) {
      try {
        const inspection = await inspectStoredWorktree(repository.root, worktreePath);
        if (
          inspection.path !== path.resolve(worktreePath)
          || inspection.branch !== run.branch
          || !inspection.clean
          || !inspection.locked
          || inspection.lockReason !== `Linear ${issue.identifier}`
        ) {
          await waitForAgent(
            issue,
            ["preflight"],
            "preflight",
            "The preserved preflight worktree is not safe to reuse.",
            "Stored worktree metadata, branch, cleanliness, or lock does not match the durable run.",
            { verificationCommands },
            "error",
          );
          return;
        }
      } catch (inspectionError) {
        try {
          worktreePath = await dependencies.createIssueWorktree({
            repoRoot: repository.root,
            worktreeRoot: dependencies.worktreeRoot,
            issueIdentifier: issue.identifier,
            branch: issue.branchName,
            baseBranch: dependencies.baseBranch,
            baseSha: run.baseSha,
          });
          run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
            worktree: worktreePath,
          });
        } catch (createError) {
          await waitForAgent(
            issue,
            ["preflight"],
            "preflight",
            "The preserved preflight worktree is not safe to reuse.",
            `${safeErrorMessage(inspectionError)}; ${safeErrorMessage(createError)}`,
            { verificationCommands },
            "error",
          );
          return;
        }
      }
    } else {
      worktreePath = await dependencies.createIssueWorktree({
        repoRoot: repository.root,
        worktreeRoot: dependencies.worktreeRoot,
        issueIdentifier: issue.identifier,
        branch: issue.branchName,
        baseBranch: dependencies.baseBranch,
        baseSha: run.baseSha!,
      });
      run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
        worktree: worktreePath,
      });
    }

    requireOwnedRecord(active, issue.id, ["preflight"]);
    let specPaths: string[];
    try {
      specPaths = await dependencies.validateSpecificationPaths(worktreePath, gate.task.specification);
    } catch (error) {
      if (error instanceof SpecificationPathError) {
        await waitForPreflight(issue, preflightFinding(
          issue,
          "BLOCKED",
          "A referenced specification path cannot be validated.",
          error.message,
        ));
      } else if (!active.stopped) {
        await waitForAgent(
          issue,
          ["preflight"],
          "preflight",
          "Specification validation failed.",
          safeErrorMessage(error),
          { verificationCommands },
          "error",
        );
      }
      return;
    }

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
      await waitForPreflight(issue, preflight);
      return;
    }

    const finalIssue = await dependencies.getIssueExecutionContext(issue.identifier);
    requireOwnedRecord(active, issue.id, ["preflight"]);
    const finalGate = dependencies.evaluateCheapIssueGates(finalIssue);
    if (!finalGate.ok) {
      await waitForPreflight(finalIssue, finalGate.result);
      return;
    }
    const finalCommands = extractVerificationCommands(finalGate.task.verification);
    if (!sameCommands(finalCommands, verificationCommands)) {
      await waitForPreflight(finalIssue, preflightFinding(
        finalIssue,
        "BLOCKED",
        "The Verification contract changed during preflight.",
        "Retry after the issue's ordered Verification commands are stable.",
      ));
      return;
    }
    const startedStates = finalIssue.teamStates.filter((state) => state.type === "started");
    if (startedStates.length !== 1) {
      await waitForPreflight(finalIssue, preflightFinding(
        finalIssue,
        "BLOCKED",
        "Linear team must have exactly one started workflow state.",
        `Expected one started state; found ${startedStates.length}.`,
      ));
      return;
    }

    const implementationEvidence = evidenceForPhase(
      "implementation",
      "Preflight passed; implementation is ready to run.",
      "Explicit implementation continuation is available if the OMP turn needs input.",
      { verificationCommands },
    );
    run = dependencies.store.transition(issue.id, ["preflight"], "preflight", {
      lastError: compactEvidence(implementationEvidence),
      resumePhase: null,
    });
    requireOwnedRecord(active, issue.id, ["preflight"]);
    try {
      await dependencies.setIssueState(finalIssue.id, startedStates[0]!.id);
      requireOwnedRecord(active, issue.id, ["preflight"]);
      run = dependencies.store.transition(issue.id, ["preflight"], "running", {
        lastError: compactEvidence(implementationEvidence),
        resumePhase: null,
      });
    } catch (error) {
      if (active.stopped || error instanceof OperationOwnershipLostError) return;
      await waitForAgent(
        finalIssue,
        ["preflight"],
        "preflight",
        "Linear was updated, but durable execution did not advance to running.",
        safeErrorMessage(error),
        { verificationCommands },
        "error",
      );
      return;
    }
    await executeImplementation(payload, finalIssue, run, verificationCommands, active);
  }

  async function executeImplementation(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    run: RunRecord,
    verificationCommands: string[],
    active: ActiveRun,
  ): Promise<void> {
    try {
      const current = requireOwnedRecord(active, issue.id, ["running"]);
      const result = await dependencies.executeReadyIssue(payload, current, {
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
      requireOwnedRecord(active, issue.id, ["running"]);

      if (result.outcome === "WAITING_FOR_AGENT") {
        await waitForAgent(
          issue,
          ["running"],
          "implementation",
          result.summary,
          result.error ?? "OMP requested explicit continuation.",
          { result, verificationCommands },
        );
        return;
      }
      if (result.outcome === "FAILED") {
        await waitForAgent(
          issue,
          ["running"],
          "implementation",
          result.summary,
          result.error ?? "OMP implementation failed.",
          { result, verificationCommands },
          "error",
        );
        return;
      }

      const returnedCommands = result.verification.map(({ command }) => command);
      if (!sameCommands(returnedCommands, verificationCommands)) {
        await waitForAgent(
          issue,
          ["running"],
          "implementation",
          "Implementation verification did not match preflight.",
          `Expected ${JSON.stringify(verificationCommands)}, got ${JSON.stringify(returnedCommands)}.`,
          { result, verificationCommands },
          "error",
        );
        return;
      }
      const failedVerification = result.verification.find(({ exitCode }) => exitCode !== 0);
      if (!result.verification.length || failedVerification) {
        await waitForAgent(
          issue,
          ["running"],
          "implementation",
          "Implementation verification failed.",
          failedVerification
            ? `${failedVerification.command} exited ${failedVerification.exitCode}: ${failedVerification.summary}`
            : "IMPLEMENTED returned no verification evidence.",
          { result, verificationCommands },
          "error",
        );
        return;
      }
      if (!result.commit) {
        await waitForAgent(
          issue,
          ["running"],
          "implementation",
          "Implementation did not return a commit.",
          "IMPLEMENTED result is missing its commit.",
          { result, verificationCommands },
          "error",
        );
        return;
      }

      const owned = requireOwnedRecord(active, issue.id, ["running"]);
      if (!owned.baseSha) throw new Error("Stored base SHA is missing");
      await dependencies.validateImplementedWorktree(
        dependencies.repoRoot,
        owned.worktree,
        owned.branch,
        owned.baseSha,
        result.commit,
      );
      requireOwnedRecord(active, issue.id, ["running"]);
      const prEvidence = evidenceForPhase(
        "pr",
        "Implementation is validated; draft pull request processing is pending.",
        "The exact implementation result and verification commands are retained for explicit PR continuation.",
        { implementation: result, verificationCommands },
      );
      const readyForPr = dependencies.store.transition(issue.id, ["running"], "running", {
        lastError: compactEvidence(prEvidence),
        resumePhase: null,
      });
      await handlePullRequest(readyForPr, issue, result, verificationCommands, active);
    } catch (error) {
      if (error instanceof OmpNotQuiescedError) active.quiescenceError = error;
      if (active.stopped || error instanceof OperationOwnershipLostError) return;
      const detail = safeErrorMessage(error);
      await waitForAgent(
        issue,
        ["running"],
        "implementation",
        "OMP implementation failed before producing a usable result.",
        detail,
        { verificationCommands },
        "error",
      );
      await activity(
        dependencies.store.getByIssueId(issue.id)?.linearSessionId ?? active.agentSessionId,
        { type: "error", body: crashActivityBody(new Error(detail), elapsedSince(active.lastStartedAtMs)) },
      );
    }
  }

  async function handlePullRequest(
    run: RunRecord,
    issue: IssueExecutionContext,
    implementation: OmpImplementationResult,
    verificationCommands: string[],
    active: ActiveRun,
  ): Promise<void> {
    let pullRequestNumber = run.prNumber;
    try {
      const current = requireOwnedRecord(active, issue.id, ["running"]);
      if (!current.baseSha) throw new Error("Stored base SHA is missing");
      if (!implementation.commit) throw new Error("IMPLEMENTED result is missing its commit");
      await dependencies.validateImplementedWorktree(
        dependencies.repoRoot,
        current.worktree,
        current.branch,
        current.baseSha,
        implementation.commit,
      );
      requireOwnedRecord(active, issue.id, ["running"]);
      if (dependencies.inspectWorktree) {
        const inspection = await dependencies.inspectWorktree(dependencies.repoRoot, current.worktree);
        if (inspection.head !== implementation.commit) {
          throw new Error(`implementation HEAD changed before push: expected ${implementation.commit}, got ${inspection.head}`);
        }
      }
      requireOwnedRecord(active, issue.id, ["running"]);
      await pushBranch(dependencies.repoRoot, current.worktree, current.branch);

      let pullRequests = (await queryPullRequests(
        dependencies.repoRoot,
        current.branch,
        current.baseBranch,
      )).filter((pullRequest) =>
        pullRequest.headRefName === current.branch && pullRequest.baseRefName === current.baseBranch,
      );
      if (pullRequests.length > 1) {
        throw new Error(`expected at most one pull request for ${current.branch} -> ${current.baseBranch}; found ${pullRequests.length}`);
      }
      if (pullRequests.length === 0) {
        await createPullRequest({
          repoRoot: dependencies.repoRoot,
          branch: current.branch,
          baseBranch: current.baseBranch,
          title: `${issue.identifier}: ${issue.title}`,
          body: issue.url,
        });
        requireOwnedRecord(active, issue.id, ["running"]);
        pullRequests = (await queryPullRequests(
          dependencies.repoRoot,
          current.branch,
          current.baseBranch,
        )).filter((pullRequest) =>
          pullRequest.headRefName === current.branch && pullRequest.baseRefName === current.baseBranch,
        );
      }
      if (pullRequests.length !== 1) {
        throw new Error(`expected exactly one pull request for ${current.branch} -> ${current.baseBranch}; found ${pullRequests.length}`);
      }
      const pullRequest = pullRequests[0]!;
      pullRequestNumber = pullRequest.number;
      if (pullRequest.state !== "OPEN") {
        throw new Error(`pull request #${pullRequest.number} is not OPEN (state=${pullRequest.state})`);
      }
      if (!pullRequest.isDraft) {
        throw new Error(`pull request #${pullRequest.number} is not a draft`);
      }
      if (pullRequest.headRefOid !== implementation.commit) {
        throw new Error(
          `pull request #${pullRequest.number} head mismatch: expected ${implementation.commit}, got ${pullRequest.headRefOid}`,
        );
      }
      const opened = dependencies.store.transition(issue.id, ["running"], "pr_open", {
        prNumber: pullRequest.number,
        resumePhase: null,
        lastError: null,
      });
      await activity(opened.linearSessionId, {
        type: "response",
        body: `Draft PR #${pullRequest.number} opened for ${issue.identifier}: ${pullRequest.url}`,
      });
    } catch (error) {
      if (error instanceof OmpNotQuiescedError) active.quiescenceError = error;
      if (error instanceof OperationOwnershipLostError || active.stopped) return;
      const detail = safeErrorMessage(error);
      const current = dependencies.store.getByIssueId(issue.id);
      if (current?.linearSessionId !== run.linearSessionId || current.state !== "running") return;
      const evidence = evidenceForPhase(
        "pr",
        pullRequestNumber
          ? `Draft PR #${pullRequestNumber} requires explicit continuation.`
          : "Draft pull request processing requires explicit continuation.",
        detail,
        {
          implementation,
          verificationCommands,
          ...(pullRequestNumber === null ? {} : { prNumber: pullRequestNumber }),
          error: detail,
        },
      );
      dependencies.store.transition(issue.id, ["running"], "waiting_for_agent", {
        resumePhase: "pr",
        prNumber: pullRequestNumber,
        lastError: compactEvidence(evidence),
      });
      await activity(current.linearSessionId, {
        type: "elicitation",
        body: `${evidence.summary}\n\n${detail}`,
      });
    }
  }

  async function quiesceRun(
    issueId: string,
    fallbackSessionId?: string,
  ): Promise<{ aborted: boolean; abortError?: Error }> {
    const active = activeRuns.get(issueId);
    if (active) {
      active.stopped = true;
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

  async function stopOwnedRun(run: RunRecord | undefined, sessionId: string): Promise<boolean> {
    const { aborted, abortError } = await quiesceRun(run?.linearIssueId ?? "", sessionId);
    if (!run) return aborted;
    const current = dependencies.store.getByIssueId(run.linearIssueId);
    if (!current || current.linearSessionId !== sessionId || current.state === "completed" || current.state === "cancelled") {
      return aborted;
    }
    const detail = abortError
      ? `Stop requested; OMP abort reported: ${safeErrorMessage(abortError)}`
      : "Execution quiesced after its owning Agent Session requested a stop.";
    dependencies.store.transition(run.linearIssueId, [current.state], "cancelled", {
      resumePhase: null,
      lastError: compactEvidence({ phase: "cancelled", summary: "Stopped by user.", detail }),
    });
    return aborted;
  }

  async function resumeWaitingRun(
    payload: AgentSessionWebhook,
    issue: IssueExecutionContext,
    record: RunRecord,
    active: ActiveRun,
  ): Promise<void> {
    const phase = record.resumePhase as ResumePhase | null;
    if (!phase || !["preflight", "implementation", "pr"].includes(phase)) {
      await activity(record.linearSessionId, {
        type: "error",
        body: `${issue.identifier} has no recorded continuation phase; no work was resumed.`,
      });
      return;
    }

    if (phase === "preflight") {
      const preflight = dependencies.store.transition(issue.id, ["waiting_for_agent"], "preflight", {
        resumePhase: "preflight",
        lastError: null,
      });
      await continuePreflight(payload, issue, active, true);
      return;
    }

    if (issue.state.type !== "started") {
      await activity(record.linearSessionId, {
        type: "elicitation",
        body: `${issue.identifier} cannot resume ${phase} until Linear is In Progress.`,
      });
      return;
    }

    const evidence = readEvidence(record.lastError);
    const verificationCommands = evidence?.verificationCommands ?? [];
    if (!verificationCommands.length) {
      await waitForAgent(
        issue,
        ["waiting_for_agent"],
        phase,
        `Cannot resume ${phase} without the recorded Verification commands.`,
        "The prior durable result did not include canonical Verification commands.",
        {},
        "error",
      );
      return;
    }

    const running = dependencies.store.transition(issue.id, ["waiting_for_agent"], "running", {
      resumePhase: null,
      lastError: record.lastError,
    });
    if (phase === "implementation") {
      await executeImplementation(payload, issue, running, verificationCommands, active);
      return;
    }
    const implementation = evidence?.implementation ?? evidence?.result;
    if (!implementation || implementation.outcome !== "IMPLEMENTED") {
      await waitForAgent(
        issue,
        ["running"],
        "pr",
        "Cannot resume pull request processing without the implementation result.",
        "The prior implementation evidence is missing or invalid.",
        { verificationCommands },
        "error",
      );
      return;
    }
    await handlePullRequest(running, issue, implementation, verificationCommands, active);
  }

  async function handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void> {
    const agentSessionId = payload.agentSession?.id;
    if (!agentSessionId) {
      console.warn("agent session webhook missing agentSession.id");
      return;
    }

    const ownedRun = dependencies.store.getBySessionId(agentSessionId);
    const ownedActive = ownedRun ? activeRuns.get(ownedRun.linearIssueId) : undefined;
    if (isStopPayload(payload)) {
      const aborted = await stopOwnedRun(ownedRun, agentSessionId);
      await activity(agentSessionId, {
        type: "error",
        body: stopActivityBody(aborted, elapsedSince(ownedActive?.lastStartedAtMs)),
      });
      return;
    }

    if (payload.action !== "created" && payload.action !== "prompted") return;
    if (ownedActive) {
      await activity(agentSessionId, {
        type: "thought",
        body: "OMP is still active; retry after the current operation settles.",
      });
      return;
    }

    const issueIdentifier = payload.agentSession?.issue?.identifier ?? ownedRun?.issueIdentifier;
    if (!issueIdentifier) {
      await activity(agentSessionId, {
        type: "error",
        body: "Agent Session webhook is missing an attached Linear issue identifier.",
      });
      return;
    }
    const issue = await dependencies.getIssueExecutionContext(issueIdentifier);
    const existingActive = activeRuns.get(issue.id);
    if (existingActive) {
      await activity(agentSessionId, {
        type: "thought",
        body: "OMP is still active; retry after the current operation settles.",
      });
      return;
    }

    const existing = dependencies.store.getByIssueId(issue.id);
    if (payload.action === "prompted" && !existing) {
      await activity(agentSessionId, {
        type: "error",
        body: `${issue.identifier} has no recorded continuation; no run was started.`,
      });
      return;
    }
    let claim: ClaimRunResult;
    try {
      claim = dependencies.store.claimRun({
        linearIssueId: issue.id,
        linearSessionId: agentSessionId,
        issueIdentifier: issue.identifier,
        repo: dependencies.repoRoot,
        baseBranch: dependencies.baseBranch,
        worktree: path.resolve(dependencies.worktreeRoot, issue.identifier),
        branch: issue.branchName,
        recover: payload.action === "prompted",
      });
    } catch (error) {
      await activity(agentSessionId, {
        type: "error",
        body: `${issue.identifier} could not be claimed: ${safeErrorMessage(error)}`,
      });
      return;
    }
    if (claim.conflict) {
      await activity(agentSessionId, {
        type: "thought",
        body: `${issue.identifier} is already owned by another Agent Session in state ${claim.record.state}.`,
      });
      return;
    }

    if (payload.action === "created" && !claim.claimed) {
      await activity(agentSessionId, {
        type: "thought",
        body: `${issue.identifier} is already in durable state ${claim.record.state}; no automatic replay was started.`,
      });
      return;
    }
    if (payload.action === "prompted" && claim.record.state !== "waiting_for_agent") {
      await activity(agentSessionId, {
        type: "thought",
        body: `${issue.identifier} is in durable state ${claim.record.state}; no continuation was started.`,
      });
      return;
    }

    const active = beginActiveRun(issue.id, agentSessionId);
    if (!active) {
      await activity(agentSessionId, {
        type: "thought",
        body: "OMP is still active; retry after the current operation settles.",
      });
      return;
    }

    try {
      let run = claim.record;
      if (payload.action === "prompted") {
        await resumeWaitingRun(payload, issue, run, active);
      } else {
        run = dependencies.store.transition(issue.id, ["queued"], "preflight", {
          resumePhase: null,
          lastError: null,
        });
        await continuePreflight(payload, issue, active, false);
      }
    } catch (error) {
      if (error instanceof OmpPreflightNotQuiescedError) active.quiescenceError = error;
      if (error instanceof OperationOwnershipLostError || active.stopped) return;
      const phase: ResumePhase = payload.action === "prompted"
        ? ((claim.record.resumePhase as ResumePhase | null) ?? "preflight")
        : "preflight";
      const current = dependencies.store.getByIssueId(issue.id);
      if (current && current.linearSessionId === agentSessionId && ["preflight", "running"].includes(current.state)) {
        await waitForAgent(
          issue,
          [current.state as "preflight" | "running"],
          phase,
          `OMP ${phase} operation failed before completion.`,
          safeErrorMessage(error),
          {},
          "error",
        );
      }
    } finally {
      active.resolveQuiesced();
      if (activeRuns.get(issue.id)?.ownerToken === active.ownerToken) activeRuns.delete(issue.id);
    }
  }

  async function abortRunByIssue(issueId: string): Promise<void> {
    const { abortError } = await quiesceRun(issueId);
    if (abortError) throw abortError;
  }

  return { abortRunByIssue, handleAgentSessionWebhook };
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
  await createAgentActivity(agentSessionId, {
    type: "thought",
    body: `OMP received ${issueLabel(payload)} and started working.`,
  }).catch((error: Error) => {
    console.error("failed to create start activity", { agentSessionId, message: error.message });
  });
  return runOmpImplementation(payload, run.worktree, options);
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
    evaluateCheapIssueGates,
    validateSpecificationPaths,
    runOmpPreflight,
    validateImplementedWorktree,
    pushStoredBranch,
    listPullRequests,
    createDraftPullRequest,
    inspectWorktree,
    executeReadyIssue: executeProductionIssue,
  });
  return productionDispatcher;
}

export async function abortRunByIssue(issueId: string): Promise<void> {
  await getProductionDispatcher().abortRunByIssue(issueId);
}

export async function handleAgentSessionWebhook(payload: AgentSessionWebhook): Promise<void> {
  await getProductionDispatcher().handleAgentSessionWebhook(payload);
}
