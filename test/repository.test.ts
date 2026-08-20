import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import {
  canonicalRepositoryUrl,
  createIssueWorktree,
  fetchBase,
  inspectWorktree,
  listPullRequests,
  markPullRequestReady,
  pushStoredBranch,
  removeCleanWorktree,
  restoreIssueWorktree,
  validateRepository,
  validateImplementedWorktree,
} from "../src/git/repository.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepository() {
  const directory = mkdtempSync(path.join(tmpdir(), "linear-omp-git-"));
  const origin = path.join(directory, "origin.git");
  const repoRoot = path.join(directory, "repo");
  const worktreeRoot = path.join(directory, "worktrees");
  directories.push(directory);

  execFileSync("git", ["init", "--bare", origin]);
  execFileSync("git", ["init", repoRoot]);
  git(repoRoot, "config", "user.name", "Test User");
  git(repoRoot, "config", "user.email", "test@example.com");
  writeFileSync(path.join(repoRoot, "README.md"), "base\n");
  git(repoRoot, "add", "README.md");
  git(repoRoot, "commit", "-m", "base");
  git(repoRoot, "branch", "-M", "main");
  git(repoRoot, "remote", "add", "origin", origin);
  git(repoRoot, "push", "-u", "origin", "main");

  return { directory, origin, repoRoot, worktreeRoot };
}

async function createImplementedWorktree(branch = "rem-8-implemented") {
  const repository = createRepository();
  const baseSha = await fetchBase(repository.repoRoot, "main");
  const worktree = await createIssueWorktree({
    repoRoot: repository.repoRoot,
    worktreeRoot: repository.worktreeRoot,
    issueIdentifier: "REM-8",
    branch,
    baseBranch: "main",
    baseSha,
  });
  writeFileSync(path.join(worktree, "implemented.txt"), "implemented\n");
  git(worktree, "add", "implemented.txt");
  git(worktree, "commit", "-m", "implement issue");
  return { ...repository, baseSha, branch, commit: git(worktree, "rev-parse", "HEAD"), worktree };
}

async function createRemovedPreflightWorktree(branch = "rem-8-preflight") {
  const repository = createRepository();
  const baseSha = await fetchBase(repository.repoRoot, "main");
  const worktree = await createIssueWorktree({
    repoRoot: repository.repoRoot,
    worktreeRoot: repository.worktreeRoot,
    issueIdentifier: "REM-8",
    branch,
    baseBranch: "main",
    baseSha,
  });
  assert.deepEqual(await removeCleanWorktree(repository.repoRoot, worktree), {
    removed: true,
    dirty: false,
  });
  return { ...repository, baseSha, branch, worktree };
}

function installFakeGh(directory: string): { bin: string; log: string; response: string } {
  const bin = path.join(directory, "bin");
  const log = path.join(directory, "gh.log");
  const response = path.join(directory, "gh-response.json");
  mkdirSync(bin);
  const executable = path.join(bin, "gh");
  writeFileSync(executable, `#!/bin/sh
printf '%s\\n' "$*" >> "$GH_LOG"
case "$1:$2" in
  pr:list|pr:view) cat "$GH_RESPONSE" ;;
  pr:ready) exit 0 ;;
  *) exit 64 ;;
esac
`);
  chmodSync(executable, 0o755);
  return { bin, log, response };
}

test("fetches origin base and creates one locked issue worktree", async () => {
  const { origin, repoRoot, worktreeRoot } = createRepository();
  const repository = await validateRepository(repoRoot);
  const baseSha = await fetchBase(repoRoot, "main");
  const worktree = await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch: "rem-8-execution-bridge",
    baseBranch: "main",
    baseSha,
  });
  const inspection = await inspectWorktree(repoRoot, worktree);

  assert.equal(repository.root, realpathSync(repoRoot));
  assert.equal(repository.remoteUrl, origin.replace(/\.git$/, ""));
  assert.equal(baseSha, git(repoRoot, "rev-parse", "origin/main"));
  assert.deepEqual(inspection, {
    path: worktree,
    branch: "rem-8-execution-bridge",
    head: baseSha,
    clean: true,
    locked: true,
    lockReason: "Linear REM-8",
  });
});

test("removes HTTPS userinfo from canonical repository identity", async () => {
  const { repoRoot } = createRepository();
  git(
    repoRoot,
    "remote",
    "set-url",
    "origin",
    "HTTPS://bridge-user:s3cr%40t@github.com/ukint-vs/linear-omp-agent.git?access_token=also-secret#ignored",
  );

  const repository = await validateRepository(repoRoot);

  assert.equal(repository.remoteUrl, "https://github.com/ukint-vs/linear-omp-agent");
  assert.doesNotMatch(JSON.stringify(repository), /bridge-user|s3cr|40t|access_token|also-secret/);
});

test("canonicalizes already-canonical repository identities idempotently", () => {
  const canonical = "https://github.com/ukint-vs/linear-omp-agent";

  assert.equal(canonicalRepositoryUrl(canonical), canonical);
  assert.equal(canonicalRepositoryUrl(canonicalRepositoryUrl(canonical)), canonical);
});

test("migrates legacy credential-bearing repository identities without Git access", () => {
  const canonical = "https://github.com/ukint-vs/linear-omp-agent";
  const legacy = "HTTPS://bridge-user:s3cr%40t@github.com/ukint-vs/linear-omp-agent.git?access_token=also-secret#ignored";

  assert.equal(canonicalRepositoryUrl(legacy), canonical);
  assert.equal(canonicalRepositoryUrl(legacy), canonicalRepositoryUrl(canonical));
  assert.equal(canonicalRepositoryUrl(canonicalRepositoryUrl(legacy)), canonical);
});

test("removes HTTP userinfo, query, and fragment from canonical repository identity", async () => {
  const { repoRoot } = createRepository();
  git(
    repoRoot,
    "remote",
    "set-url",
    "origin",
    "HTTP://bridge-user:s3cr%40t@example.com/ukint-vs/linear-omp-agent.git?access_token=also-secret#ignored",
  );

  const repository = await validateRepository(repoRoot);

  assert.equal(repository.remoteUrl, "http://example.com/ukint-vs/linear-omp-agent");
  assert.doesNotMatch(JSON.stringify(repository), /bridge-user|s3cr|40t|access_token|also-secret|ignored/);
});

test("removes SSH userinfo, query, and fragment from canonical repository identity", async () => {
  const { repoRoot } = createRepository();
  git(
    repoRoot,
    "remote",
    "set-url",
    "origin",
    "ssh://deploy-user:ssh%40secret@example.com/ukint-vs/linear-omp-agent.git?token=also-secret#ignored",
  );

  const repository = await validateRepository(repoRoot);

  assert.equal(repository.remoteUrl, "https://example.com/ukint-vs/linear-omp-agent");
  assert.doesNotMatch(JSON.stringify(repository), /deploy-user|ssh|40secret|token=|also-secret|ignored/);
});

test("canonicalizes SCP origins without preserving userinfo", async () => {
  const { repoRoot } = createRepository();
  git(
    repoRoot,
    "remote",
    "set-url",
    "origin",
    "deploy-user@example.com:ukint-vs/linear-omp-agent.git?token=also-secret#ignored",
  );

  const repository = await validateRepository(repoRoot);

  assert.equal(repository.remoteUrl, "https://example.com/ukint-vs/linear-omp-agent");
  assert.doesNotMatch(JSON.stringify(repository), /deploy-user|token=|also-secret|ignored/);
});

test("canonicalizes userless SCP origins", async () => {
  const { repoRoot } = createRepository();
  git(
    repoRoot,
    "remote",
    "set-url",
    "origin",
    "github.com:ukint-vs/linear-omp-agent.git?token=also-secret#ignored",
  );

  const repository = await validateRepository(repoRoot);

  assert.equal(repository.remoteUrl, "https://github.com/ukint-vs/linear-omp-agent");
  assert.doesNotMatch(JSON.stringify(repository), /token=|also-secret|ignored/);
});

test("canonicalizes bracketed IPv6 SCP origins", async () => {
  const { repoRoot } = createRepository();
  git(
    repoRoot,
    "remote",
    "set-url",
    "origin",
    "git@[2001:db8::1]:ukint-vs/linear-omp-agent.git?token=also-secret#ignored",
  );

  const repository = await validateRepository(repoRoot);

  assert.equal(repository.remoteUrl, "https://[2001:db8::1]/ukint-vs/linear-omp-agent");
  assert.doesNotMatch(JSON.stringify(repository), /git@|token=|also-secret|ignored/);
});

test("refuses branch collisions instead of replacing existing history", async () => {
  const { repoRoot, worktreeRoot } = createRepository();
  const baseSha = await fetchBase(repoRoot, "main");
  await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch: "rem-8-execution-bridge",
    baseBranch: "main",
    baseSha,
  });

  await assert.rejects(
    createIssueWorktree({
      repoRoot,
      worktreeRoot,
      issueIdentifier: "REM-9",
      branch: "rem-8-execution-bridge",
      baseBranch: "main",
      baseSha,
    }),
    /branch already exists/,
  );
});

test("creates from the captured base SHA even after origin/main moves", async () => {
  const { repoRoot, worktreeRoot } = createRepository();
  const baseSha = await fetchBase(repoRoot, "main");
  writeFileSync(path.join(repoRoot, "later.txt"), "later\n");
  git(repoRoot, "add", "later.txt");
  git(repoRoot, "commit", "-m", "move main");
  git(repoRoot, "push", "origin", "main");
  assert.notEqual(git(repoRoot, "rev-parse", "origin/main"), baseSha);

  const worktree = await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch: "rem-8-captured-base",
    baseBranch: "main",
    baseSha,
  });

  assert.equal(git(worktree, "rev-parse", "HEAD"), baseSha);
});

test("refuses a feature branch that exists only on origin", async () => {
  const { repoRoot, worktreeRoot } = createRepository();
  const baseSha = await fetchBase(repoRoot, "main");
  const branch = "rem-8-remote-only";
  git(repoRoot, "push", "origin", `main:refs/heads/${branch}`);
  assert.throws(() => git(repoRoot, "rev-parse", "--verify", `refs/heads/${branch}`));

  await assert.rejects(
    createIssueWorktree({
      repoRoot,
      worktreeRoot,
      issueIdentifier: "REM-8",
      branch,
      baseBranch: "main",
      baseSha,
    }),
    /branch already exists/,
  );
  assert.equal(existsSync(path.join(worktreeRoot, "REM-8")), false);
});

test("rejects revision-like base values instead of resolving them", async () => {
  const { repoRoot, worktreeRoot } = createRepository();

  await assert.rejects(
    createIssueWorktree({
      repoRoot,
      worktreeRoot,
      issueIdentifier: "REM-8",
      branch: "rem-8-invalid-base",
      baseBranch: "main",
      baseSha: "origin/main",
    }),
    (error) => error instanceof Error && error.message === "base SHA must be a full commit ID: origin/main",
  );
  assert.equal(existsSync(path.join(worktreeRoot, "REM-8")), false);
});

test("validates clean implemented work on the exact branch and commit ahead of its base", async () => {
  const { repoRoot, worktree, branch, baseSha, commit } = await createImplementedWorktree();

  await validateImplementedWorktree(repoRoot, worktree, branch, baseSha, commit);
});

test("rejects dirty implemented worktrees", async () => {
  const { repoRoot, worktree, branch, baseSha, commit } = await createImplementedWorktree();
  writeFileSync(path.join(worktree, "dirty.txt"), "dirty\n");

  await assert.rejects(
    validateImplementedWorktree(repoRoot, worktree, branch, baseSha, commit),
    new Error(`implemented worktree is dirty: ${worktree}`),
  );
});

test("rejects a branch or commit that does not match the implemented worktree", async () => {
  const { repoRoot, worktree, branch, baseSha, commit } = await createImplementedWorktree();

  await assert.rejects(
    validateImplementedWorktree(repoRoot, worktree, "another-branch", baseSha, commit),
    new Error(`implemented worktree branch mismatch: expected another-branch, got ${branch}`),
  );
  await assert.rejects(
    validateImplementedWorktree(repoRoot, worktree, branch, baseSha, baseSha),
    new Error(`implemented worktree commit mismatch: expected ${baseSha}, got ${commit}`),
  );
});

test("rejects implemented work that did not advance the stored base", async () => {
  const { repoRoot, worktreeRoot } = createRepository();
  const baseSha = await fetchBase(repoRoot, "main");
  const branch = "rem-8-unchanged";
  const worktree = await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch,
    baseBranch: "main",
    baseSha,
  });

  await assert.rejects(
    validateImplementedWorktree(repoRoot, worktree, branch, baseSha, baseSha),
    new Error(`implemented worktree did not advance base: HEAD is ${baseSha}`),
  );
});

test("rejects implemented work that is not descended from the stored base", async () => {
  const { repoRoot, worktree, branch, commit } = await createImplementedWorktree();
  const unrelatedBase = git(worktree, "commit-tree", git(worktree, "write-tree"), "-m", "unrelated base");

  await assert.rejects(
    validateImplementedWorktree(repoRoot, worktree, branch, unrelatedBase, commit),
    new Error(`implemented worktree commit ${commit} is not a descendant of base ${unrelatedBase}`),
  );
});

test("pushes only the branch recorded for the worktree", async () => {
  const { repoRoot, worktreeRoot } = createRepository();
  const baseSha = await fetchBase(repoRoot, "main");
  const worktree = await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch: "rem-8-execution-bridge",
    baseBranch: "main",
    baseSha,
  });
  git(worktree, "config", "user.name", "Test User");
  git(worktree, "config", "user.email", "test@example.com");
  writeFileSync(path.join(worktree, "change.txt"), "change\n");
  git(worktree, "add", "change.txt");
  git(worktree, "commit", "-m", "change");

  await assert.rejects(pushStoredBranch(repoRoot, worktree, "another-branch"), /refusing to push/);
  await pushStoredBranch(repoRoot, worktree, "rem-8-execution-bridge");
  assert.equal(git(repoRoot, "rev-parse", "refs/remotes/origin/rem-8-execution-bridge"), git(worktree, "rev-parse", "HEAD"));
});

test("retains dirty worktrees and removes clean locked worktrees without force", async () => {
  const { repoRoot, worktreeRoot } = createRepository();
  const baseSha = await fetchBase(repoRoot, "main");
  const worktree = await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch: "rem-8-execution-bridge",
    baseBranch: "main",
    baseSha,
  });
  const dirtyFile = path.join(worktree, "dirty.txt");
  writeFileSync(dirtyFile, "dirty\n");

  assert.deepEqual(await removeCleanWorktree(repoRoot, worktree), { removed: false, dirty: true });
  assert.equal(existsSync(worktree), true);

  unlinkSync(dirtyFile);
  assert.deepEqual(await removeCleanWorktree(repoRoot, worktree), { removed: true, dirty: false });
  assert.equal(existsSync(worktree), false);
});

test("restores a removed clean preflight worktree only from its unchanged local branch", async () => {
  const { repoRoot, worktreeRoot, baseSha, branch, worktree } = await createRemovedPreflightWorktree();

  const restored = await restoreIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch,
    baseSha,
  });

  assert.equal(restored, worktree);
  assert.deepEqual(await inspectWorktree(repoRoot, restored), {
    path: restored,
    branch,
    head: baseSha,
    clean: true,
    locked: true,
    lockReason: "Linear REM-8",
  });
});

test("refuses to restore a preflight branch that moved beyond the stored base", async () => {
  const { repoRoot, worktreeRoot, baseSha, branch, worktree } = await createRemovedPreflightWorktree();
  const advanced = git(
    repoRoot,
    "commit-tree",
    git(repoRoot, "write-tree"),
    "-p",
    baseSha,
    "-m",
    "advance preflight branch",
  );
  git(repoRoot, "update-ref", `refs/heads/${branch}`, advanced, baseSha);

  await assert.rejects(
    restoreIssueWorktree({
      repoRoot,
      worktreeRoot,
      issueIdentifier: "REM-8",
      branch,
      baseSha,
    }),
    new Error(`branch ${branch} does not match stored base SHA: expected ${baseSha}, got ${advanced}`),
  );
  assert.equal(existsSync(worktree), false);
});

test("refuses to restore a preflight branch that now exists on origin", async () => {
  const { repoRoot, worktreeRoot, baseSha, branch, worktree } = await createRemovedPreflightWorktree();
  git(repoRoot, "push", "origin", branch);

  await assert.rejects(
    restoreIssueWorktree({
      repoRoot,
      worktreeRoot,
      issueIdentifier: "REM-8",
      branch,
      baseSha,
    }),
    new Error(`remote branch already exists: ${branch}`),
  );
  assert.equal(existsSync(worktree), false);
});

test("refuses to restore a branch owned by another worktree", async () => {
  const { directory, repoRoot, worktreeRoot, baseSha, branch, worktree } =
    await createRemovedPreflightWorktree();
  git(repoRoot, "worktree", "add", path.join(directory, "other-worktree"), branch);

  await assert.rejects(
    restoreIssueWorktree({
      repoRoot,
      worktreeRoot,
      issueIdentifier: "REM-8",
      branch,
      baseSha,
    }),
    new Error(`branch is already checked out in a worktree: ${branch}`),
  );
  assert.equal(existsSync(worktree), false);
});

test("revalidates the remote PR head OID immediately before marking it ready", async () => {
  const { directory, repoRoot } = createRepository();
  const fake = installFakeGh(directory);
  const previousPath = process.env.PATH;
  const previousLog = process.env.GH_LOG;
  const previousResponse = process.env.GH_RESPONSE;
  process.env.PATH = `${fake.bin}${path.delimiter}${previousPath ?? ""}`;
  process.env.GH_LOG = fake.log;
  process.env.GH_RESPONSE = fake.response;
  const implementationCommit = "1".repeat(40);
  const changedCommit = "2".repeat(40);
  const pullRequest = {
    number: 8,
    state: "OPEN",
    isDraft: true,
    headRefName: "rem-8-implementation",
    headRefOid: implementationCommit,
    baseRefName: "main",
    url: "https://github.com/ukint-vs/linear-omp-agent/pull/8",
    mergedAt: null,
  };

  try {
    writeFileSync(fake.response, JSON.stringify([pullRequest]));
    assert.equal(
      (await listPullRequests(repoRoot, pullRequest.headRefName, pullRequest.baseRefName))[0]?.headRefOid,
      implementationCommit,
    );

    writeFileSync(fake.response, JSON.stringify({ ...pullRequest, headRefOid: changedCommit }));
    await assert.rejects(
      markPullRequestReady(repoRoot, pullRequest.number, implementationCommit),
      new Error(
        `pull request #${pullRequest.number} head changed: expected ${implementationCommit}, got ${changedCommit}`,
      ),
    );
    assert.doesNotMatch(readFileSync(fake.log, "utf8"), /^pr ready/m);

    writeFileSync(fake.response, JSON.stringify(pullRequest));
    await markPullRequestReady(repoRoot, pullRequest.number, implementationCommit);
    const commands = readFileSync(fake.log, "utf8");
    assert.match(commands, /pr list .*headRefOid/);
    assert.match(commands, /pr view .*headRefOid/);
    assert.match(commands, /^pr ready 8$/m);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    if (previousLog === undefined) delete process.env.GH_LOG;
    else process.env.GH_LOG = previousLog;
    if (previousResponse === undefined) delete process.env.GH_RESPONSE;
    else process.env.GH_RESPONSE = previousResponse;
  }
});

test("restores the original lock when clean worktree removal fails", async () => {
  const { directory, repoRoot, worktreeRoot } = createRepository();
  const submodule = path.join(directory, "submodule");
  execFileSync("git", ["init", submodule]);
  git(submodule, "config", "user.name", "Test User");
  git(submodule, "config", "user.email", "test@example.com");
  writeFileSync(path.join(submodule, "file.txt"), "submodule\n");
  git(submodule, "add", "file.txt");
  git(submodule, "commit", "-m", "submodule");
  execFileSync(
    "git",
    ["-c", "protocol.file.allow=always", "submodule", "add", submodule, "vendor/submodule"],
    { cwd: repoRoot },
  );
  git(repoRoot, "commit", "-m", "add submodule");
  git(repoRoot, "push", "origin", "main");
  const baseSha = await fetchBase(repoRoot, "main");
  const worktree = await createIssueWorktree({
    repoRoot,
    worktreeRoot,
    issueIdentifier: "REM-8",
    branch: "rem-8-removal-failure",
    baseBranch: "main",
    baseSha,
  });
  execFileSync(
    "git",
    ["-c", "protocol.file.allow=always", "submodule", "update", "--init"],
    { cwd: worktree },
  );
  assert.equal((await inspectWorktree(repoRoot, worktree)).clean, true);

  await assert.rejects(removeCleanWorktree(repoRoot, worktree));

  assert.equal(existsSync(worktree), true);
  const inspection = await inspectWorktree(repoRoot, worktree);
  assert.equal(inspection.locked, true);
  assert.equal(inspection.lockReason, "Linear REM-8");
});
