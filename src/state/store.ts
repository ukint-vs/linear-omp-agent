import { chmodSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";

export const RUN_STATES = [
  "queued",
  "preflight",
  "running",
  "waiting_for_agent",
  "pr_open",
  "review",
  "completed",
  "blocked",
  "failed",
  "cancelled",
] as const;

export type RunState = typeof RUN_STATES[number];

export type RunRecord = {
  linearIssueId: string;
  linearSessionId: string;
  issueIdentifier: string;
  repo: string;
  baseBranch: string;
  baseSha: string | null;
  worktree: string;
  branch: string;
  ompSessionId: string | null;
  state: RunState;
  prNumber: number | null;
  startedAt: string;
  updatedAt: string;
  lastError: string | null;
};

export type ClaimRunInput = {
  linearIssueId: string;
  linearSessionId: string;
  issueIdentifier: string;
  repo: string;
  baseBranch: string;
  worktree: string;
  branch: string;
  recover?: boolean;
};

export type ClaimRunResult = {
  record: RunRecord;
  claimed: boolean;
  recovered: boolean;
  conflict: boolean;
};

export type RunPatch = Partial<Pick<RunRecord,
  "issueIdentifier" | "repo" | "baseBranch" | "baseSha" | "worktree" | "branch" |
  "ompSessionId" | "prNumber" | "lastError"
>>;

type RunRow = {
  linear_issue_id: string;
  linear_session_id: string;
  issue_identifier: string;
  repo: string;
  base_branch: string;
  base_sha: string | null;
  worktree: string;
  branch: string;
  omp_session_id: string | null;
  state: RunState;
  pr_number: number | null;
  started_at: string;
  updated_at: string;
  last_error: string | null;
};

export class StaleRunTransitionError extends Error {
  constructor(
    readonly issueId: string,
    readonly expected: RunState[],
    readonly next: RunState,
  ) {
    super(`stale run transition for ${issueId}: expected ${expected.join("|")} before ${next}`);
    this.name = "StaleRunTransitionError";
  }
}

export class RunClaimConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunClaimConflictError";
  }
}

export type BridgeStore = {
  claimRun(input: ClaimRunInput): ClaimRunResult;
  transition(issueId: string, expected: RunState[], next: RunState, patch?: RunPatch): RunRecord;
  compareAndSetLastError(
    issueId: string,
    state: RunState,
    expectedLastError: string | null,
    nextLastError: string | null,
  ): RunRecord | undefined;
  getByIssueId(issueId: string): RunRecord | undefined;
  getBySessionId(sessionId: string): RunRecord | undefined;
  listNonTerminal(): RunRecord[];
  close(): void;
};

const RECOVERABLE_STATES: RunState[] = ["blocked", "failed", "waiting_for_agent"];
const NON_TERMINAL_STATES: RunState[] = ["queued", "preflight", "running", "waiting_for_agent", "pr_open", "review"];

function toRecord(row: RunRow | null): RunRecord | undefined {
  if (!row) return undefined;
  return {
    linearIssueId: row.linear_issue_id,
    linearSessionId: row.linear_session_id,
    issueIdentifier: row.issue_identifier,
    repo: row.repo,
    baseBranch: row.base_branch,
    baseSha: row.base_sha,
    worktree: row.worktree,
    branch: row.branch,
    ompSessionId: row.omp_session_id,
    state: row.state,
    prNumber: row.pr_number,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    lastError: row.last_error,
  };
}

export function openBridgeStore(filePath: string): BridgeStore {
  if (filePath !== ":memory:") {
    const parent = path.dirname(path.resolve(filePath));
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
  }
  const db = new Database(filePath, { create: true, strict: true });
  let migrationActive = false;
  const [byIssue, bySession] = (() => {
    try {
      db.run("PRAGMA busy_timeout = 5000");
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA foreign_keys = ON");

      db.run("BEGIN IMMEDIATE");
      migrationActive = true;
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
      if (version > 1) {
        throw new Error(`bridge database schema ${version} is newer than supported version 1`);
      }
      if (version === 0) {
        db.run(`
          CREATE TABLE runs (
            linear_issue_id TEXT PRIMARY KEY,
            linear_session_id TEXT NOT NULL UNIQUE,
            issue_identifier TEXT NOT NULL,
            repo TEXT NOT NULL,
            base_branch TEXT NOT NULL,
            base_sha TEXT,
            worktree TEXT NOT NULL,
            branch TEXT NOT NULL,
            omp_session_id TEXT,
            state TEXT NOT NULL CHECK (state IN ('queued','preflight','running','waiting_for_agent','pr_open','review','completed','blocked','failed','cancelled')),
            pr_number INTEGER,
            started_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            last_error TEXT
          )
        `);
        db.run("PRAGMA user_version = 1");
      }
      db.run("COMMIT");
      migrationActive = false;

      return [
        db.query<RunRow, [string]>("SELECT * FROM runs WHERE linear_issue_id = ?"),
        db.query<RunRow, [string]>("SELECT * FROM runs WHERE linear_session_id = ?"),
      ] as const;
    } catch (error) {
      if (migrationActive) {
        try {
          db.run("ROLLBACK");
        } catch {
          // Preserve the migration error; closing the connection also abandons the transaction.
        }
      }
      db.close();
      throw error;
    }
  })();

  const getByIssueId = (issueId: string) => toRecord(byIssue.get(issueId));
  const getBySessionId = (sessionId: string) => toRecord(bySession.get(sessionId));

  return {
    claimRun(input) {
      db.run("BEGIN IMMEDIATE");
      try {
        const existing = getByIssueId(input.linearIssueId);
        if (existing) {
          if (existing.linearSessionId === input.linearSessionId) {
            db.run("COMMIT");
            return { record: existing, claimed: false, recovered: false, conflict: false };
          }
          if (input.recover && RECOVERABLE_STATES.includes(existing.state)) {
            const usedSession = getBySessionId(input.linearSessionId);
            if (usedSession && usedSession.linearIssueId !== input.linearIssueId) {
              throw new RunClaimConflictError(`Linear session ${input.linearSessionId} already owns ${usedSession.linearIssueId}`);
            }
            const updatedAt = new Date().toISOString();
            db.query<unknown, [string, string, string]>(
              `UPDATE runs SET linear_session_id = ?, updated_at = ? WHERE linear_issue_id = ? AND state IN ('blocked','failed','waiting_for_agent')`,
            ).run(input.linearSessionId, updatedAt, input.linearIssueId);
            const recovered = getByIssueId(input.linearIssueId);
            if (!recovered) throw new Error(`recovered run ${input.linearIssueId} disappeared`);
            db.run("COMMIT");
            return { record: recovered, claimed: false, recovered: true, conflict: false };
          }
          db.run("COMMIT");
          return { record: existing, claimed: false, recovered: false, conflict: true };
        }

        const usedSession = getBySessionId(input.linearSessionId);
        if (usedSession) throw new RunClaimConflictError(`Linear session ${input.linearSessionId} already owns ${usedSession.linearIssueId}`);

        const now = new Date().toISOString();
        db.query<unknown, [string, string, string, string, string, string, string, string, string]>(`
          INSERT INTO runs (
            linear_issue_id, linear_session_id, issue_identifier, repo, base_branch,
            worktree, branch, state, started_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
        `).run(
          input.linearIssueId,
          input.linearSessionId,
          input.issueIdentifier,
          input.repo,
          input.baseBranch,
          input.worktree,
          input.branch,
          now,
          now,
        );
        const record = getByIssueId(input.linearIssueId);
        if (!record) throw new Error(`claimed run ${input.linearIssueId} disappeared`);
        db.run("COMMIT");
        return { record, claimed: true, recovered: false, conflict: false };
      } catch (error) {
        db.run("ROLLBACK");
        throw error;
      }
    },

    transition(issueId, expected, next, patch = {}) {
      if (expected.length === 0) throw new StaleRunTransitionError(issueId, expected, next);
      const assignments = ["state = ?", "updated_at = ?"];
      const values: Array<string | number | null> = [next, new Date().toISOString()];
      const append = (column: string, value: string | number | null) => {
        assignments.push(`${column} = ?`);
        values.push(value);
      };
      if (patch.issueIdentifier !== undefined) append("issue_identifier", patch.issueIdentifier);
      if (patch.repo !== undefined) append("repo", patch.repo);
      if (patch.baseBranch !== undefined) append("base_branch", patch.baseBranch);
      if (patch.baseSha !== undefined) append("base_sha", patch.baseSha);
      if (patch.worktree !== undefined) append("worktree", patch.worktree);
      if (patch.branch !== undefined) append("branch", patch.branch);
      if (patch.ompSessionId !== undefined) append("omp_session_id", patch.ompSessionId);
      if (patch.prNumber !== undefined) append("pr_number", patch.prNumber);
      if (patch.lastError !== undefined) append("last_error", patch.lastError);

      const expectedMarks = expected.map(() => "?").join(",");
      const row = db.query<RunRow, Array<string | number | null>>(
        `UPDATE runs SET ${assignments.join(", ")} WHERE linear_issue_id = ? AND state IN (${expectedMarks}) RETURNING *`,
      ).get(...values, issueId, ...expected);
      const record = toRecord(row);
      if (!record) throw new StaleRunTransitionError(issueId, expected, next);
      return record;
    },

    compareAndSetLastError(issueId, state, expectedLastError, nextLastError) {
      return toRecord(db.query<RunRow, [string | null, string, string, RunState, string | null]>(
        `UPDATE runs
         SET last_error = ?, updated_at = ?
         WHERE linear_issue_id = ? AND state = ? AND last_error IS ?
         RETURNING *`,
      ).get(nextLastError, new Date().toISOString(), issueId, state, expectedLastError));
    },

    getByIssueId,
    getBySessionId,

    listNonTerminal() {
      const marks = NON_TERMINAL_STATES.map(() => "?").join(",");
      return db.query<RunRow, RunState[]>(`SELECT * FROM runs WHERE state IN (${marks}) ORDER BY started_at`)
        .all(...NON_TERMINAL_STATES)
        .map((row) => toRecord(row)!);
    },

    close() {
      db.close();
    },
  };
}
