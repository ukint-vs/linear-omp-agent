import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, test } from "bun:test";
import {
  AgentRegistry,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
  type SessionManager,
} from "@oh-my-pi/pi-coding-agent";
import type {
  OmpVerificationResult,
  OmpVerificationSession,
  OmpVerificationSessionFactory,
  RunOmpVerificationInput,
} from "../src/omp/runner.js";

const directories: string[] = [];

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
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function worktree(): string {
  const root = mkdtempSync(path.join(tmpdir(), "linear-omp-verification-"));
  directories.push(root);
  const skillDirectory = path.join(root, ".agents/skills/verify-pr");
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(path.join(skillDirectory, "SKILL.md"), `---
name: verify-pr
description: Independently verify a pull request without modifying it.
---

Verify the entire diff and return the required structured result.
`);
  return root;
}

const issue = {
  id: "issue-id",
  identifier: "REM-8",
  title: "Implement the execution bridge",
  url: "https://linear.app/example/REM-8",
  description: "Implement the approved issue and run bun test.",
};

function verificationInput(
  root: string,
  createSession: OmpVerificationSessionFactory,
  overrides: Partial<RunOmpVerificationInput> = {},
): RunOmpVerificationInput {
  return {
    issue,
    worktreePath: root,
    baseBranch: "main",
    verificationCommands: ["bun test"],
    sessionDir: path.join(root, "sessions"),
    timeoutMs: 1_000,
    createSession,
    runVerificationCommand: async () => ({ exitCode: 0 }),
    ...overrides,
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
  session: OmpVerificationSession;
  promptStarted: Promise<void>;
  emit(event: AgentSessionEvent): void;
  readonly promptText: string;
  readonly disposeFinished: Promise<void>;
  readonly disposed: boolean;
  readonly disposeCalls: number;
  readonly abortCalls: number;
};

type FakeSessionOptions = {
  onPrompt?: (control: FakeSessionControl) => void | Promise<void>;
  onAbort?: (control: FakeSessionControl) => void | Promise<void>;
  onDispose?: (control: FakeSessionControl) => void | Promise<void>;
};

function fakeSession(
  root: string,
  options: FakeSessionOptions | FakeSessionOptions["onPrompt"] = {},
): FakeSessionControl {
  const configured: FakeSessionOptions = typeof options === "function" ? { onPrompt: options } : options;
  const listeners = new Set<(event: AgentSessionEvent) => void>();
  const promptStarted = deferred<void>();
  const disposeFinished = deferred<void>();
  let promptText = "";
  let disposeCalls = 0;
  let streaming = true;
  let abortCalls = 0;
  let control!: FakeSessionControl;

  const session = {
    skills: [{
      name: "verify-pr",
      description: "Independently verify a pull request",
      filePath: path.join(root, ".agents/skills/verify-pr/SKILL.md"),
      baseDir: path.join(root, ".agents/skills/verify-pr"),
    }],
    get isStreaming() { return streaming; },
    subscribe(listener: (event: AgentSessionEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async promptCustomMessage(_message: unknown, options: { queueChipText?: string }) {
      promptText = options.queueChipText ?? "";
      promptStarted.resolve();
      await configured.onPrompt?.(control);
    },
    async abort() {
      abortCalls += 1;
      await configured.onAbort?.(control);
      streaming = false;
    },
    async dispose() {
      streaming = false;
      disposeCalls += 1;
      await configured.onDispose?.(control);
      disposeFinished.resolve();
    },
  } as OmpVerificationSession;

  control = {
    session,
    promptStarted: promptStarted.promise,
    emit(event) {
      if (event.type === "agent_end" && event.isTerminal !== false) streaming = false;
      for (const listener of [...listeners]) listener(event);
    },
    get promptText() { return promptText; },
    disposeFinished: disposeFinished.promise,
    get disposed() { return disposeCalls > 0; },
    get disposeCalls() { return disposeCalls; },
    get abortCalls() { return abortCalls; },
  };
  return control;
}

const pass: OmpVerificationResult = {
  classification: "PASS",
  summary: "The implementation satisfies the issue and its verification passes.",
  evidence: [{ path: "test/omp-verification.test.ts", line: 1, detail: "bun test passed." }],
};

const fail: OmpVerificationResult = {
  classification: "FAIL",
  summary: "The required verification failed.",
  evidence: [{ path: "src/omp/runner.ts", line: 1, detail: "A required behavior is missing." }],
};

function withRerunEvidence(result: OmpVerificationResult): OmpVerificationResult {
  return {
    ...result,
    evidence: [...result.evidence, {
      path: "bridge:verification-command",
      line: 1,
      detail: "\"bun test\" exited with code 0.",
    }],
  };
}

test("returns a strict PASS result from a fresh verify-pr skill run", async () => {
  const { OMP_VERIFICATION_SKILL_COMMAND, runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent(pass));
    active.emit(agentEnd(true));
  });

  assert.deepEqual(
    await runOmpVerification(verificationInput(root, async () => control.session)),
    withRerunEvidence(pass),
  );
  assert.equal(control.promptText.startsWith(`${OMP_VERIFICATION_SKILL_COMMAND} `), true);
  assert.match(control.promptText, /origin\/main\.\.\.HEAD/);
  assert.equal(control.disposed, true);
  assert.equal(control.disposeCalls, 1);
});

test("returns a strict FAIL result and disposes the fresh session", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent(fail));
    active.emit(agentEnd(true));
  });

  assert.deepEqual(
    await runOmpVerification(verificationInput(root, async () => control.session)),
    withRerunEvidence(fail),
  );
  assert.equal(control.disposed, true);
});

test("converts invalid structured output into FAIL evidence", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent({ ...pass, unexpected: true }));
    active.emit(agentEnd(true));
  });

  const result = await runOmpVerification(verificationInput(root, async () => control.session));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /invalid OMP verification result/i);
  assert.match(result.evidence[0]?.detail ?? "", /invalid OMP verification result/i);
  assert.equal(control.disposed, true);
});

test("restricts verification to read-only inspection without a shell or mutation tools", async () => {
  const { buildOmpVerificationSdkOptions, OMP_VERIFICATION_TOOL_NAMES } = await runnerModule();
  const options = buildOmpVerificationSdkOptions("/tmp/worktree", null as never, null as never);

  assert.deepEqual(options.toolNames, [...OMP_VERIFICATION_TOOL_NAMES]);
  assert.deepEqual(options.toolNames, ["read", "grep", "glob", "lsp"]);
  for (const mutationTool of ["bash", "write", "edit", "apply_patch", "task", "yield", "hub"]) {
    assert.equal(options.toolNames?.includes(mutationTool), false, mutationTool);
  }
  assert.equal(options.restrictToolNames, true);
  assert.equal(options.enableMCP, false);
  assert.equal(options.enableIrc, false);
  assert.equal(options.disableExtensionDiscovery, true);
  assert.equal(options.enableLsp, true);
  assert.equal(options.lspReadOnly, true);
  assert.equal(options.hasUI, false);
  assert.equal(options.outputSchemaMode, "strict");
  assert.equal(options.requireYieldTool, true);
  assert.ok(options.agentRegistry instanceof AgentRegistry);
});

test("the production verification factory creates a fresh file-backed manager", async () => {
  const { createOmpVerificationSession } = await runnerModule();
  const root = worktree();
  const sessionDir = path.join(root, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  const control = fakeSession(root);
  let managerCreate: [string, string] | undefined;
  let ensured = false;
  const manager = {
    async ensureOnDisk() {
      ensured = true;
    },
    async close() {},
  } as SessionManager;

  const session = await createOmpVerificationSession(
    {
      worktreePath: root,
      sessionDir,
      sessionFile: path.join(sessionDir, "must-not-be-opened.jsonl"),
    },
    {
      createSessionManager(worktreePath, directory) {
        managerCreate = [worktreePath, directory];
        return manager;
      },
      async createSdkSession(options: CreateAgentSessionOptions) {
        assert.equal(options.sessionManager, manager);
        return { session: control.session } as never;
      },
    },
  );

  assert.equal(session, control.session);
  assert.deepEqual(managerCreate, [root, sessionDir]);
  assert.equal(ensured, true);
  await session.dispose();
});

test("uses a new worktree-bound session identity for every verification", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const sessionFiles: string[] = [];
  const receivedWorktrees: string[] = [];

  for (let run = 0; run < 2; run += 1) {
    const control = fakeSession(root, (active) => {
      active.emit(yieldEvent(pass));
      active.emit(agentEnd(true));
    });
    await runOmpVerification(verificationInput(root, async (input) => {
      sessionFiles.push(input.sessionFile);
      receivedWorktrees.push(input.worktreePath);
      return control.session;
    }));
    assert.equal(control.disposed, true);
  }

  assert.equal(new Set(sessionFiles).size, 2);
  assert.equal(sessionFiles.every((file) => path.basename(file).startsWith("verify-pr-")), true);
  assert.deepEqual(receivedWorktrees, [realpathSync(root), realpathSync(root)]);
  assert.equal(sessionFiles.every((file) => path.dirname(file) === realpathSync(path.join(root, "sessions"))), true);
});

test("ignores nonterminal agent_end and waits for terminal completion", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent(pass));
    active.emit(agentEnd(false));
  });

  const pending = runOmpVerification(verificationInput(root, async () => control.session));
  await control.promptStarted;
  await Promise.resolve();
  assert.equal(control.disposed, false);

  control.emit(agentEnd(true));
  assert.deepEqual(await pending, withRerunEvidence(pass));
  assert.equal(control.disposed, true);
});

test("turns timeout into FAIL evidence, aborts, and disposes without provider calls", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, () => new Promise<void>(() => {}));

  const result = await runOmpVerification(verificationInput(
    root,
    async () => control.session,
    { timeoutMs: 5 },
  ));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /timed out/i);
  assert.match(result.evidence[0]?.detail ?? "", /timed out/i);
  assert.equal(control.abortCalls, 1);
  assert.equal(control.disposed, true);
  assert.doesNotMatch(result.summary, /abort failed|dispose failed/i);
  assert.equal(result.evidence.some(({ detail }) => /abort failed|dispose failed/i.test(detail)), false);
});

test("disposes a session that resolves after the whole-operation deadline without prompting it", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);
  const created = deferred<OmpVerificationSession>();

  const result = await runOmpVerification(verificationInput(
    root,
    async () => created.promise,
    { timeoutMs: 5 },
  ));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /timed out/i);
  assert.match(result.evidence[0]?.detail ?? "", /timed out/i);

  created.resolve(control.session);
  await control.disposeFinished;
  assert.equal(control.promptText, "");
  assert.equal(control.abortCalls, 0);
  assert.equal(control.disposeCalls, 1);
});

test("bounds delayed verification abort and still begins disposal", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, {
    onPrompt: () => new Promise(() => {}),
    onAbort: () => new Promise(() => {}),
  });

  const result = await runOmpVerification(verificationInput(
    root,
    async () => control.session,
    { timeoutMs: 5 },
  ));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /abort failed.*timed out/i);
  assert.equal(control.abortCalls, 1);
  assert.equal(control.disposed, true);
  assert.equal(control.disposeCalls, 1);
});

test("bounds delayed verification disposal after cleanup admission", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, {
    onPrompt(active) {
      active.emit(yieldEvent(pass));
      active.emit(agentEnd(true));
    },
    onDispose: () => new Promise(() => {}),
  });

  const result = await runOmpVerification(verificationInput(
    root,
    async () => control.session,
    { timeoutMs: 5 },
  ));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /dispose failed.*timed out/i);
  assert.equal(control.disposed, true);
  assert.equal(control.disposeCalls, 1);
});

test("cancellation aborts verification setup without suppressing cleanup", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);
  const controller = new AbortController();
  const commandStarted = deferred<void>();
  let receivedSignal: AbortSignal | undefined;
  let created = false;

  const pending = runOmpVerification(verificationInput(root, async () => {
    created = true;
    return control.session;
  }, {
    signal: controller.signal,
    runVerificationCommand: async ({ signal }) => {
      receivedSignal = signal;
      commandStarted.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      return { exitCode: 0 };
    },
  }));
  await commandStarted.promise;
  controller.abort(new Error("ownership lost"));
  const result = await pending;

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /ownership lost/i);
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(created, false);
});

test("aborts a hanging command rerun at the verification deadline without prompting OMP", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root);
  const timeoutMs = 20;
  const startedAt = Date.now();
  let receivedSignal: AbortSignal | undefined;
  let receivedDeadline: number | undefined;
  let created = false;

  const result = await runOmpVerification(verificationInput(root, async () => {
    created = true;
    return control.session;
  }, {
    timeoutMs,
    runVerificationCommand: async ({ signal, deadline }) => {
      receivedSignal = signal;
      receivedDeadline = deadline;
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { exitCode: 0 };
    },
  }));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /timed out/i);
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(Number.isFinite(receivedDeadline), true);
  assert.ok(receivedDeadline! >= startedAt);
  assert.ok(receivedDeadline! <= Date.now() + timeoutMs);
  assert.equal(created, false);
  assert.equal(control.promptText, "");
});

test("rejects FAIL without independent evidence", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent({ ...fail, evidence: [] }));
    active.emit(agentEnd(true));
  });

  const result = await runOmpVerification(verificationInput(root, async () => control.session));

  assert.equal(result.classification, "FAIL");
  assert.notEqual(result.summary, fail.summary);
  assert.match(result.summary, /FAIL requires verification evidence/i);
  assert.equal(control.disposed, true);
});

test("rejects PASS without independent evidence", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent({ ...pass, evidence: [] }));
    active.emit(agentEnd(true));
  });

  const result = await runOmpVerification(verificationInput(root, async () => control.session));

  assert.equal(result.classification, "FAIL");
  assert.match(result.summary, /PASS requires verification evidence/i);
  assert.equal(control.disposed, true);
});

test("reruns only the exact verification commands in order and records their exit codes", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const calls: Array<{ command: string; cwd: string; signal: AbortSignal; deadline: number }> = [];
  const control = fakeSession(root, (active) => {
    active.emit(yieldEvent(pass));
    active.emit(agentEnd(true));
  });

  const result = await runOmpVerification(verificationInput(root, async () => control.session, {
    verificationCommands: ["bun test -- --runInBand", "bun run smoke:webhook"],
    runVerificationCommand: async (input) => {
      calls.push(input);
      return { exitCode: 0 };
    },
  }));

  assert.deepEqual(calls.map(({ command, cwd }) => ({ command, cwd })), [
    { command: "bun test -- --runInBand", cwd: realpathSync(root) },
    { command: "bun run smoke:webhook", cwd: realpathSync(root) },
  ]);
  assert.equal(calls.every(({ deadline }) => Number.isFinite(deadline)), true);
  assert.equal(calls[0]?.deadline, calls[1]?.deadline);
  assert.equal(calls.every(({ signal }) => signal instanceof AbortSignal && !signal.aborted), true);
  assert.equal(calls[0]?.signal, calls[1]?.signal);
  assert.deepEqual(result.evidence.slice(-2), [
    {
      path: "bridge:verification-command",
      line: 1,
      detail: "\"bun test -- --runInBand\" exited with code 0.",
    },
    {
      path: "bridge:verification-command",
      line: 2,
      detail: "\"bun run smoke:webhook\" exited with code 0.",
    },
  ]);
  assert.match(control.promptText, /"verificationReruns"/);
});

test("returns FAIL when any exact command rerun exits nonzero", async () => {
  const { runOmpVerification } = await runnerModule();
  const root = worktree();
  const commands = ["bun test", "bun run smoke:webhook"];
  const calls: string[] = [];
  let created = false;

  const result = await runOmpVerification(verificationInput(root, async () => {
    created = true;
    return fakeSession(root).session;
  }, {
    verificationCommands: commands,
    runVerificationCommand: async ({ command }) => {
      calls.push(command);
      return { exitCode: command === commands[0] ? 1 : 0 };
    },
  }));

  assert.equal(result.classification, "FAIL");
  assert.deepEqual(calls, commands);
  assert.equal(created, false);
  assert.match(result.evidence[0]?.detail ?? "", /exited with code 1/);
  assert.match(result.evidence[1]?.detail ?? "", /exited with code 0/);
});
