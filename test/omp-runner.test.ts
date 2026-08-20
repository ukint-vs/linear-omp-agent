import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, test } from "bun:test";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent";
import type { AgentSessionWebhook } from "../src/execution/dispatcher.js";
import type {
  OmpImplementationResult,
  OmpImplementationSession,
  OmpImplementationSessionFactory,
  RunOmpImplementationOptions,
} from "../src/omp/runner.js";

const directories: string[] = [];
let sessionNumber = 0;

beforeAll(() => {
  process.env.LINEAR_CLIENT_ID = "client";
  process.env.LINEAR_CLIENT_SECRET = "secret";
  process.env.LINEAR_WEBHOOK_SECRET = "webhook";
  process.env.LINEAR_REDIRECT_URI = "https://example.com/linear/oauth/callback";
  process.env.BASE_URL = "https://example.com";
  process.env.REPO_ROOT = tmpdir();
});

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function runnerModule() {
  return import("../src/omp/runner.js");
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function worktree(): string {
  const root = mkdtempSync(path.join(tmpdir(), "linear-omp-runner-"));
  directories.push(root);
  const skillDirectory = path.join(root, ".agents/skills/implement-issue");
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(path.join(skillDirectory, "SKILL.md"), `---
name: implement-issue
description: Implement one approved Linear issue in its assigned worktree.
---

Implement the supplied issue and return the required structured result.
`);
  return root;
}

function payload(id = `linear-session-${++sessionNumber}`): AgentSessionWebhook {
  return {
    action: "created",
    agentSession: {
      id,
      issue: {
        id: "issue-id",
        identifier: "REM-8",
        title: "Implement the execution bridge",
        url: "https://linear.app/example/REM-8",
        description: "Implement the approved issue and run its exact verification commands.",
      },
    },
  };
}

function implemented(overrides: Partial<OmpImplementationResult> = {}): OmpImplementationResult {
  return {
    outcome: "IMPLEMENTED",
    summary: "Implemented the execution bridge.",
    verification: [{ command: "bun test", exitCode: 0, summary: "All tests passed." }],
    changedFiles: ["src/omp/runner.ts"],
    commit: "a".repeat(40),
    error: null,
    ...overrides,
  };
}

function waiting(): OmpImplementationResult {
  return {
    outcome: "WAITING_FOR_AGENT",
    summary: "A product decision is required.",
    verification: [],
    changedFiles: [],
    commit: null,
    error: "Choose which existing status should represent review.",
  };
}

function failed(): OmpImplementationResult {
  return {
    outcome: "FAILED",
    summary: "Verification failed.",
    verification: [{ command: "bun test", exitCode: 1, summary: "One assertion failed." }],
    changedFiles: ["src/omp/runner.ts"],
    commit: null,
    error: "bun test exited with code 1.",
  };
}

function yieldEvent(data: unknown): AgentSessionEvent {
  return {
    type: "tool_execution_end",
    toolCallId: "yield-1",
    toolName: "yield",
    result: { details: { status: "success", data } },
  } as AgentSessionEvent;
}

function agentEnd(isTerminal: boolean): AgentSessionEvent {
  return { type: "agent_end", messages: [], isTerminal } as AgentSessionEvent;
}

type FakeSessionControl = {
  session: OmpImplementationSession;
  promptStarted: Promise<void>;
  disposeFinished: Promise<void>;
  followUps: string[];
  emit(event: AgentSessionEvent): void;
  readonly promptText: string;
  readonly disposed: boolean;
  readonly disposeCalls: number;
  readonly abortCalls: number;
};

type FakeSessionOptions = {
  sessionId?: string;
  sessionFile?: string;
  onPrompt?: (control: FakeSessionControl) => void | Promise<void>;
  onAbort?: (control: FakeSessionControl) => void | Promise<void>;
  onDispose?: (control: FakeSessionControl) => void | Promise<void>;
  disposeBeforeHook?: boolean;
};

function fakeSession(root: string, options: FakeSessionOptions = {}): FakeSessionControl {
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const promptStarted = deferred<void>();
  const disposeFinished = deferred<void>();
  const followUps: string[] = [];
  let promptText = "";
  let disposed = false;
  let streaming = true;
  let disposeCalls = 0;
  let abortCalls = 0;
  const sessionFile = options.sessionFile ?? path.join(root, `session-${++sessionNumber}.jsonl`);
  const sessionId = options.sessionId ?? `omp-session-${sessionNumber}`;
  let control!: FakeSessionControl;

  const session = {
    skills: [{
      name: "implement-issue",
      description: "Implement one approved issue",
      filePath: path.join(root, ".agents/skills/implement-issue/SKILL.md"),
      baseDir: path.join(root, ".agents/skills/implement-issue"),
    }],
    sessionFile,
    sessionId,
    get isStreaming() { return streaming; },
    subscribe(listener: (event: AgentSessionEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async promptCustomMessage(_message: unknown, promptOptions: { queueChipText?: string }) {
      promptText = promptOptions.queueChipText ?? "";
      promptStarted.resolve();
      await options.onPrompt?.(control);
    },
    async followUp(prompt: string) {
      followUps.push(prompt);
    },
    async abort() {
      abortCalls += 1;
      await options.onAbort?.(control);
    },
    async dispose() {
      if (options.disposeBeforeHook !== false) streaming = false;
      disposed = true;
      disposeCalls += 1;
      await options.onDispose?.(control);
      streaming = false;
      disposeFinished.resolve();
    },
  } as OmpImplementationSession;

  control = {
    session,
    promptStarted: promptStarted.promise,
    disposeFinished: disposeFinished.promise,
    followUps,
    emit(event) {
      if (event.type === "agent_end" && event.isTerminal !== false) streaming = false;
      for (const listener of [...listeners]) listener(event);
    },
    get promptText() { return promptText; },
    get disposed() { return disposed; },
    get disposeCalls() { return disposeCalls; },
    get abortCalls() { return abortCalls; },
  };
  return control;
}

function options(
  root: string,
  control: FakeSessionControl,
  overrides: Partial<RunOmpImplementationOptions> = {},
): RunOmpImplementationOptions {
  return {
    verificationCommands: ["bun test"],
    sessionDir: path.join(root, "sessions"),
    timeoutMs: 1_000,
    createSession: async () => control.session,
    ...overrides,
  };
}

function listedSession(id: string, sessionFile: string, cwd: string) {
  return {
    path: sessionFile,
    id,
    cwd,
    created: new Date(0),
    modified: new Date(0),
    messageCount: 0,
    size: 0,
    firstMessage: "",
    allMessagesText: "",
  };
}

test("nonterminal agent_end does not finish the run, while terminal agent_end disposes it", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const expected = implemented();
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(expected));
      active.emit(agentEnd(false));
    },
  });

  const pending = runOmpImplementation(payload(), root, options(root, control));
  await control.promptStarted;
  await Promise.resolve();
  assert.equal(control.disposed, false);

  control.emit(agentEnd(true));
  assert.deepEqual(await pending, expected);
  assert.equal(control.disposed, true);
});

test("persists identity and passes canonical verification when webhook description is absent", async () => {
  const { OMP_IMPLEMENTATION_SKILL_COMMAND, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const order: string[] = [];
  const webhook = payload();
  delete webhook.agentSession?.issue?.description;
  const control = fakeSession(root, {
    sessionId: "omp-created-id",
    sessionFile: path.join(root, "sessions/persisted.jsonl"),
    onPrompt(active) {
      order.push("prompt");
      active.emit(yieldEvent(implemented()));
      active.emit(agentEnd(true));
    },
  });
  const createSession: OmpImplementationSessionFactory = async () => {
    order.push("create");
    return control.session;
  };

  await runOmpImplementation(webhook, root, {
    ...options(root, control, { verificationCommands: ["bun test", "bun run build"] }),
    createSession,
    onSessionCreated(identity) {
      order.push("persist");
      assert.deepEqual(identity, {
        sessionId: "omp-created-id",
        sessionFile: path.join(root, "sessions/persisted.jsonl"),
      });
    },
  });

  assert.deepEqual(order, ["create", "persist", "prompt"]);
  assert.equal(control.promptText.startsWith(`${OMP_IMPLEMENTATION_SKILL_COMMAND} `), true);
  const promptInput = JSON.parse(control.promptText.slice(OMP_IMPLEMENTATION_SKILL_COMMAND.length + 1));
  assert.deepEqual(promptInput.verificationCommands, ["bun test", "bun run build"]);
  assert.equal("description" in promptInput.issue, false);
});

test("disposes without prompting when session identity persistence fails", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);

  const result = await runOmpImplementation(payload(), root, {
    ...options(root, control),
    onSessionCreated() {
      throw new Error("state write failed");
    },
  });

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /state write failed/);
  assert.equal(control.promptText, "");
  assert.equal(control.disposed, true);
});

test("resolves a logical session id to its persistent file before reopening", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const sessionDir = path.join(root, "sessions");
  const persisted = path.join(sessionDir, "existing.jsonl");
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(persisted, "{}\n");
  const receivedFiles: Array<string | undefined> = [];
  const listingCalls: Array<[string, string | undefined]> = [];

  for (let turn = 0; turn < 2; turn += 1) {
    const control = fakeSession(root, {
      sessionId: "omp-persisted-id",
      sessionFile: persisted,
      onPrompt(active) {
        active.emit(yieldEvent(implemented({ summary: `Turn ${turn + 1}` })));
        active.emit(agentEnd(true));
      },
    });
    const createSession: OmpImplementationSessionFactory = async (input) => {
      receivedFiles.push(input.sessionFile);
      return control.session;
    };

    const result = await runOmpImplementation(payload("linear-reopen"), root, {
      ...options(root, control),
      sessionId: "omp-persisted-id",
      listSessions: async (cwd, directory) => {
        listingCalls.push([cwd, directory]);
        return [listedSession("omp-persisted-id", persisted, root)];
      },
      createSession,
    });
    assert.equal(result.summary, `Turn ${turn + 1}`);
    assert.equal(control.disposed, true);
  }

  assert.deepEqual(receivedFiles, [realpathSync(persisted), realpathSync(persisted)]);
  assert.deepEqual(listingCalls, [
    [realpathSync(root), realpathSync(sessionDir)],
    [realpathSync(root), realpathSync(sessionDir)],
  ]);
});

test("rejects unresolved logical session ids before opening a session", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const sessionDir = path.join(root, "sessions");
  const persisted = path.join(sessionDir, "existing.jsonl");
  const second = path.join(sessionDir, "second.jsonl");
  const outside = path.join(root, "outside.jsonl");
  const otherWorktree = mkdtempSync(path.join(tmpdir(), "linear-omp-other-"));
  directories.push(otherWorktree);
  mkdirSync(sessionDir, { recursive: true });
  for (const file of [persisted, second, outside]) writeFileSync(file, "{}\n");

  const cases = [
    {
      name: "missing",
      sessions: [],
      error: /session id was not found/,
    },
    {
      name: "mismatched id",
      sessions: [listedSession("other-id", persisted, root)],
      error: /session id was not found/,
    },
    {
      name: "ambiguous",
      sessions: [
        listedSession("omp-persisted-id", persisted, root),
        listedSession("omp-persisted-id", second, root),
      ],
      error: /session id is ambiguous/,
    },
    {
      name: "outside session directory",
      sessions: [listedSession("omp-persisted-id", outside, root)],
      error: /outside OMP_SESSION_DIR/,
    },
    {
      name: "different worktree",
      sessions: [listedSession("omp-persisted-id", persisted, otherWorktree)],
      error: /different worktree/,
    },
  ];

  for (const scenario of cases) {
    const control = fakeSession(root);
    let createCalls = 0;
    const result = await runOmpImplementation(payload(`linear-${scenario.name}`), root, {
      ...options(root, control),
      sessionId: "omp-persisted-id",
      listSessions: async () => scenario.sessions,
      createSession: async () => {
        createCalls += 1;
        return control.session;
      },
    });

    assert.equal(result.outcome, "FAILED", scenario.name);
    assert.match(result.error ?? "", scenario.error, scenario.name);
    assert.equal(createCalls, 0, scenario.name);
  }
});

test("routes follow-ups through the active session's native followUp method", async () => {
  const { queueOmpFollowUp, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const webhook = payload();
  const control = fakeSession(root);
  const pending = runOmpImplementation(webhook, root, options(root, control));
  await control.promptStarted;

  assert.equal(await queueOmpFollowUp(webhook.agentSession?.id ?? "", "Continue with the approved choice."), true);
  assert.deepEqual(control.followUps, ["Continue with the approved choice."]);

  control.emit(yieldEvent(implemented()));
  control.emit(agentEnd(true));
  await pending;
});

test("disposes an active session even when native cancellation rejects", async () => {
  const { abortOmpSession, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const webhook = payload();
  const promptFailure = deferred<void>();
  const control = fakeSession(root, {
    onPrompt: () => promptFailure.promise,
    onAbort() {
      promptFailure.reject(new Error("prompt cancelled"));
      throw new Error("native abort failed");
    },
  });
  const pending = runOmpImplementation(webhook, root, options(root, control));
  await control.promptStarted;

  await assert.rejects(
    abortOmpSession(webhook.agentSession?.id ?? ""),
    /native abort failed/,
  );
  assert.equal(control.disposed, true);
  assert.equal((await pending).outcome, "FAILED");
});

test("external abort cancels the implementation turn and disposes before returning", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const prompt = deferred<void>();
  const controller = new AbortController();
  const control = fakeSession(root, {
    onPrompt: () => prompt.promise,
    onAbort() {
      prompt.reject(new Error("prompt cancelled"));
    },
  });
  const running = runOmpImplementation(
    payload(),
    root,
    options(root, control, { signal: controller.signal }),
  );
  await control.promptStarted;

  controller.abort(new Error("stop requested"));
  const result = await running;

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /stop requested/);
  assert.equal(control.abortCalls, 1);
  assert.equal(control.disposed, true);
});

test("times out, aborts, returns FAILED, and disposes without provider calls", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, { onPrompt: () => new Promise<void>(() => {}) });

  const result = await runOmpImplementation(payload(), root, options(root, control, { timeoutMs: 5 }));

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /timed out/i);
  assert.equal(control.abortCalls, 1);
  assert.equal(control.disposed, true);
});

test("starts the implementation deadline before persistent-session lookup", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);
  let createCalls = 0;

  const result = await runOmpImplementation(payload(), root, {
    ...options(root, control),
    timeoutMs: 5,
    sessionId: "delayed-session",
    listSessions: () => new Promise(() => {}),
    createSession: async () => {
      createCalls += 1;
      return control.session;
    },
  });

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /timed out/i);
  assert.equal(createCalls, 0);
});

test("reports internal timeout when late session cleanup misses its bound and keeps ownership", async () => {
  const { OmpNotQuiescedError, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);
  const created = deferred<OmpImplementationSession>();
  const issue = payload("late-implementation-session");
  const running = runOmpImplementation(issue, root, {
    ...options(root, control),
    timeoutMs: 5,
    createSession: () => created.promise,
  });

  await assert.rejects(running, OmpNotQuiescedError);

  const duplicate = await runOmpImplementation(issue, root, options(root, fakeSession(root)));
  assert.equal(duplicate.outcome, "FAILED");
  assert.match(duplicate.error ?? "", /already active/i);

  created.resolve(control.session);
  await control.disposeFinished;
  await Promise.resolve();
  assert.equal(control.promptText, "");
  assert.equal(control.disposeCalls, 1);

  const recoveredControl = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(implemented()));
      active.emit(agentEnd(true));
    },
  });
  const recovered = await runOmpImplementation(issue, root, options(root, recoveredControl));
  assert.equal(recovered.outcome, "IMPLEMENTED");
});

test("external abort reports an unresolved late session and retains asynchronous disposal", async () => {
  const { OmpNotQuiescedError, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);
  const created = deferred<OmpImplementationSession>();
  const factoryStarted = deferred<void>();
  const controller = new AbortController();
  const running = runOmpImplementation(payload(), root, {
    ...options(root, control),
    timeoutMs: 5,
    signal: controller.signal,
    createSession() {
      factoryStarted.resolve();
      return created.promise;
    },
  });
  await factoryStarted.promise;

  controller.abort(new Error("stop during setup"));
  await assert.rejects(running, OmpNotQuiescedError);
  assert.equal(control.disposeCalls, 0);

  created.resolve(control.session);
  await control.disposeFinished;
  assert.equal(control.disposeCalls, 1);
  assert.equal(control.promptText, "");
});

test("times out a delayed session identity callback before prompting", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);

  const result = await runOmpImplementation(payload(), root, {
    ...options(root, control),
    timeoutMs: 5,
    onSessionCreated: () => new Promise(() => {}),
  });

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /timed out/i);
  assert.equal(control.promptText, "");
  assert.equal(control.abortCalls, 1);
  assert.equal(control.disposed, true);
});

test("ordinary timeout reports OmpNotQuiesced when bounded abort cleanup hangs", async () => {
  const { OmpNotQuiescedError, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, {
    onPrompt: () => new Promise(() => {}),
    onAbort: () => new Promise(() => {}),
  });

  await assert.rejects(
    runOmpImplementation(payload(), root, options(root, control, { timeoutMs: 5 })),
    OmpNotQuiescedError,
  );
  assert.equal(control.abortCalls, 1);
  assert.equal(control.disposed, true);
});

test("ordinary timeout reports OmpNotQuiesced when bounded progress flush hangs", async () => {
  const { OmpNotQuiescedError, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, {
    onPrompt: () => new Promise(() => {}),
  });
  const reporter = {
    thought() {},
    action() {},
    toolStarted() {},
    toolEnded() {},
    clearToolRuns() {},
    stopHeartbeat() {},
    startHeartbeat() {},
    flush: () => new Promise<void>(() => {}),
  } as unknown as NonNullable<RunOmpImplementationOptions["reporter"]>;

  await assert.rejects(
    runOmpImplementation(payload(), root, {
      ...options(root, control),
      timeoutMs: 5,
      reporter,
    }),
    OmpNotQuiescedError,
  );
  assert.equal(control.disposed, true);
});

test("ordinary timeout retains ownership while bounded disposal hangs", async () => {
  const { OmpNotQuiescedError, abortOmpSession, runOmpImplementation } = await runnerModule();
  const root = worktree();
  const dispose = deferred<void>();
  const issue = payload("hung-implementation-dispose");
  const control = fakeSession(root, {
    disposeBeforeHook: false,
    onPrompt: () => new Promise(() => {}),
    onDispose: () => dispose.promise,
  });

  await assert.rejects(
    runOmpImplementation(issue, root, options(root, control, { timeoutMs: 5 })),
    OmpNotQuiescedError,
  );
  assert.equal(control.disposed, true);
  assert.equal(control.disposeCalls, 1);

  await assert.rejects(
    abortOmpSession(issue.agentSession?.id ?? ""),
    OmpNotQuiescedError,
  );
  assert.equal(control.abortCalls, 2);

  const duplicate = await runOmpImplementation(issue, root, options(root, fakeSession(root)));
  assert.equal(duplicate.outcome, "FAILED");
  assert.match(duplicate.error ?? "", /already active/i);

  dispose.resolve();
  await control.disposeFinished;
  await Promise.resolve();

  const recoveredControl = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(implemented()));
      active.emit(agentEnd(true));
    },
  });
  const recovered = await runOmpImplementation(issue, root, options(root, recoveredControl));

  assert.equal(recovered.outcome, "IMPLEMENTED");
});

test("returns a valid WAITING_FOR_AGENT result unchanged and disposes", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const expected = waiting();
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(expected));
      active.emit(agentEnd(true));
    },
  });

  assert.deepEqual(await runOmpImplementation(payload(), root, options(root, control)), expected);
  assert.equal(control.disposed, true);
});

test("returns an explicit FAILED result unchanged", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const expected = failed();
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(expected));
      active.emit(agentEnd(true));
    },
  });

  assert.deepEqual(await runOmpImplementation(payload(), root, options(root, control)), expected);
  assert.equal(control.disposed, true);
});

test("converts runtime-invalid structured output to FAILED", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent({ outcome: "IMPLEMENTED", summary: "Missing required fields" }));
      active.emit(agentEnd(true));
    },
  });

  const result = await runOmpImplementation(payload(), root, options(root, control));

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /structured|invalid/i);
  assert.equal(result.commit, null);
  assert.equal(control.disposed, true);
});

test("rejects an IMPLEMENTED claim whose verification did not pass", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(implemented({
        verification: [{ command: "bun test", exitCode: 1, summary: "A regression failed." }],
      })));
      active.emit(agentEnd(true));
    },
  });

  const result = await runOmpImplementation(payload(), root, options(root, control));

  assert.equal(result.outcome, "FAILED");
  assert.match(result.error ?? "", /verification/i);
  assert.equal(result.commit, null);
});

test("redacts secrets from the returned Linear-facing summary", async () => {
  const { runOmpImplementation } = await runnerModule();
  const root = worktree();
  const secret = "sk-12345678901234567890";
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(implemented({ summary: `Used OPENAI_API_KEY=${secret} while implementing.` })));
      active.emit(agentEnd(true));
    },
  });

  const result = await runOmpImplementation(payload(), root, options(root, control));

  assert.equal(result.summary.includes(secret), false);
  assert.match(result.summary, /OPENAI_API_KEY=\[redacted\]/);
});
