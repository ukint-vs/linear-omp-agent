import { mkdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export class CommandError extends Error {
  constructor(
    readonly command: string[],
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`${command[0]} ${command.slice(1).join(" ")} exited ${exitCode}: ${stderr.trim()}`);
    this.name = "CommandError";
  }
}

type CommandResult = { stdout: string; stderr: string; exitCode: number };

async function run(command: string[], cwd: string, allowedExitCodes: number[] = [0]): Promise<CommandResult> {
  const child = Bun.spawn({ cmd: command, cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!allowedExitCodes.includes(exitCode)) throw new CommandError(command, exitCode, stderr);
  return { stdout, stderr, exitCode };
}

function normalizeRemoteUrl(url: URL): string {
  url.username = "";
  url.password = "";
  url.search = "";
  url.hash = "";
  if (url.protocol === "ssh:") url.href = url.href.replace(/^ssh:/, "https:");
  url.pathname = url.pathname.replace(/\/$/, "").replace(/\.git$/, "");
  return url.toString().replace(/\/$/, "");
}

export function canonicalRepositoryUrl(remote: string): string {
  const trimmed = remote.trim();
  const scp = /^(?:([^@/:\s]+)@)?(\[[^\]]+\]|[^@/:\s]+):(.+)$/.exec(trimmed);
  if (
    scp &&
    !trimmed.includes("://") &&
    (Boolean(scp[1]) || scp[2].startsWith("[") || scp[2].includes(".") || scp[2] === "localhost")
  ) {
    return normalizeRemoteUrl(new URL(`https://${scp[2]}/${scp[3]}`));
  }
  try {
    return normalizeRemoteUrl(new URL(trimmed));
  } catch {
    if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(trimmed)) throw new Error("origin URL is invalid");
  }
  return trimmed.replace(/\/$/, "").replace(/\.git$/, "");
}

export type RepositoryInfo = { root: string; remoteUrl: string };

export async function validateRepository(repoRoot: string): Promise<RepositoryInfo> {
  const root = realpathSync(path.resolve(repoRoot));
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`REPO_ROOT is not a directory: ${root}`);
  const topLevel = realpathSync((await run(["git", "rev-parse", "--show-toplevel"], root)).stdout.trim());
  if (topLevel !== root) throw new Error(`REPO_ROOT must be the Git top level: ${root}`);
  const remote = (await run(["git", "remote", "get-url", "origin"], root)).stdout.trim();
  if (!remote) throw new Error(`origin has no URL in ${root}`);
  return { root, remoteUrl: canonicalRepositoryUrl(remote) };
}

export async function validateBranchName(repoRoot: string, branch: string): Promise<void> {
  if (!branch || branch.startsWith("-")) throw new Error(`invalid Linear branch name: ${branch}`);
  await run(["git", "check-ref-format", "--branch", branch], repoRoot);
}

export async function fetchBase(repoRoot: string, baseBranch: string): Promise<string> {
  await validateBranchName(repoRoot, baseBranch);
  await run(["git", "fetch", "--prune", "origin", baseBranch], repoRoot);
  return (await run(["git", "rev-parse", `origin/${baseBranch}`], repoRoot)).stdout.trim();
}

export type CreateWorktreeInput = {
  repoRoot: string;
  worktreeRoot: string;
  issueIdentifier: string;
  branch: string;
  baseBranch: string;
  baseSha: string;
};

export type RestoreWorktreeInput = Omit<CreateWorktreeInput, "baseBranch">;

function validateIssueIdentifier(issueIdentifier: string): void {
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(issueIdentifier)) {
    throw new Error(`invalid Linear issue identifier: ${issueIdentifier}`);
  }
}

function issueWorktreePath(worktreeRoot: string, issueIdentifier: string): string {
  mkdirSync(path.resolve(worktreeRoot), { recursive: true, mode: 0o700 });
  const root = realpathSync(path.resolve(worktreeRoot));
  const worktree = path.resolve(root, issueIdentifier);
  if (path.dirname(worktree) !== root) throw new Error(`worktree escaped WORKTREE_ROOT: ${worktree}`);
  if (statSync(worktree, { throwIfNoEntry: false })) throw new Error(`worktree path already exists: ${worktree}`);
  return worktree;
}

async function requireFullCommit(repoRoot: string, candidate: string): Promise<string> {
  const resolved = (
    await run(["git", "rev-parse", "--verify", `${candidate}^{commit}`], repoRoot)
  ).stdout.trim();
  if (resolved !== candidate) throw new Error(`base SHA must be a full commit ID: ${candidate}`);
  return resolved;
}

async function remoteBranchExists(repoRoot: string, branch: string): Promise<boolean> {
  return (await run(
    ["git", "ls-remote", "--exit-code", "--heads", "origin", `refs/heads/${branch}`],
    repoRoot,
    [0, 2],
  )).exitCode === 0;
}

export async function createIssueWorktree(input: CreateWorktreeInput): Promise<string> {
  validateIssueIdentifier(input.issueIdentifier);
  await validateBranchName(input.repoRoot, input.branch);
  await validateBranchName(input.repoRoot, input.baseBranch);
  const branchExists = await run(
    ["git", "show-ref", "--verify", "--quiet", `refs/heads/${input.branch}`],
    input.repoRoot,
    [0, 1],
  );
  if (branchExists.exitCode === 0) throw new Error(`branch already exists: ${input.branch}`);
  if (await remoteBranchExists(input.repoRoot, input.branch)) {
    throw new Error(`remote branch already exists: ${input.branch}`);
  }
  const baseSha = await requireFullCommit(input.repoRoot, input.baseSha);
  const worktree = issueWorktreePath(input.worktreeRoot, input.issueIdentifier);

  await run([
    "git", "worktree", "add", "--lock", "--reason", `Linear ${input.issueIdentifier}`,
    "-b", input.branch, worktree, baseSha,
  ], input.repoRoot);
  return worktree;
}

export async function restoreIssueWorktree(input: RestoreWorktreeInput): Promise<string> {
  validateIssueIdentifier(input.issueIdentifier);
  await validateBranchName(input.repoRoot, input.branch);
  const baseSha = await requireFullCommit(input.repoRoot, input.baseSha);
  const branchRef = `refs/heads/${input.branch}`;
  const branchExists = await run(
    ["git", "show-ref", "--verify", "--quiet", branchRef],
    input.repoRoot,
    [0, 1],
  );
  if (branchExists.exitCode !== 0) throw new Error(`branch does not exist: ${input.branch}`);
  const branchSha = (await run(["git", "rev-parse", "--verify", `${branchRef}^{commit}`], input.repoRoot)).stdout.trim();
  if (branchSha !== baseSha) {
    throw new Error(`branch ${input.branch} does not match stored base SHA: expected ${baseSha}, got ${branchSha}`);
  }
  if (await remoteBranchExists(input.repoRoot, input.branch)) {
    throw new Error(`remote branch already exists: ${input.branch}`);
  }
  const worktreeList = (await run(["git", "worktree", "list", "--porcelain"], input.repoRoot)).stdout;
  if (worktreeList.split("\n\n").some((entry) => entry.split("\n").includes(`branch ${branchRef}`))) {
    throw new Error(`branch is already checked out in a worktree: ${input.branch}`);
  }
  const worktree = issueWorktreePath(input.worktreeRoot, input.issueIdentifier);
  await run([
    "git", "worktree", "add", "--lock", "--reason", `Linear ${input.issueIdentifier}`,
    worktree, input.branch,
  ], input.repoRoot);
  return worktree;
}

export type WorktreeInspection = {
  path: string;
  branch: string;
  head: string;
  clean: boolean;
  locked: boolean;
  lockReason: string | null;
};
export async function inspectWorktree(repoRoot: string, worktreePath: string): Promise<WorktreeInspection> {
  const resolved = realpathSync(path.resolve(worktreePath));
  const [topLevel, branch, head, status, worktreeList] = await Promise.all([
    run(["git", "rev-parse", "--show-toplevel"], resolved),
    run(["git", "branch", "--show-current"], resolved),
    run(["git", "rev-parse", "HEAD"], resolved),
    run(["git", "status", "--porcelain=v1", "--untracked-files=all"], resolved),
    run(["git", "worktree", "list", "--porcelain"], repoRoot),
  ]);
  if (realpathSync(topLevel.stdout.trim()) !== resolved) throw new Error(`worktree top level mismatch: ${resolved}`);
  const block = worktreeList.stdout.split("\n\n").find((entry) => entry.startsWith(`worktree ${resolved}\n`));
  if (!block) throw new Error(`Git does not recognize worktree: ${resolved}`);
  const lock = /^locked(?: (.*))?$/m.exec(block);
  return {
    path: resolved,
    branch: branch.stdout.trim(),
    head: head.stdout.trim(),
    clean: status.stdout.trim() === "",
    locked: lock !== null,
    lockReason: lock ? lock[1] ?? "" : null,
  };
}

export async function validateImplementedWorktree(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  baseSha: string,
  commit: string,
): Promise<void> {
  const inspection = await inspectWorktree(repoRoot, worktreePath);
  if (!inspection.clean) throw new Error(`implemented worktree is dirty: ${inspection.path}`);
  if (inspection.branch !== branch) {
    throw new Error(`implemented worktree branch mismatch: expected ${branch}, got ${inspection.branch || "(detached HEAD)"}`);
  }
  if (inspection.head !== commit) {
    throw new Error(`implemented worktree commit mismatch: expected ${commit}, got ${inspection.head}`);
  }
  if (inspection.head === baseSha) throw new Error(`implemented worktree did not advance base: HEAD is ${baseSha}`);
  const descendant = await run(["git", "merge-base", "--is-ancestor", baseSha, inspection.head], worktreePath, [0, 1]);
  if (descendant.exitCode !== 0) {
    throw new Error(`implemented worktree commit ${inspection.head} is not a descendant of base ${baseSha}`);
  }
}

export async function pushStoredBranch(repoRoot: string, worktreePath: string, branch: string): Promise<void> {
  const inspection = await inspectWorktree(repoRoot, worktreePath);
  if (inspection.branch !== branch) throw new Error(`refusing to push ${inspection.branch}; stored branch is ${branch}`);
  await run(["git", "push", "--set-upstream", "origin", branch], worktreePath);
}

export type CleanupResult = { removed: boolean; dirty: boolean };

export async function removeCleanWorktree(repoRoot: string, worktreePath: string): Promise<CleanupResult> {
  const inspection = await inspectWorktree(repoRoot, worktreePath);
  if (!inspection.clean) return { removed: false, dirty: true };
  if (inspection.locked) await run(["git", "worktree", "unlock", inspection.path], repoRoot);
  try {
    await run(["git", "worktree", "remove", inspection.path], repoRoot);
  } catch (removeError) {
    if (inspection.locked && statSync(inspection.path, { throwIfNoEntry: false })) {
      const command = ["git", "worktree", "lock"];
      if (inspection.lockReason) command.push("--reason", inspection.lockReason);
      command.push(inspection.path);
      try {
        await run(command, repoRoot);
      } catch (lockError) {
        throw new AggregateError([removeError, lockError], `failed to remove or re-lock worktree: ${inspection.path}`);
      }
    }
    throw removeError;
  }
  return { removed: true, dirty: false };
}

const PullRequestSchema = z.object({
  number: z.number().int().positive(),
  state: z.string(),
  isDraft: z.boolean(),
  headRefName: z.string(),
  headRefOid: z.string().min(1),
  baseRefName: z.string(),
  url: z.string().url(),
  mergedAt: z.string().nullable().optional(),
});

export type PullRequest = z.infer<typeof PullRequestSchema>;

export async function listPullRequests(repoRoot: string, branch: string, baseBranch: string): Promise<PullRequest[]> {
  const result = await run([
    "gh", "pr", "list", "--head", branch, "--base", baseBranch, "--state", "all",
    "--json", "number,state,isDraft,headRefName,headRefOid,baseRefName,url,mergedAt",
  ], repoRoot);
  return z.array(PullRequestSchema).parse(JSON.parse(result.stdout));
}

export type CreatePullRequestInput = {
  repoRoot: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
};

export async function createDraftPullRequest(input: CreatePullRequestInput): Promise<void> {
  await run([
    "gh", "pr", "create", "--draft", "--base", input.baseBranch, "--head", input.branch,
    "--title", input.title, "--body", input.body,
  ], input.repoRoot);
}

export async function getPullRequest(repoRoot: string, number: number): Promise<PullRequest> {
  const result = await run([
    "gh", "pr", "view", String(number),
    "--json", "number,state,isDraft,headRefName,headRefOid,baseRefName,url,mergedAt",
  ], repoRoot);
  return PullRequestSchema.parse(JSON.parse(result.stdout));
}

export async function validatePullRequestHead(
  repoRoot: string,
  number: number,
  implementationCommit: string,
): Promise<PullRequest> {
  const pullRequest = await getPullRequest(repoRoot, number);
  if (pullRequest.headRefOid !== implementationCommit) {
    throw new Error(
      `pull request #${number} head changed: expected ${implementationCommit}, got ${pullRequest.headRefOid}`,
    );
  }
  return pullRequest;
}

export async function markPullRequestReady(
  repoRoot: string,
  number: number,
  implementationCommit: string,
): Promise<void> {
  await validatePullRequestHead(repoRoot, number, implementationCommit);
  await run(["gh", "pr", "ready", String(number)], repoRoot);
}
