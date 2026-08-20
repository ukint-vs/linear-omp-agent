import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test, vi } from "bun:test";
import { AgentRegistry, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent";
import type { IssueExecutionContext } from "../src/linear/api.js";
import {
  AgentTaskValidationError,
  OMP_PREFLIGHT_SKILL_COMMAND,
  OMP_PREFLIGHT_TOOL_NAMES,
  OmpPreflightNotQuiescedError,
  PREFLIGHT_CLASSIFICATION_PRECEDENCE,
  SpecificationPathError,
  buildOmpPreflightPrompt,
  buildOmpPreflightSdkOptions,
  evaluateCheapIssueGates,
  extractSpecificationPaths,
  extractVerificationCommands,
  parseAgentTaskMarkdown,
  preflightResultSchema,
  runOmpPreflight,
  selectPreflightClassification,
  validateSpecificationPaths,
  type OmpPreflightSession,
  type OmpPreflightSessionFactory,
  type PreflightClassification,
  type PreflightResult,
} from "../src/execution/preflight.js";

const directories: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function agentTask(specification = "`docs/specs/preflight.md`"): string {
  return `# Agent Task

## Outcome
Ship the preflight gate.

## Context
The bridge needs a deterministic gate.

## Specification
${specification}

## Scope
Only preflight behavior.

## Out of scope
Scheduling and deployment.

## Acceptance criteria
- Ready issues pass.

## Verification
\`bun test test/preflight.test.ts\`

## Deliverable
A tested preflight module.`;
}

function issue(overrides: Partial<IssueExecutionContext> = {}): IssueExecutionContext {
  return {
    id: "issue-id",
    identifier: "REM-8",
    title: "Add preflight",
    description: agentTask(),
    url: "https://linear.app/example/REM-8",
    branchName: "rem-8-preflight",
    state: { id: "ready-id", name: "Ready", type: "unstarted" },
    teamStates: [
      { id: "ready-id", name: "Ready", type: "unstarted" },
      { id: "started-id", name: "In Progress", type: "started" },
    ],
    parent: null,
    children: [],
    project: null,
    milestone: null,
    labels: [],
    blockers: [],
    ...overrides,
  };
}

function result(classification: PreflightClassification, specPaths: string[] = []): PreflightResult {
  return {
    classification,
    summary: `${classification} result`,
    evidence: [{ path: "docs/specs/preflight.md", line: 1, detail: `${classification} evidence` }],
    specPaths,
    assumptions: [],
  };
}

function createWorktree(): string {
  const worktree = mkdtempSync(path.join(tmpdir(), "linear-omp-preflight-"));
  directories.push(worktree);
  mkdirSync(path.join(worktree, "docs/specs"), { recursive: true });
  writeFileSync(path.join(worktree, "docs/specs/preflight.md"), "# Preflight\n");
  return worktree;
}

function installPreflightSkill(worktree: string): void {
  const skillDirectory = path.join(worktree, ".agents/skills/issue-preflight");
  mkdirSync(skillDirectory, { recursive: true });
  writeFileSync(
    path.join(skillDirectory, "SKILL.md"),
    "---\nname: issue-preflight\ndescription: Classify an issue without editing.\n---\nReturn the required structured result.\n",
  );
}

test("accepts exactly the five strict preflight classifications", () => {
  for (const classification of PREFLIGHT_CLASSIFICATION_PRECEDENCE) {
    assert.equal(preflightResultSchema.parse(result(classification)).classification, classification);
  }
  assert.throws(
    () => preflightResultSchema.parse({ ...result("READY"), classification: "UNKNOWN" }),
    /Invalid enum value/,
  );
  assert.throws(() => preflightResultSchema.parse({ ...result("READY"), extra: true }));
});

test("applies classification precedence deterministically", () => {
  assert.equal(selectPreflightClassification(["READY", "UNDERSPECIFIED"]), "UNDERSPECIFIED");
  assert.equal(selectPreflightClassification(["BLOCKED", "STALE", "READY"]), "STALE");
  assert.equal(
    selectPreflightClassification(["UNDERSPECIFIED", "BLOCKED", "STALE", "SPEC_CONFLICT"]),
    "SPEC_CONFLICT",
  );
  assert.equal(selectPreflightClassification([]), "READY");
});

test("parses every nonempty Agent Task section and ignores paths outside Specification", () => {
  const markdown = agentTask("[Canonical spec](docs/specs/preflight.md)").replace(
    "The bridge needs a deterministic gate.",
    "The bridge needs a deterministic gate. `docs/specs/not-a-spec-source.md`",
  );
  const parsed = parseAgentTaskMarkdown(markdown);

  assert.equal(parsed.outcome, "Ship the preflight gate.");
  assert.equal(parsed.outOfScope, "Scheduling and deployment.");
  assert.deepEqual(extractSpecificationPaths(parsed.specification), ["docs/specs/preflight.md"]);
});

test("extracts fenced, inline, and list verification commands in exact Markdown order", () => {
  const verification = [
    "Run `bun test test/unit.test.ts` and then `bun run typecheck`.",
    "- `bun run smoke:webhook -- --signed`",
    "2. bun run smoke:linear",
    "```bash",
    "bun run build",
    "# This comment is not a command.",
    "bun test test/integration.test.ts",
    "```",
    "* `bun test test/unit.test.ts`",
  ].join("\n");

  assert.deepEqual(extractVerificationCommands(verification), [
    "bun test test/unit.test.ts",
    "bun run typecheck",
    "bun run smoke:webhook -- --signed",
    "bun run smoke:linear",
    "bun run build",
    "bun test test/integration.test.ts",
    "bun test test/unit.test.ts",
  ]);
});

test("rejects missing and empty required Agent Task sections", () => {
  assert.throws(
    () => parseAgentTaskMarkdown(agentTask().replace(/\n## Acceptance criteria\n- Ready issues pass\.\n/, "\n")),
    (error) => error instanceof AgentTaskValidationError && error.issues.includes("Missing Acceptance criteria section"),
  );
  assert.throws(
    () => parseAgentTaskMarkdown(agentTask().replace("## Outcome\nShip the preflight gate.", "## Outcome\n")),
    (error) => error instanceof AgentTaskValidationError && error.issues.includes("Outcome section must not be empty"),
  );
});

test("ignores fake required headings inside a four-backtick fence", () => {
  const markdown = [
    "# Agent Task",
    "",
    "## Outcome",
    "Ship the preflight gate.",
    "",
    "````markdown",
    "```",
    "## Context",
    "Fake context.",
    "## Specification",
    "`docs/specs/preflight.md`",
    "```",
    "````",
  ].join("\n");

  assert.throws(
    () => parseAgentTaskMarkdown(markdown),
    (error) =>
      error instanceof AgentTaskValidationError &&
      error.issues.includes("Missing Context section") &&
      error.issues.includes("Missing Specification section"),
  );
});

test("validates complete bare Specification paths with Markdown list prefixes", async () => {
  const worktree = createWorktree();
  const specification = [
    "docs/specs/preflight.md",
    "- ./docs/specs/preflight.md#dash",
    "+ docs/specs/preflight.md#plus",
    "* docs/specs/preflight.md#star",
    "1. docs/specs/preflight.md#numbered",
    "docs/specs/preflight.md?raw=1",
  ].join("\n");

  assert.deepEqual(extractSpecificationPaths(specification), [
    "docs/specs/preflight.md",
    "./docs/specs/preflight.md#dash",
    "docs/specs/preflight.md#plus",
    "docs/specs/preflight.md#star",
    "docs/specs/preflight.md#numbered",
    "docs/specs/preflight.md?raw=1",
  ]);
  assert.deepEqual(await validateSpecificationPaths(worktree, specification), ["docs/specs/preflight.md"]);
});

test("rejects absolute, traversal, and missing Specification paths with typed errors", async () => {
  const worktree = createWorktree();
  const invalid: Array<[string, string]> = [
    ["/docs/specs/preflight.md", "absolute paths are not allowed"],
    ["- docs/../outside.md", "path traversal is not allowed"],
    ["[Spec](../docs/spec.md)", "path traversal is not allowed"],
    ["`../docs/spec.md`", "path traversal is not allowed"],
    ["* ..\\docs\\spec.md", "path traversal is not allowed"],
    ["1. docs/specs/missing.md", "file does not exist"],
  ];

  for (const [markdown, message] of invalid) {
    await assert.rejects(
      validateSpecificationPaths(worktree, markdown),
      (error) => error instanceof SpecificationPathError && error.message.includes(message),
    );
  }
});

test("rejects local absolute URI schemes in links, code spans, and bare paths", async () => {
  const worktree = createWorktree();
  const invalid: Array<[string, string]> = [
    ["[File](file:///tmp/docs/spec.md)", "file:///tmp/docs/spec.md"],
    ["`vscode://file/tmp/docs/spec.md`", "vscode://file/tmp/docs/spec.md"],
    ["file:///tmp/docs/spec.md", "file:///tmp/docs/spec.md"],
    ["[Encoded](<file%3A%2F%2F%2Ftmp%2Fdocs%2Fspec.md>)", "file%3A%2F%2F%2Ftmp%2Fdocs%2Fspec.md"],
  ];

  for (const [markdown, specPath] of invalid) {
    assert.deepEqual(extractSpecificationPaths(markdown), [specPath]);
    await assert.rejects(
      validateSpecificationPaths(worktree, markdown),
      (error) =>
        error instanceof SpecificationPathError
        && error.specPath === specPath
        && /absolute URI schemes are not allowed/.test(error.message),
    );
  }
});

test("ignores only remote HTTP documentation URLs", () => {
  const remote = [
    "[HTTPS](https://docs.example/spec.md#section)",
    "`http://docs.example/spec.md?raw=1`",
    "https://docs.example/spec.md",
  ].join("\n");

  assert.deepEqual(extractSpecificationPaths(remote), []);
  assert.deepEqual(extractSpecificationPaths("[Other](ssh://docs.example/spec.md)"), ["ssh://docs.example/spec.md"]);
});

test("rejects complete whitespace-containing path atoms instead of accepting valid suffixes", async () => {
  const worktree = createWorktree();
  const invalid: Array<[string, string]> = [
    ["`/tmp/private docs/specs/preflight.md`", "/tmp/private docs/specs/preflight.md"],
    ["[Spec](/tmp/private docs/specs/preflight.md)", "/tmp/private docs/specs/preflight.md"],
    ["`docs/specs/private docs/specs/preflight.md`", "docs/specs/private docs/specs/preflight.md"],
    ["- /tmp/private docs/specs/preflight.md", "/tmp/private docs/specs/preflight.md"],
    ["Canonical docs/specs/preflight.md", "Canonical docs/specs/preflight.md"],
  ];

  for (const [markdown, atom] of invalid) {
    assert.deepEqual(extractSpecificationPaths(markdown), [atom]);
    await assert.rejects(
      validateSpecificationPaths(worktree, markdown),
      (error) =>
        error instanceof SpecificationPathError
        && error.specPath === atom
        && /whitespace is not allowed/.test(error.message),
    );
  }
});

test("rejects Specification symlinks that resolve outside the worktree", async () => {
  const worktree = createWorktree();
  const outside = mkdtempSync(path.join(tmpdir(), "linear-omp-outside-"));
  directories.push(outside);
  const outsideFile = path.join(outside, "outside.md");
  writeFileSync(outsideFile, "outside\n");
  symlinkSync(outsideFile, path.join(worktree, "docs/specs/outside.md"));

  await assert.rejects(
    validateSpecificationPaths(worktree, "- docs/specs/outside.md"),
    (error) =>
      error instanceof SpecificationPathError
      && /path resolves outside the worktree/.test(error.message),
  );
});

test("requires exact Ready and unstarted Linear state", () => {
  const wrongName = evaluateCheapIssueGates(issue({ state: { id: "backlog", name: "ready", type: "unstarted" } }));
  const wrongType = evaluateCheapIssueGates(issue({ state: { id: "ready", name: "Ready", type: "started" } }));

  assert.equal(wrongName.ok, false);
  assert.equal(wrongName.ok ? undefined : wrongName.result.classification, "BLOCKED");
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.ok ? undefined : wrongType.result.classification, "BLOCKED");
});

test("rejects parent issues with children while allowing a child issue that is a leaf", () => {
  const parentIssue = evaluateCheapIssueGates(issue({
    children: [{ id: "child-id", identifier: "REM-9", title: "Child" }],
  }));
  const childIssue = evaluateCheapIssueGates(issue({
    parent: { id: "parent-id", identifier: "REM-7", title: "Parent" },
  }));

  assert.equal(parentIssue.ok, false);
  assert.match(parentIssue.ok ? "" : parentIssue.result.evidence[0].detail, /must be a leaf/);
  assert.equal(childIssue.ok, true);
});

test("blocks active blockers but ignores completed and canceled blockers", () => {
  const blocker = (identifier: string, type: string, unresolved: boolean) => ({
    relationId: `relation-${identifier}`,
    unresolved,
    source: {
      id: `id-${identifier}`,
      identifier,
      title: identifier,
      state: { id: `state-${type}`, name: type, type },
    },
  });
  const terminal = evaluateCheapIssueGates(issue({
    blockers: [blocker("REM-1", "completed", false), blocker("REM-2", "canceled", false)],
  }));
  const active = evaluateCheapIssueGates(issue({ blockers: [blocker("REM-3", "started", true)] }));

  assert.equal(terminal.ok, true);
  assert.equal(active.ok, false);
  assert.equal(active.ok ? undefined : active.result.classification, "BLOCKED");
  assert.match(active.ok ? "" : active.result.evidence[0].detail, /REM-3/);
});

test("classifies missing task contracts as UNDERSPECIFIED", () => {
  const gate = evaluateCheapIssueGates(issue({
    description: agentTask().replace(/\n## Verification\n`bun test test\/preflight\.test\.ts`\n/, "\n"),
  }));
  assert.equal(gate.ok, false);
  assert.equal(gate.ok ? undefined : gate.result.classification, "UNDERSPECIFIED");
});

test("builds a strict read-only OMP session configuration", () => {
  const options = buildOmpPreflightSdkOptions("/tmp/worktree", null as never);
  assert.deepEqual(options.toolNames, [...OMP_PREFLIGHT_TOOL_NAMES]);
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

test("invokes issue-preflight explicitly, validates output, and disposes the ephemeral session", async () => {
  const worktree = createWorktree();
  installPreflightSkill(worktree);
  const expected = result("READY", ["docs/specs/preflight.md"]);
  let disposed = false;
  let command = "";

  const createSession: OmpPreflightSessionFactory = async () => {
    const listeners: Array<(event: AgentSessionEvent) => void> = [];
    return {
      skills: [{
        name: "issue-preflight",
        description: "Classify an issue",
        filePath: path.join(worktree, ".agents/skills/issue-preflight/SKILL.md"),
        baseDir: path.join(worktree, ".agents/skills/issue-preflight"),
      }],
      get isStreaming() { return false; },
      subscribe(listener: (event: AgentSessionEvent) => void) {
        listeners.push(listener);
        return () => listeners.splice(listeners.indexOf(listener), 1);
      },
      async promptCustomMessage(_message: unknown, options: { queueChipText?: string }) {
        command = options.queueChipText ?? "";
        for (const listener of listeners) {
          listener({ type: "tool_execution_end", toolCallId: "yield-1", toolName: "yield", result: { details: { status: "success", data: expected } } });
          listener({ type: "agent_end", messages: [], isTerminal: true });
        }
      },
      async abort() {},
      async dispose() { disposed = true; },
    } as never;
  };

  const actual = await runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: ["docs/specs/preflight.md"],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 1_000,
    createSession,
  });

  assert.deepEqual(actual, expected);
  assert.equal(command.startsWith(`${OMP_PREFLIGHT_SKILL_COMMAND} `), true);
  assert.deepEqual(command.match(/\/skill:[A-Za-z0-9_-]+/g), [OMP_PREFLIGHT_SKILL_COMMAND]);
  assert.equal(command.includes("/skill:spec-drift"), false);
  assert.equal(buildOmpPreflightPrompt(issue(), []).startsWith(`${OMP_PREFLIGHT_SKILL_COMMAND} `), true);
  assert.equal(disposed, true);
});

test("disposes the ephemeral OMP session after failure and timeout", async () => {
  const worktree = createWorktree();
  installPreflightSkill(worktree);
  let failedDisposed = false;
  const failedFactory: OmpPreflightSessionFactory = async () => ({
    skills: [{
      name: "issue-preflight",
      filePath: path.join(worktree, ".agents/skills/issue-preflight/SKILL.md"),
      baseDir: path.join(worktree, ".agents/skills/issue-preflight"),
    }],
    isStreaming: false,
    subscribe: () => () => {},
    promptCustomMessage: async () => { throw new Error("provider failed"); },
    abort: async () => {},
    dispose: async () => { failedDisposed = true; },
  } as never);

  await assert.rejects(runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: [],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 1_000,
    createSession: failedFactory,
  }), /provider failed/);
  assert.equal(failedDisposed, true);

  vi.useFakeTimers();
  let aborted = false;
  let timedOutDisposed = false;
  const promptStarted = Promise.withResolvers<void>();
  const pendingPrompt = Promise.withResolvers<void>();
  const pendingAbort = Promise.withResolvers<void>();
  const pendingDispose = Promise.withResolvers<void>();
  const timeoutAbortStarted = Promise.withResolvers<void>();
  const timeoutDisposeStarted = Promise.withResolvers<void>();
  const timeoutFactory: OmpPreflightSessionFactory = async () => ({
    skills: [{
      name: "issue-preflight",
      filePath: path.join(worktree, ".agents/skills/issue-preflight/SKILL.md"),
      baseDir: path.join(worktree, ".agents/skills/issue-preflight"),
    }],
    isStreaming: true,
    subscribe: () => () => {},
    promptCustomMessage: () => {
      promptStarted.resolve();
      return pendingPrompt.promise;
    },
    abort: () => {
      aborted = true;
      timeoutAbortStarted.resolve();
      return pendingAbort.promise;
    },
    dispose: () => {
      timedOutDisposed = true;
      timeoutDisposeStarted.resolve();
      return pendingDispose.promise;
    },
  } as never);

  const timedPreflight = runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: [],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 5,
    createSession: timeoutFactory,
  });
  const timedRejection = assert.rejects(timedPreflight, /timed out/);
  await promptStarted.promise;
  vi.advanceTimersByTime(5);
  await timeoutAbortStarted.promise;
  pendingAbort.resolve();
  await timeoutDisposeStarted.promise;
  pendingDispose.resolve();
  await timedRejection;
  assert.equal(aborted, true);
  assert.equal(timedOutDisposed, true);
});

test("reports non-quiescence when timed-out session creation exceeds the fresh cleanup bound", async () => {
  const worktree = createWorktree();
  const factoryStarted = Promise.withResolvers<void>();
  const factoryResult = Promise.withResolvers<OmpPreflightSession>();
  const lateDisposed = Promise.withResolvers<void>();
  let factorySignal: AbortSignal | undefined;
  const createSession: OmpPreflightSessionFactory = ({ signal }) => {
    factorySignal = signal;
    factoryStarted.resolve();
    return factoryResult.promise;
  };

  const preflight = runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: [],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 5,
    createSession,
  });
  const rejection = assert.rejects(
    preflight,
    (error) =>
      error instanceof OmpPreflightNotQuiescedError
      && error.cause instanceof Error
      && /timed out/.test(error.cause.message),
  );
  await factoryStarted.promise;
  await rejection;
  assert.equal(factorySignal?.aborted, true);

  factoryResult.resolve({
    skills: [],
    isStreaming: false,
    subscribe: () => () => {},
    promptCustomMessage: async () => {},
    abort: async () => {},
    dispose: async () => { lateDisposed.resolve(); },
  } as never);
  await lateDisposed.promise;
});

test("reports non-quiescence when disposal exceeds the fresh cleanup bound", async () => {
  const worktree = createWorktree();
  installPreflightSkill(worktree);
  const expected = result("READY");
  const disposeStarted = Promise.withResolvers<void>();
  const pendingDispose = Promise.withResolvers<void>();
  const createSession: OmpPreflightSessionFactory = async () => {
    const listeners: Array<(event: AgentSessionEvent) => void> = [];
    return {
      skills: [{
        name: "issue-preflight",
        filePath: path.join(worktree, ".agents/skills/issue-preflight/SKILL.md"),
        baseDir: path.join(worktree, ".agents/skills/issue-preflight"),
      }],
      isStreaming: false,
      subscribe(listener: (event: AgentSessionEvent) => void) {
        listeners.push(listener);
        return () => {};
      },
      async promptCustomMessage() {
        for (const listener of listeners) {
          listener({ type: "tool_execution_end", toolCallId: "yield-1", toolName: "yield", result: { details: { status: "success", data: expected } } });
          listener({ type: "agent_end", messages: [], isTerminal: true });
        }
      },
      abort: async () => {},
      dispose: () => {
        disposeStarted.resolve();
        return pendingDispose.promise;
      },
    } as never;
  };

  const preflight = runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: [],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 10,
    createSession,
  });
  const rejection = assert.rejects(
    preflight,
    (error) =>
      error instanceof OmpPreflightNotQuiescedError
      && error.cause instanceof Error
      && /timed out/.test(error.cause.message),
  );
  await disposeStarted.promise;
  await rejection;
  pendingDispose.resolve();
});

test("external cancellation waits for preflight abort and disposal to quiesce", async () => {
  const worktree = createWorktree();
  installPreflightSkill(worktree);
  const controller = new AbortController();
  let factorySignal: AbortSignal | undefined;
  const promptStarted = Promise.withResolvers<void>();
  const pendingPrompt = Promise.withResolvers<void>();
  const abortStarted = Promise.withResolvers<void>();
  const disposeStarted = Promise.withResolvers<void>();
  const abortRelease = Promise.withResolvers<void>();
  const disposeRelease = Promise.withResolvers<void>();
  const createSession: OmpPreflightSessionFactory = async ({ signal }) => {
    factorySignal = signal;
    return {
      skills: [{
        name: "issue-preflight",
        filePath: path.join(worktree, ".agents/skills/issue-preflight/SKILL.md"),
        baseDir: path.join(worktree, ".agents/skills/issue-preflight"),
      }],
      isStreaming: true,
      subscribe: () => () => {},
      promptCustomMessage: () => {
        promptStarted.resolve();
        return pendingPrompt.promise;
      },
      abort: () => {
        abortStarted.resolve();
        return abortRelease.promise;
      },
      dispose: () => {
        disposeStarted.resolve();
        return disposeRelease.promise;
      },
    } as never;
  };

  const preflight = runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: [],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 1_000,
    signal: controller.signal,
    createSession,
  });
  let settled = false;
  void preflight.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  const rejection = assert.rejects(preflight, /stop requested/);

  await promptStarted.promise;
  controller.abort(new Error("stop requested"));
  await abortStarted.promise;
  assert.equal(settled, false);
  abortRelease.resolve();
  await disposeStarted.promise;
  assert.equal(settled, false);
  disposeRelease.resolve();
  await rejection;
  assert.equal(factorySignal?.aborted, true);
  assert.equal(settled, true);
});

test("external cancellation reports non-quiescence when abort exceeds the fresh cleanup bound", async () => {
  const worktree = createWorktree();
  installPreflightSkill(worktree);
  const controller = new AbortController();
  const promptStarted = Promise.withResolvers<void>();
  const pendingPrompt = Promise.withResolvers<void>();
  const abortStarted = Promise.withResolvers<void>();
  const abortRelease = Promise.withResolvers<void>();
  const disposeStarted = Promise.withResolvers<void>();
  const disposeRelease = Promise.withResolvers<void>();
  const createSession: OmpPreflightSessionFactory = async () => ({
    skills: [{
      name: "issue-preflight",
      filePath: path.join(worktree, ".agents/skills/issue-preflight/SKILL.md"),
      baseDir: path.join(worktree, ".agents/skills/issue-preflight"),
    }],
    isStreaming: true,
    subscribe: () => () => {},
    promptCustomMessage: () => {
      promptStarted.resolve();
      return pendingPrompt.promise;
    },
    abort: () => {
      abortStarted.resolve();
      return abortRelease.promise;
    },
    dispose: () => {
      disposeStarted.resolve();
      return disposeRelease.promise;
    },
  } as never);

  const preflight = runOmpPreflight({
    issue: issue(),
    worktreePath: worktree,
    specPaths: [],
    sessionDir: path.join(worktree, "sessions"),
    timeoutMs: 10,
    signal: controller.signal,
    createSession,
  });
  const rejection = assert.rejects(
    preflight,
    (error) =>
      error instanceof OmpPreflightNotQuiescedError
      && error.cause instanceof Error
      && /stop requested/.test(error.cause.message),
  );

  await promptStarted.promise;
  controller.abort(new Error("stop requested"));
  await abortStarted.promise;
  await rejection;
  abortRelease.resolve();
  await disposeStarted.promise;
  disposeRelease.resolve();
});
