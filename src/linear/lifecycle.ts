import { config } from "../config.js";
import { getPullRequest, removeCleanWorktree, type PullRequest } from "../git/repository.js";
import { openBridgeStore, type BridgeStore, type RunRecord, type RunState } from "../state/store.js";

export type IssueWebhookPayload = {
  action: string;
  data: {
    id: string;
    identifier?: string;
    state?: { id?: string; name?: string; type?: string };
  };
};

export type LifecycleDependencies = {
  store: BridgeStore;
  repoRoot: string;
  getPullRequest: typeof getPullRequest;
  removeCleanWorktree: typeof removeCleanWorktree;
};

export type Lifecycle = {
  handleIssueWebhook(payload: IssueWebhookPayload): Promise<void>;
  reconcileStartup(): Promise<void>;
};

type Evidence = { path: string; line: number; detail: string };
type ResumePhase = NonNullable<RunRecord["resumePhase"]>;

const ACTIVE_STATES: RunState[] = ["queued", "preflight", "running", "waiting_for_agent", "pr_open"];

function evidence(classification: string, summary: string, path: string, detail: string): string {
  return JSON.stringify({
    classification,
    summary,
    evidence: [{ path, line: 1, detail } satisfies Evidence],
  });
}

function isCanceled(payload: IssueWebhookPayload): boolean {
  const action = payload.action.trim().toLowerCase();
  const type = payload.data.state?.type?.trim().toLowerCase();
  return action === "cancel" || action === "canceled" || action === "cancelled"
    || type === "canceled" || type === "cancelled";
}

function isRemoved(payload: IssueWebhookPayload): boolean {
  const action = payload.action.trim().toLowerCase();
  return action === "remove" || action === "removed" || action === "delete" || action === "deleted";
}

function isDone(payload: IssueWebhookPayload): boolean {
  return payload.data.state?.type?.trim().toLowerCase() === "completed";
}

function isMerged(pullRequest: PullRequest): boolean {
  return pullRequest.mergedAt != null || pullRequest.state.trim().toUpperCase() === "MERGED";
}

function resumePhaseFor(run: RunRecord): ResumePhase {
  if (run.state === "queued" || run.state === "preflight") return "preflight";
  return run.prNumber === null ? "implementation" : "pr";
}

export function createLifecycle(dependencies: LifecycleDependencies): Lifecycle {
  async function handleIssueWebhook(payload: IssueWebhookPayload): Promise<void> {
    const run = dependencies.store.getByIssueId(payload.data.id);
    if (!run || !ACTIVE_STATES.includes(run.state)) return;

    if (isCanceled(payload) || isRemoved(payload)) {
      const removed = isRemoved(payload);
      dependencies.store.transition(run.linearIssueId, [run.state], "cancelled", {
        resumePhase: null,
        lastError: evidence(
          removed ? "ISSUE_REMOVED" : "CANCELLED",
          removed
            ? "The Linear issue was removed; execution artifacts were retained."
            : "The Linear issue was canceled; execution artifacts were retained.",
          `linear:${run.issueIdentifier}`,
          removed ? "Linear removed the issue" : "Linear workflow state is canceled",
        ),
      });
      return;
    }

    if (!isDone(payload) || run.prNumber === null) return;

    let pullRequest: PullRequest;
    try {
      pullRequest = await dependencies.getPullRequest(dependencies.repoRoot, run.prNumber);
    } catch (error) {
      console.warn("could not confirm merged pull request", {
        issue: run.issueIdentifier,
        pullRequest: run.prNumber,
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (!isMerged(pullRequest)) return;

    const completed = dependencies.store.transition(run.linearIssueId, [run.state], "completed", {
      resumePhase: null,
      lastError: null,
    });
    try {
      // removeCleanWorktree refuses dirty worktrees.
      await dependencies.removeCleanWorktree(dependencies.repoRoot, completed.worktree);
    } catch (error) {
      console.warn("could not remove completed worktree", {
        issue: completed.issueIdentifier,
        worktree: completed.worktree,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function reconcileStartup(): Promise<void> {
    for (const run of dependencies.store.listNonTerminal()) {
      if (run.state !== "queued" && run.state !== "preflight" && run.state !== "running") continue;
      const resumePhase = resumePhaseFor(run);
      try {
        dependencies.store.transition(run.linearIssueId, [run.state], "waiting_for_agent", {
          resumePhase,
          lastError: run.lastError ?? evidence(
            "STARTUP_INTERRUPTED",
            "The bridge restarted before execution completed; explicit continuation is required.",
            `bridge:${run.linearIssueId}`,
            `startup retained the worktree and paused the ${resumePhase} phase`,
          ),
        });
      } catch (error) {
        console.warn("could not pause interrupted Linear execution", {
          issue: run.issueIdentifier,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return { handleIssueWebhook, reconcileStartup };
}

let productionLifecycle: Lifecycle | undefined;

function getProductionLifecycle(): Lifecycle {
  if (productionLifecycle) return productionLifecycle;
  productionLifecycle = createLifecycle({
    store: openBridgeStore(config.BRIDGE_DB_PATH),
    repoRoot: config.REPO_ROOT,
    getPullRequest,
    removeCleanWorktree,
  });
  return productionLifecycle;
}

export async function handleIssueWebhook(payload: IssueWebhookPayload): Promise<void> {
  await getProductionLifecycle().handleIssueWebhook(payload);
}

export async function reconcileStartup(): Promise<void> {
  await getProductionLifecycle().reconcileStartup();
}
