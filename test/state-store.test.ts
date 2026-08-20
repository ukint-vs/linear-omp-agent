import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { Database } from "bun:sqlite";
import {
  openBridgeStore,
  RUN_STATES,
  RunClaimConflictError,
  StaleRunTransitionError,
  type BridgeStore,
  type ClaimRunInput,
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

test("creates schema version one with private parent and WAL", () => {
  const { store, databasePath, directory } = createStore();
  store.close();
  stores.pop();

  assert.equal(statSync(path.join(directory, "private")).mode & 0o777, 0o700);
  const database = new Database(databasePath);
  assert.equal(database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version, 1);
  assert.equal(database.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode, "wal");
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

test("rolls back a failed migration so reopening cannot observe partial schema", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "linear-omp-store-migration-"));
  const databasePath = path.join(directory, "private", "bridge.sqlite");
  directories.push(directory);

  type Run = (this: Database, ...args: unknown[]) => unknown;
  const prototype = Database.prototype as unknown as { run: Run };
  const originalRun = prototype.run;
  const failure = new Error("injected migration failure");
  let injected = false;
  prototype.run = function (...args) {
    const result = originalRun.apply(this, args);
    const hasRunsTable = this
      .query<{ count: number }, []>("SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
      .get()?.count === 1;
    const version = this.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
    if (!injected && hasRunsTable && version === 0) {
      injected = true;
      throw failure;
    }
    return result;
  };

  try {
    assert.throws(() => openBridgeStore(databasePath), (error) => error === failure);
  } finally {
    prototype.run = originalRun;
  }
  assert.equal(injected, true);

  const reopened = openBridgeStore(databasePath);
  stores.push(reopened);
  assert.equal(reopened.claimRun(claimInput()).record.state, "queued");
  const database = new Database(databasePath);
  assert.equal(database.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version, 1);
  database.close();
});

test("accepts every declared run state through compare-and-set transitions", () => {
  const { store } = createStore();
  RUN_STATES.forEach((state, index) => {
    const input = claimInput(index + 1);
    store.claimRun(input);
    const record = store.transition(input.linearIssueId, ["queued"], state, { lastError: state === "blocked" ? "{}" : null });
    assert.equal(record.state, state);
  });
});

test("rejects stale transitions without mutating the row", () => {
  const { store } = createStore();
  const input = claimInput();
  store.claimRun(input);

  assert.throws(
    () => store.transition(input.linearIssueId, ["running"], "completed"),
    StaleRunTransitionError,
  );
  assert.equal(store.getByIssueId(input.linearIssueId)?.state, "queued");
});

test("atomically claims and releases a last-error continuation marker", () => {
  const { store } = createStore();
  const input = claimInput();
  store.claimRun(input);

  const claimed = store.compareAndSetLastError(input.linearIssueId, "queued", null, "claimed");
  assert.equal(claimed?.lastError, "claimed");
  assert.equal(store.compareAndSetLastError(input.linearIssueId, "queued", null, "second"), undefined);
  assert.equal(store.getByIssueId(input.linearIssueId)?.lastError, "claimed");

  const restored = store.compareAndSetLastError(input.linearIssueId, "queued", "claimed", null);
  assert.equal(restored?.lastError, null);
  assert.equal(store.compareAndSetLastError(input.linearIssueId, "running", null, "wrong-state"), undefined);
});

test("returns the CAS row when another connection immediately advances it", () => {
  const { store, databasePath } = createStore();
  const competingStore = openBridgeStore(databasePath);
  stores.push(competingStore);
  const input = claimInput();
  store.claimRun(input);

  type Statement = {
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): unknown;
  };
  type Query = (this: Database, sql: string) => Statement;
  const prototype = Database.prototype as unknown as { query: Query };
  const originalQuery = prototype.query;
  let armed = true;
  let competingTransitionRan = false;
  prototype.query = function (sql) {
    const statement = originalQuery.call(this, sql);
    if (!armed || !sql.startsWith("UPDATE runs SET ") || !sql.includes(" WHERE linear_issue_id = ? AND state IN (")) {
      return statement;
    }

    const method = /\bRETURNING\b/i.test(sql) ? "get" : "run";
    const execute = statement[method].bind(statement);
    return new Proxy(statement, {
      get(target, property) {
        if (property === method) {
          return (...args: unknown[]) => {
            const result = execute(...args);
            armed = false;
            competingTransitionRan = true;
            competingStore.transition(input.linearIssueId, ["running"], "completed");
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };

  try {
    const returned = store.transition(input.linearIssueId, ["queued"], "running", { baseSha: "implementation-sha" });
    assert.equal(competingTransitionRan, true);
    assert.equal(returned.state, "running");
    assert.equal(returned.baseSha, "implementation-sha");
    assert.equal(competingStore.getByIssueId(input.linearIssueId)?.state, "completed");
  } finally {
    prototype.query = originalQuery;
  }
});

test("is idempotent per session and enforces one owner per issue and session", () => {
  const { store } = createStore();
  const input = claimInput();
  const first = store.claimRun(input);
  const duplicate = store.claimRun(input);
  const conflict = store.claimRun({ ...input, linearSessionId: "other-session" });

  assert.equal(first.claimed, true);
  assert.deepEqual(duplicate, { record: first.record, claimed: false, recovered: false, conflict: false });
  assert.equal(conflict.conflict, true);
  assert.equal(store.getByIssueId(input.linearIssueId)?.linearSessionId, input.linearSessionId);
  assert.throws(
    () => store.claimRun({ ...claimInput(2), linearSessionId: input.linearSessionId }),
    RunClaimConflictError,
  );
});

test("explicit recovery attaches blocked failed and waiting runs without losing execution state", () => {
  const { store } = createStore();
  const recoverable: RunState[] = ["blocked", "failed", "waiting_for_agent"];

  recoverable.forEach((state, index) => {
    const input = claimInput(index + 1);
    store.claimRun(input);
    store.transition(input.linearIssueId, ["queued"], state, { baseSha: "abc", ompSessionId: "omp-1" });
    const result = store.claimRun({ ...input, linearSessionId: `recovery-${index}`, recover: true });
    assert.equal(result.recovered, true);
    assert.equal(result.record.linearSessionId, `recovery-${index}`);
    assert.equal(result.record.baseSha, "abc");
    assert.equal(result.record.ompSessionId, "omp-1");
    assert.equal(result.record.state, state);
  });
});

test("lists only startup-reconcilable nonterminal runs", () => {
  const { store } = createStore();
  const nonterminal: RunState[] = ["queued", "preflight", "running", "waiting_for_agent", "pr_open", "review"];
  const terminal: RunState[] = ["completed", "blocked", "failed", "cancelled"];

  [...nonterminal, ...terminal].forEach((state, index) => {
    const input = claimInput(index + 1);
    store.claimRun(input);
    store.transition(input.linearIssueId, ["queued"], state);
  });

  assert.deepEqual(store.listNonTerminal().map((record) => record.state), nonterminal);
});
