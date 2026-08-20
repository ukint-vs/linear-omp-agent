import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  openBridgeStore,
  RUN_STATES,
  RunClaimConflictError,
  StaleRunTransitionError,
  type BridgeStore,
  type ClaimRunInput,
  type RunRecord,
  type RunState,
} from "../src/state/store.js";

const directories: string[] = [];
const stores: BridgeStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function createStore(): { store: BridgeStore; databasePath: string; directory: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "linear-omp-store-"));
  const databasePath = path.join(directory, "private", "bridge.sqlite");
  const store = openBridgeStore(databasePath);
  directories.push(directory);
  stores.push(store);
  return { store, databasePath, directory };
}

function claimInput(index = 1): ClaimRunInput {
  return {
    linearIssueId: `issue-${index}`,
    linearSessionId: `session-${index}`,
    issueIdentifier: `REM-${index}`,
    repo: "https://github.com/example/repo",
    baseBranch: "main",
    worktree: `/tmp/REM-${index}`,
    branch: `rem-${index}`,
  };
}

function phaseForState(state: RunState): RunRecord["resumePhase"] {
  if (state === "preflight") return "preflight";
  if (state === "running") return "implementation";
  if (state === "pr_open") return "pr";
  return null;
}

test("creates the exact version-one schema with private parent and WAL", () => {
  const { store, databasePath, directory } = createStore();
  store.close();
  stores.pop();

  assert.equal(statSync(path.join(directory, "private")).mode & 0o777, 0o700);
  const database = new Database(databasePath);
  assert.equal(database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version, 1);
  assert.equal(database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode, "wal");

  const schema = database.query<{ sql: string }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'",
  ).get()?.sql;
  assert(schema);
  assert.match(schema, /resume_phase TEXT/);
  assert.match(schema, /state TEXT NOT NULL CHECK \(state IN \('queued','preflight','running','waiting_for_agent','pr_open','completed','cancelled'\)\)/);
  database.close();
});

test("tightens only an existing database parent to 0700", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "linear-omp-store-permissions-"));
  const ancestor = path.join(directory, "shared");
  const databaseParent = path.join(ancestor, "database");
  const databasePath = path.join(databaseParent, "bridge.sqlite");
  directories.push(directory);
  mkdirSync(databaseParent, { recursive: true });
  chmodSync(directory, 0o755);
  chmodSync(ancestor, 0o751);
  chmodSync(databaseParent, 0o777);

  const store = openBridgeStore(databasePath);
  stores.push(store);

  assert.equal(statSync(databaseParent).mode & 0o777, 0o700);
  assert.equal(statSync(ancestor).mode & 0o777, 0o751);
  assert.equal(statSync(directory).mode & 0o777, 0o755);
});

test("declares exactly the seven supported run states", () => {
  assert.deepEqual(RUN_STATES, [
    "queued",
    "preflight",
    "running",
    "waiting_for_agent",
    "pr_open",
    "completed",
    "cancelled",
  ]);

  const { store } = createStore();
  RUN_STATES.forEach((state, index) => {
    const input = claimInput(index + 1);
    store.claimRun(input);
    const record = store.transition(input.linearIssueId, ["queued"], state, {
      resumePhase: phaseForState(state),
    });
    assert.equal(record.state, state);
    assert.equal(record.resumePhase, phaseForState(state));
  });
});

test("persists nullable resume phase and other transition fields", () => {
  const { store } = createStore();
  const input = claimInput();
  store.claimRun(input);

  const running = store.transition(input.linearIssueId, ["queued"], "running", {
    baseSha: "base-sha",
    ompSessionId: "omp-session",
    resumePhase: "implementation",
    prNumber: 12,
    lastError: "{\"classification\":\"WAITING_FOR_AGENT\"}",
  });
  assert.equal(running.baseSha, "base-sha");
  assert.equal(running.ompSessionId, "omp-session");
  assert.equal(running.resumePhase, "implementation");
  assert.equal(running.prNumber, 12);
  assert.equal(running.lastError, "{\"classification\":\"WAITING_FOR_AGENT\"}");

  const completed = store.transition(input.linearIssueId, ["running"], "completed", {
    resumePhase: null,
    lastError: null,
  });
  assert.equal(completed.state, "completed");
  assert.equal(completed.resumePhase, null);
  assert.equal(completed.lastError, null);
});

test("rejects stale compare-and-set transitions without mutating the row", () => {
  const { store } = createStore();
  const input = claimInput();
  store.claimRun(input);
  const running = store.transition(input.linearIssueId, ["queued"], "running", {
    resumePhase: "implementation",
    baseSha: "base-sha",
  });

  assert.throws(
    () => store.transition(input.linearIssueId, ["queued"], "completed", {
      resumePhase: null,
      baseSha: "wrong-sha",
    }),
    (error: unknown) => {
      assert(error instanceof StaleRunTransitionError);
      assert.deepEqual(error.expected, ["queued"]);
      assert.equal(error.next, "completed");
      return true;
    },
  );
  assert.deepEqual(store.getByIssueId(input.linearIssueId), running);
  assert.throws(
    () => store.transition(input.linearIssueId, [], "completed"),
    StaleRunTransitionError,
  );
  assert.deepEqual(store.getByIssueId(input.linearIssueId), running);
});

test("is idempotent per session and enforces one owner per issue and session", () => {
  const { store } = createStore();
  const input = claimInput();
  const first = store.claimRun(input);
  const duplicate = store.claimRun(input);
  const issueConflict = store.claimRun({ ...input, linearSessionId: "other-session" });

  assert.equal(first.claimed, true);
  assert.deepEqual(duplicate, { record: first.record, claimed: false, recovered: false, conflict: false });
  assert.equal(issueConflict.conflict, true);
  assert.equal(issueConflict.record.state, "queued");
  assert.equal(store.getByIssueId(input.linearIssueId)?.linearSessionId, input.linearSessionId);
  assert.throws(
    () => store.claimRun({ ...claimInput(2), linearSessionId: input.linearSessionId }),
    RunClaimConflictError,
  );
});

test("explicit recovery attaches only to waiting runs and preserves execution state", () => {
  const { store } = createStore();
  const input = claimInput();
  store.claimRun(input);
  const waiting = store.transition(input.linearIssueId, ["queued"], "waiting_for_agent", {
    baseSha: "base-sha",
    ompSessionId: "omp-session",
    resumePhase: "implementation",
    lastError: "{\"classification\":\"WAITING_FOR_AGENT\"}",
  });

  const recovered = store.claimRun({
    ...input,
    linearSessionId: "recovery-session",
    issueIdentifier: "REM-other",
    worktree: "/tmp/other",
    branch: "other",
    recover: true,
  });
  assert.equal(recovered.recovered, true);
  assert.equal(recovered.record.linearSessionId, "recovery-session");
  assert.equal(recovered.record.state, "waiting_for_agent");
  assert.equal(recovered.record.baseSha, waiting.baseSha);
  assert.equal(recovered.record.worktree, waiting.worktree);
  assert.equal(recovered.record.branch, waiting.branch);
  assert.equal(recovered.record.ompSessionId, waiting.ompSessionId);
  assert.equal(recovered.record.resumePhase, waiting.resumePhase);
  assert.equal(recovered.record.lastError, waiting.lastError);
});

test("recovery requests for other states report ownership conflicts", () => {
  const { store } = createStore();
  const recoverable = RUN_STATES.filter((state) => state !== "waiting_for_agent");

  recoverable.forEach((state, index) => {
    const input = claimInput(index + 1);
    store.claimRun(input);
    store.transition(input.linearIssueId, ["queued"], state, { resumePhase: phaseForState(state) });

    const result = store.claimRun({
      ...input,
      linearSessionId: `recovery-${index}`,
      recover: true,
    });
    assert.equal(result.conflict, true);
    assert.equal(result.recovered, false);
    assert.equal(result.record.state, state);
    assert.equal(result.record.linearSessionId, input.linearSessionId);
  });
});

test("lists only nonterminal states in start order", () => {
  const { store } = createStore();
  const nonterminal = RUN_STATES.filter((state) => state !== "completed" && state !== "cancelled");
  const terminal = RUN_STATES.filter((state) => !nonterminal.includes(state));

  [...nonterminal, ...terminal].forEach((state, index) => {
    const input = claimInput(index + 1);
    store.claimRun(input);
    store.transition(input.linearIssueId, ["queued"], state);
  });

  assert.deepEqual(
    store.listNonTerminal().map((record) => record.state).sort(),
    nonterminal.sort(),
  );
});
