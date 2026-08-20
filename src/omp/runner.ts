import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  AgentRegistry,
  buildSkillPromptMessage,
  createAgentSession,
  parseSkillInvocation,
  SessionManager,
  Settings,
  SKILL_PROMPT_MESSAGE_TYPE,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
} from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";
import { config } from "../config.js";
import { handleOmpEvent, ProgressReporter, redact } from "../progress.js";
import type { AgentSessionWebhook } from "../execution/dispatcher.js";

export const MAX_LINEAR_BODY_CHARS = 8_000;
export const OMP_IMPLEMENTATION_SKILL_COMMAND = "/skill:implement-issue";
export const OMP_VERIFICATION_SKILL_COMMAND = "/skill:verify-pr";
export const OMP_VERIFICATION_TOOL_NAMES = ["read", "grep", "glob", "lsp"] as const;

export const OMP_VERIFICATION_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["classification", "summary", "evidence"],
  properties: {
    classification: { type: "string", enum: ["PASS", "FAIL"] },
    summary: { type: "string", minLength: 1 },
    evidence: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "detail"],
        properties: {
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          detail: { type: "string", minLength: 1 },
        },
      },
      minItems: 1,
    },
  },
} as const;

export const OMP_IMPLEMENTATION_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["outcome", "summary", "verification", "changedFiles", "commit", "error"],
  properties: {
    outcome: {
      type: "string",
      enum: ["IMPLEMENTED", "WAITING_FOR_AGENT", "FAILED"],
    },
    summary: { type: "string", minLength: 1 },
    verification: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["command", "exitCode", "summary"],
        properties: {
          command: { type: "string", minLength: 1 },
          exitCode: { type: "integer" },
          summary: { type: "string", minLength: 1 },
        },
      },
    },
    changedFiles: {
      type: "array",
      uniqueItems: true,
      items: { type: "string", minLength: 1 },
    },
    commit: {
      anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
    },
    error: {
      anyOf: [{ type: "string", minLength: 1 }, { type: "null" }],
    },
  },
} as const;

const verificationSchema = z.object({
  command: z.string().trim().min(1),
  exitCode: z.number().int(),
  summary: z.string().trim().min(1),
}).strict();

export const ompImplementationResultSchema = z.object({
  outcome: z.enum(["IMPLEMENTED", "WAITING_FOR_AGENT", "FAILED"]),
  summary: z.string().trim().min(1),
  verification: z.array(verificationSchema),
  changedFiles: z.array(z.string().trim().min(1))
    .refine((files) => new Set(files).size === files.length, "changedFiles must be unique"),
  commit: z.string().trim().min(1).nullable(),
  error: z.string().trim().min(1).nullable(),
}).strict().superRefine((result, context) => {
  if (result.outcome === "IMPLEMENTED") {
    if (result.commit === null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["commit"], message: "IMPLEMENTED requires a commit" });
    }
    if (result.error !== null) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["error"], message: "IMPLEMENTED cannot include an error" });
    }
    if (result.verification.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verification"],
        message: "IMPLEMENTED requires verification evidence",
      });
    }
    result.verification.forEach((verification, index) => {
      if (verification.exitCode !== 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["verification", index, "exitCode"],
          message: "IMPLEMENTED verification must pass",
        });
      }
    });
    return;
  }

  if (result.commit !== null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["commit"],
      message: `${result.outcome} cannot include a commit`,
    });
  }
  if (result.error === null) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["error"],
      message: `${result.outcome} requires an error`,
    });
  }
});
const ompVerificationEvidenceSchema = z.object({
  path: z.string().trim().min(1),
  line: z.number().int().positive(),
  detail: z.string().trim().min(1),
}).strict();

export const ompVerificationResultSchema = z.object({
  classification: z.enum(["PASS", "FAIL"]),
  summary: z.string().trim().min(1),
  evidence: z.array(ompVerificationEvidenceSchema),
}).strict().superRefine((result, context) => {
  if (result.evidence.length === 0) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["evidence"],
      message: `${result.classification} requires verification evidence`,
    });
  }
});

export type OmpImplementationResult = z.infer<typeof ompImplementationResultSchema>;
export type OmpSessionIdentity = { sessionId: string; sessionFile: string };

export type OmpImplementationSession = Pick<
  AgentSession,
  | "abort"
  | "dispose"
  | "followUp"
  | "isStreaming"
  | "promptCustomMessage"
  | "sessionFile"
  | "sessionId"
  | "skills"
  | "subscribe"
>;

export type OmpImplementationSessionFactory = (input: {
  worktreePath: string;
  sessionDir: string;
  sessionFile?: string;
}) => Promise<OmpImplementationSession>;

export type RunOmpImplementationOptions = {
  verificationCommands: readonly string[];
  signal?: AbortSignal;
  sessionId?: string;
  /** Test seam; production resolves logical ids with SessionManager.list. */
  listSessions?: typeof SessionManager.list;
  onSessionCreated?: (identity: OmpSessionIdentity) => void | Promise<void>;
  /** Test seam; production uses the file-backed OMP SDK session factory. */
  createSession?: OmpImplementationSessionFactory;
  /** Test seam; production uses OMP_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Test seam; production uses OMP_SESSION_DIR. */
  sessionDir?: string;
  /** Test seam for delayed progress delivery. */
  reporter?: ProgressReporter;
};
export type OmpVerificationResult = z.infer<typeof ompVerificationResultSchema>;

export type OmpVerificationIssue = {
  id: string;
  identifier: string;
  title: string;
  url: string;
  description: string | null;
};

export type OmpVerificationSession = Pick<
  AgentSession,
  "abort" | "dispose" | "isStreaming" | "promptCustomMessage" | "skills" | "subscribe"
>;

export type OmpVerificationSessionFactory = (input: {
  worktreePath: string;
  sessionDir: string;
  sessionFile: string;
}) => Promise<OmpVerificationSession>;

export type OmpVerificationCommandResult = {
  exitCode: number;
};

export type OmpVerificationCommandRunner = (input: {
  command: string;
  cwd: string;
  signal: AbortSignal;
  deadline: number;
}) => Promise<OmpVerificationCommandResult>;

export type RunOmpVerificationInput = {
  issue: OmpVerificationIssue;
  worktreePath: string;
  baseBranch: string;
  verificationCommands: readonly string[];
  sessionDir?: string;
  timeoutMs?: number;
  /** Test seam; production always creates a fresh, file-backed OMP session. */
  createSession?: OmpVerificationSessionFactory;
  /** Test seam; production executes the exact commands in the assigned worktree. */
  runVerificationCommand?: OmpVerificationCommandRunner;
  /** Cancels setup, command reruns, or prompting while preserving bounded cleanup. */
  signal?: AbortSignal;
};

type ManagedSession = {
  session?: OmpImplementationSession;
  sessionReady: Promise<OmpImplementationSession>;
  unsubscribe: () => void;
  timeoutMs: number;
  disposePromise?: Promise<void>;
};

type CapturedOutput = { data?: unknown; error?: string };

const ompSessions = new Map<string, ManagedSession>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const MAX_OMP_CLEANUP_MS = 5_000;

class OmpDeadlineError extends Error {}

export class OmpNotQuiescedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OmpNotQuiescedError";
  }
}

type OmpDeadline = {
  signal: AbortSignal;
  run<T>(operation: () => PromiseLike<T>): Promise<T>;
  close(): void;
};

function createOmpDeadline(
  timeoutMs: number,
  message: string,
  externalSignal?: AbortSignal,
): OmpDeadline {
  const controller = new AbortController();
  const interrupted = new Promise<never>((_, reject) => {
    const rejectInterrupted = () => {
      const reason = controller.signal.reason;
      reject(reason instanceof Error ? reason : new Error(String(reason ?? "OMP operation aborted")));
    };
    controller.signal.addEventListener("abort", rejectInterrupted, { once: true });
    if (controller.signal.aborted) rejectInterrupted();
  });
  void interrupted.catch(() => {});
  const timeout = setTimeout(
    () => controller.abort(new OmpDeadlineError(message)),
    timeoutMs,
  );
  const abortFromExternal = () => {
    const reason = externalSignal?.reason;
    controller.abort(reason instanceof Error ? reason : new Error(String(reason ?? "OMP operation aborted")));
  };
  externalSignal?.addEventListener("abort", abortFromExternal, { once: true });
  if (externalSignal?.aborted) abortFromExternal();

  return {
    signal: controller.signal,
    run<T>(operation: () => PromiseLike<T>): Promise<T> {
      if (controller.signal.aborted) {
        const reason = controller.signal.reason;
        return Promise.reject(reason instanceof Error ? reason : new Error(String(reason ?? "OMP operation aborted")));
      }
      return Promise.race([Promise.resolve().then(operation), interrupted]);
    },
    close() {
      clearTimeout(timeout);
      externalSignal?.removeEventListener("abort", abortFromExternal);
    },
  };
}

function cleanupTimeoutMs(timeoutMs: number): number {
  return Math.min(timeoutMs, MAX_OMP_CLEANUP_MS);
}

function failedImplementationResult(error: unknown): OmpImplementationResult {
  const message = redact(errorMessage(error).trim() || "OMP implementation failed");
  return {
    outcome: "FAILED",
    summary: message,
    verification: [],
    changedFiles: [],
    commit: null,
    error: message,
  };
}

function failedVerificationResult(error: unknown): OmpVerificationResult {
  const message = redact(errorMessage(error).trim() || "OMP verification failed");
  return {
    classification: "FAIL",
    summary: message,
    evidence: [{ path: "omp:verify-pr", line: 1, detail: message }],
  };
}

function sanitizeVerificationResult(result: OmpVerificationResult): OmpVerificationResult {
  return {
    ...result,
    summary: redact(result.summary),
    evidence: result.evidence.map((evidence) => ({
      ...evidence,
      path: redact(evidence.path),
      detail: redact(evidence.detail),
    })),
  };
}

function sanitizeImplementationResult(result: OmpImplementationResult): OmpImplementationResult {
  return {
    ...result,
    summary: redact(result.summary),
    verification: result.verification.map((verification) => ({
      ...verification,
      command: redact(verification.command),
      summary: redact(verification.summary),
    })),
    error: result.error === null ? null : redact(result.error),
  };
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function resolveOmpSessionFile(
  sessionId: string,
  worktreePath: string,
  sessionDir: string,
  listSessions: typeof SessionManager.list,
): Promise<string> {
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const resolvedSessionDir = await realpath(sessionDir);
  const resolvedWorktreePath = await realpath(worktreePath);
  const matches = (await listSessions(resolvedWorktreePath, resolvedSessionDir))
    .filter((session) => session.id === sessionId);
  if (matches.length === 0) throw new Error("Persisted OMP session id was not found");
  if (matches.length !== 1) throw new Error("Persisted OMP session id is ambiguous");

  const match = matches[0]!;
  const sessionFile = await realpath(match.path);
  if (!isWithin(resolvedSessionDir, sessionFile)) {
    throw new Error("Persisted OMP session file is outside OMP_SESSION_DIR");
  }
  if (!(await stat(sessionFile)).isFile()) throw new Error("Persisted OMP session path is not a file");
  if (!match.cwd || await realpath(match.cwd) !== resolvedWorktreePath) {
    throw new Error("Persisted OMP session belongs to a different worktree");
  }
  return sessionFile;
}

export function buildOmpImplementationSdkOptions(
  worktreePath: string,
  sessionManager: SessionManager,
  settings: Settings,
): CreateAgentSessionOptions {
  return {
    cwd: worktreePath,
    sessionManager,
    settings,
    agentRegistry: new AgentRegistry(),
    hasUI: false,
    outputSchema: OMP_IMPLEMENTATION_OUTPUT_SCHEMA,
    outputSchemaMode: "strict",
    requireYieldTool: true,
  };
}

async function createOmpImplementationSession(input: {
  worktreePath: string;
  sessionDir: string;
  sessionFile?: string;
}): Promise<OmpImplementationSession> {
  await mkdir(input.sessionDir, { recursive: true, mode: 0o700 });
  const sessionDir = await realpath(input.sessionDir);
  const worktreePath = await realpath(input.worktreePath);
  let sessionManager: SessionManager;

  if (input.sessionFile) {
    const sessionFile = await realpath(input.sessionFile);
    if (!isWithin(sessionDir, sessionFile)) {
      throw new Error("Persisted OMP session file is outside OMP_SESSION_DIR");
    }
    if (!(await stat(sessionFile)).isFile()) throw new Error("Persisted OMP session path is not a file");
    sessionManager = await SessionManager.open(sessionFile, sessionDir, undefined, {
      initialCwd: worktreePath,
      suppressBreadcrumb: true,
    });
    if (await realpath(sessionManager.getCwd()) !== worktreePath) {
      await sessionManager.close();
      throw new Error("Persisted OMP session belongs to a different worktree");
    }
  } else {
    sessionManager = SessionManager.create(worktreePath, sessionDir);
  }

  try {
    await sessionManager.ensureOnDisk();
    const settings = await Settings.loadIsolated({
      cwd: worktreePath,
      overrides: { "secrets.enabled": true },
    });
    const { session } = await createAgentSession(
      buildOmpImplementationSdkOptions(worktreePath, sessionManager, settings),
    );
    return session;
  } catch (error) {
    await sessionManager.close();
    throw error;
  }
}

export function buildOmpVerificationSdkOptions(
  worktreePath: string,
  sessionManager: SessionManager,
  settings: Settings,
): CreateAgentSessionOptions {
  return {
    cwd: worktreePath,
    sessionManager,
    settings,
    agentRegistry: new AgentRegistry(),
    hasUI: false,
    toolNames: [...OMP_VERIFICATION_TOOL_NAMES],
    restrictToolNames: true,
    enableMCP: false,
    enableLsp: true,
    lspReadOnly: true,
    enableIrc: false,
    disableExtensionDiscovery: true,
    outputSchema: OMP_VERIFICATION_OUTPUT_SCHEMA,
    outputSchemaMode: "strict",
    requireYieldTool: true,
  };
}

export type OmpVerificationSessionFactoryDependencies = {
  /** Test seam proving the production factory creates rather than opens a session manager. */
  createSessionManager?: typeof SessionManager.create;
  /** Test seam avoiding a provider-backed SDK session. */
  createSdkSession?: typeof createAgentSession;
};

export async function createOmpVerificationSession(
  input: {
    worktreePath: string;
    sessionDir: string;
    sessionFile: string;
  },
  dependencies: OmpVerificationSessionFactoryDependencies = {},
): Promise<OmpVerificationSession> {
  const manager = (dependencies.createSessionManager ?? SessionManager.create)(
    input.worktreePath,
    input.sessionDir,
  );
  try {
    await manager.ensureOnDisk();
    const settings = await Settings.loadIsolated({
      cwd: input.worktreePath,
      overrides: { "secrets.enabled": true },
    });
    const { session } = await (dependencies.createSdkSession ?? createAgentSession)(
      buildOmpVerificationSdkOptions(input.worktreePath, manager, settings),
    );
    return session;
  } catch (error) {
    await manager.close();
    throw error;
  }
}

async function runBridgeVerificationCommand(
  input: { command: string; cwd: string; signal: AbortSignal; deadline: number },
): Promise<OmpVerificationCommandResult> {
  input.signal.throwIfAborted();
  const child = Bun.spawn({
    cmd: ["/bin/sh", "-c", input.command],
    cwd: input.cwd,
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    signal: input.signal,
  });
  const terminate = () => {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
  };
  input.signal.addEventListener("abort", terminate, { once: true });
  if (input.signal.aborted) terminate();
  try {
    return { exitCode: await child.exited };
  } finally {
    input.signal.removeEventListener("abort", terminate);
  }
}

function verificationCommandEvidence(
  commands: readonly string[],
  results: readonly OmpVerificationCommandResult[],
): OmpVerificationResult["evidence"] {
  return results.map((result, index) => ({
    path: "bridge:verification-command",
    line: index + 1,
    detail: redact(`${JSON.stringify(commands[index])} exited with code ${result.exitCode}.`),
  }));
}


export function buildOmpImplementationPrompt(
  payload: AgentSessionWebhook,
  worktreePath: string,
  verificationCommands: readonly string[],
): string {
  return `${OMP_IMPLEMENTATION_SKILL_COMMAND} ${JSON.stringify({
    assignedWorktree: path.resolve(worktreePath),
    issue: payload.agentSession?.issue ?? null,
    verificationCommands,
    promptContext: payload.promptContext ?? payload.agentSession?.promptContext ?? null,
    guidance: payload.guidance?.flatMap((rule) => rule.body?.trim() ? [rule.body.trim()] : []) ?? [],
    followUp: payload.action === "prompted"
      ? (payload.agentActivity?.content?.body?.trim() || null)
      : null,
  })}`;
}

export function buildOmpVerificationPrompt(input: {
  issue: OmpVerificationIssue;
  worktreePath: string;
  baseBranch: string;
  verificationReruns?: readonly { command: string; exitCode: number }[];
}): string {
  return `${OMP_VERIFICATION_SKILL_COMMAND} ${JSON.stringify({
    assignedWorktree: path.resolve(input.worktreePath),
    comparison: `origin/${input.baseBranch}...HEAD`,
    issue: input.issue,
    verificationReruns: input.verificationReruns ?? [],
  })}`;
}

export function buildOmpFollowUpPrompt(payload: AgentSessionWebhook): string {
  return payload.agentActivity?.content?.body?.trim()
    || payload.promptContext?.trim()
    || payload.agentSession?.promptContext?.trim()
    || "Continue the implementation from the existing session context.";
}

function captureStructuredYield(event: AgentSessionEvent): CapturedOutput | undefined {
  if (event.type !== "tool_execution_end" || event.toolName !== "yield") return undefined;
  const details = event.result?.details as {
    data?: unknown;
    error?: unknown;
    status?: unknown;
    type?: unknown;
  } | undefined;
  if (!details) return { error: "OMP yield did not include result details" };
  if (Array.isArray(details.type) && details.type.length > 0) return undefined;
  if (event.isError || details.status !== "success") {
    return {
      error: typeof details.error === "string"
        ? details.error
        : "OMP yield was rejected",
    };
  }
  if (!("data" in details)) {
    return { error: "OMP yield did not include structured data" };
  }
  return { data: details.data };
}

async function disposeOmpSession(agentSessionId: string): Promise<void> {
  const managed = ompSessions.get(agentSessionId);
  if (!managed) return;
  if (managed.disposePromise) return managed.disposePromise;

  const cleanup = (async () => {
    let session: OmpImplementationSession;
    try {
      session = await managed.sessionReady;
    } catch {
      // Session creation failed before an OMP session existed.
      if (ompSessions.get(agentSessionId) === managed) ompSessions.delete(agentSessionId);
      return;
    }

    let unsubscribeError: unknown;
    try {
      managed.unsubscribe();
    } catch (error) {
      unsubscribeError = error;
    }

    let disposeError: unknown;
    try {
      await session.dispose();
    } catch (error) {
      disposeError = error;
    }

    // A rejected dispose does not prove quiescence; retain this generation so
    // another run cannot claim the same live OMP session.
    if (!disposeError && ompSessions.get(agentSessionId) === managed) {
      ompSessions.delete(agentSessionId);
    }

    if (unsubscribeError && disposeError) {
      throw new AggregateError([unsubscribeError, disposeError], "OMP session cleanup failed");
    }
    if (disposeError) throw disposeError;
    if (unsubscribeError) throw unsubscribeError;
  })();
  managed.disposePromise = cleanup;
  return cleanup;
}

export async function runOmpImplementation(
  payload: AgentSessionWebhook,
  worktreePath: string,
  options: RunOmpImplementationOptions,
): Promise<OmpImplementationResult> {
  const agentSessionId = payload.agentSession?.id;
  if (!agentSessionId) return failedImplementationResult("agentSession.id is required to run OMP");
  if (ompSessions.has(agentSessionId)) {
    return failedImplementationResult("An OMP implementation session is already active");
  }

  const timeoutMs = options.timeoutMs ?? config.OMP_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return failedImplementationResult("OMP timeout must be a positive integer");
  }

  const deadline = createOmpDeadline(
    timeoutMs,
    `OMP implementation timed out after ${timeoutMs}ms`,
    options.signal,
  );
  const sessionDir = path.resolve(options.sessionDir ?? config.OMP_SESSION_DIR);
  const reporter = options.reporter ?? new ProgressReporter({ agentSessionId });
  const createSession = options.createSession ?? createOmpImplementationSession;
  let createSessionPromise: Promise<OmpImplementationSession> | undefined;
  let managed: ManagedSession | undefined;
  let captureOutput = () => {};
  let result: OmpImplementationResult | undefined;

  try {
    const sessionId = options.sessionId;
    const persistedSessionFile = sessionId === undefined
      ? undefined
      : await deadline.run(() => resolveOmpSessionFile(
        sessionId,
        worktreePath,
        sessionDir,
        options.listSessions ?? SessionManager.list,
      ));
    createSessionPromise = Promise.resolve().then(() => createSession({
      worktreePath,
      sessionDir,
      sessionFile: persistedSessionFile,
    }));
    let managedEntry!: ManagedSession;
    const sessionReady = createSessionPromise.then((session) => {
      managedEntry.session = session;
      return session;
    });
    managedEntry = {
      sessionReady,
      unsubscribe: () => {},
      timeoutMs,
    };
    managed = managedEntry;
    // Reserve this Agent Session before awaiting setup so a late factory
    // cannot lose ownership while the implementation deadline is unwinding.
    ompSessions.set(agentSessionId, managed);
    const session = await deadline.run(() => createSessionPromise!);
    managed.session = session;
    managed.unsubscribe = session.subscribe((event) => handleOmpEvent(event, reporter));

    const sessionFile = session.sessionFile;
    if (!sessionFile) throw new Error("OMP session is not file-backed");
    await deadline.run(() => Promise.resolve(options.onSessionCreated?.({
      sessionId: session.sessionId,
      sessionFile,
    })));
    if (ompSessions.get(agentSessionId) !== managed) {
      throw new Error("OMP implementation session was cancelled before prompt");
    }

    let output: CapturedOutput | undefined;
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    captureOutput = session.subscribe((event) => {
      output = captureStructuredYield(event) ?? output;
      if (event.type === "agent_end" && event.isTerminal !== false) resolveTerminal();
    });

    const prompt = buildOmpImplementationPrompt(payload, worktreePath, options.verificationCommands);
    const invocation = parseSkillInvocation(prompt);
    if (invocation?.name !== "implement-issue") {
      throw new Error("Invalid OMP implementation skill invocation");
    }
    const skill = session.skills.find((candidate) => candidate.name === invocation.name);
    if (!skill) throw new Error("Required OMP skill implement-issue was not discovered in the worktree");
    const built = await deadline.run(() => buildSkillPromptMessage(skill, invocation.args, "user"));

    reporter.startHeartbeat();
    await deadline.run(() => session.promptCustomMessage(
      {
        customType: SKILL_PROMPT_MESSAGE_TYPE,
        content: built.message,
        display: true,
        details: built.details,
        attribution: "user",
      },
      { streamingBehavior: "followUp", queueChipText: prompt },
    ).then(() => terminal));

    if (output?.error) throw new Error(output.error);
    if (!("data" in (output ?? {}))) {
      throw new Error("OMP implementation completed without structured output");
    }
    const parsed = ompImplementationResultSchema.safeParse(output?.data);
    result = parsed.success
      ? sanitizeImplementationResult(parsed.data)
      : failedImplementationResult(`Invalid OMP implementation result: ${parsed.error.message}`);
  } catch (error) {
    result = failedImplementationResult(error);
  } finally {
    const cleanupErrors: string[] = [];
    try {
      captureOutput();
    } catch (error) {
      cleanupErrors.push(`OMP output subscription cleanup failed: ${errorMessage(error)}`);
    }
    reporter.clearToolRuns();
    reporter.stopHeartbeat();

    const cleanupDeadline = deadline.signal.aborted
      ? createOmpDeadline(
        cleanupTimeoutMs(timeoutMs),
        `OMP implementation cleanup timed out after ${cleanupTimeoutMs(timeoutMs)}ms`,
      )
      : deadline;
    let quiescenceError: OmpNotQuiescedError | undefined;
    if (managed?.session?.isStreaming && result?.outcome === "FAILED") {
      try {
        await cleanupDeadline.run(() => managed!.session!.abort());
      } catch (error) {
        if (error instanceof OmpDeadlineError) {
          quiescenceError = new OmpNotQuiescedError(error.message);
        }
        cleanupErrors.push(`OMP abort failed: ${errorMessage(error)}`);
      }
    }

    const flush = reporter.flush().then(
      () => undefined,
      (error) => `OMP progress flush failed: ${errorMessage(error)}`,
    );
    let dispose: Promise<string | undefined> | undefined;
    if (managed) {
      dispose = disposeOmpSession(agentSessionId).then(
        () => undefined,
        (error) => `OMP dispose failed: ${errorMessage(error)}`,
      );
    }

    try {
      const outcomes = await cleanupDeadline.run(() => Promise.all([
        flush,
        dispose ?? Promise.resolve(undefined),
      ]));
      cleanupErrors.push(...outcomes.filter((error): error is string => error !== undefined));
    } catch (error) {
      if (error instanceof OmpDeadlineError) {
        quiescenceError = new OmpNotQuiescedError(error.message);
      }
      if (!(error instanceof OmpDeadlineError && !managed)) {
        cleanupErrors.push(errorMessage(error));
      }
    } finally {
      if (cleanupDeadline !== deadline) cleanupDeadline.close();
      deadline.close();
    }

    if (cleanupErrors.length) {
      const prior = result?.error ? `${result.error}; ` : "";
      result = failedImplementationResult(`${prior}${cleanupErrors.join("; ")}`);
    }
    if (managed && ompSessions.get(agentSessionId) === managed) {
      quiescenceError ??= new OmpNotQuiescedError(
        "OMP implementation session cleanup did not quiesce",
      );
    }
    if (quiescenceError) throw quiescenceError;
  }

  return result ?? failedImplementationResult("OMP implementation ended without a result");
}

export async function runOmpVerification(input: RunOmpVerificationInput): Promise<OmpVerificationResult> {
  const timeoutMs = input.timeoutMs ?? config.OMP_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return failedVerificationResult("OMP verification timeout must be a positive integer");
  }
  if (!input.baseBranch.trim()) return failedVerificationResult("OMP verification base branch is required");

  const operation = createOmpDeadline(
    timeoutMs,
    `OMP verification timed out after ${timeoutMs}ms`,
    input.signal,
  );
  let session: OmpVerificationSession | undefined;
  let createSessionPromise: Promise<OmpVerificationSession> | undefined;
  let unsubscribe = () => {};
  let result: OmpVerificationResult | undefined;
  let commandEvidence: OmpVerificationResult["evidence"] = [];
  const deadline = Date.now() + timeoutMs;
  let disposePromise: Promise<void> | undefined;
  const beginDispose = (target: OmpVerificationSession): Promise<void> => {
    if (disposePromise) return disposePromise;
    try {
      disposePromise = Promise.resolve(target.dispose());
    } catch (error) {
      disposePromise = Promise.reject(error);
    }
    void disposePromise.catch(() => {});
    return disposePromise;
  };

  try {
    if (input.verificationCommands.length === 0) {
      throw new Error("OMP verification requires at least one exact verification command");
    }
    if (input.verificationCommands.some((command) => !command.trim())) {
      throw new Error("OMP verification commands must be nonempty");
    }

    const sessionDir = path.resolve(input.sessionDir ?? config.OMP_SESSION_DIR);
    await operation.run(() => mkdir(sessionDir, { recursive: true, mode: 0o700 }));
    const resolvedSessionDir = await operation.run(() => realpath(sessionDir));
    const resolvedWorktreePath = await operation.run(() => realpath(input.worktreePath));
    const runCommand = input.runVerificationCommand ?? runBridgeVerificationCommand;
    const commandResults: OmpVerificationCommandResult[] = [];
    for (const command of input.verificationCommands) {
      const commandResult = await operation.run(() => runCommand({
        command,
        cwd: resolvedWorktreePath,
        signal: operation.signal,
        deadline,
      }));
      if (!Number.isInteger(commandResult.exitCode) || commandResult.exitCode < 0) {
        throw new Error(`Verification command returned invalid exit code: ${commandResult.exitCode}`);
      }
      commandResults.push(commandResult);
    }
    commandEvidence = verificationCommandEvidence(input.verificationCommands, commandResults);
    if (commandResults.some(({ exitCode }) => exitCode !== 0)) {
      result = {
        classification: "FAIL",
        summary: "A bridge-controlled verification command failed.",
        evidence: commandEvidence,
      };
      return result;
    }

    const sessionFile = path.join(resolvedSessionDir, `verify-pr-${randomUUID()}.jsonl`);
    const createSession = input.createSession ?? createOmpVerificationSession;
    createSessionPromise = Promise.resolve().then(() => createSession({
      worktreePath: resolvedWorktreePath,
      sessionDir: resolvedSessionDir,
      sessionFile,
    }));
    session = await operation.run(() => createSessionPromise!);

    let output: CapturedOutput | undefined;
    let resolveTerminal!: () => void;
    const terminal = new Promise<void>((resolve) => {
      resolveTerminal = resolve;
    });
    unsubscribe = session.subscribe((event) => {
      output = captureStructuredYield(event) ?? output;
      if (event.type === "agent_end" && event.isTerminal !== false) resolveTerminal();
    });

    const prompt = buildOmpVerificationPrompt({
      issue: input.issue,
      worktreePath: resolvedWorktreePath,
      baseBranch: input.baseBranch,
      verificationReruns: input.verificationCommands.map((command, index) => ({
        command,
        exitCode: commandResults[index]!.exitCode,
      })),
    });
    const invocation = parseSkillInvocation(prompt);
    if (invocation?.name !== "verify-pr") throw new Error("Invalid OMP verification skill invocation");
    const skill = session.skills.find((candidate) => candidate.name === invocation.name);
    if (!skill) throw new Error("Required OMP skill verify-pr was not discovered in the worktree");
    const built = await operation.run(() => buildSkillPromptMessage(skill, invocation.args, "user"));

    await operation.run(() => session!.promptCustomMessage(
      {
        customType: SKILL_PROMPT_MESSAGE_TYPE,
        content: built.message,
        display: true,
        details: built.details,
        attribution: "user",
      },
      { streamingBehavior: "followUp", queueChipText: prompt },
    ).then(() => terminal));

    if (output?.error) throw new Error(output.error);
    if (!("data" in (output ?? {}))) throw new Error("OMP verification completed without structured output");
    const parsed = ompVerificationResultSchema.safeParse(output?.data);
    if (parsed.success) {
      const sanitized = sanitizeVerificationResult(parsed.data);
      result = { ...sanitized, evidence: [...sanitized.evidence, ...commandEvidence] };
    } else {
      const invalid = failedVerificationResult(`Invalid OMP verification result: ${parsed.error.message}`);
      result = { ...invalid, evidence: [...invalid.evidence, ...commandEvidence] };
    }
  } catch (error) {
    const failed = failedVerificationResult(error);
    result = { ...failed, evidence: [...failed.evidence, ...commandEvidence] };
  } finally {
    operation.close();
    const cleanupErrors: string[] = [];
    let quiescenceError: OmpNotQuiescedError | undefined;
    try {
      unsubscribe();
    } catch (error) {
      cleanupErrors.push(`OMP verification subscription cleanup failed: ${errorMessage(error)}`);
    }

    if (session) {
      if (session.isStreaming && result?.classification === "FAIL") {
        const abortDeadline = createOmpDeadline(
          cleanupTimeoutMs(timeoutMs),
          `OMP verification abort timed out after ${cleanupTimeoutMs(timeoutMs)}ms`,
        );
        try {
          await abortDeadline.run(() => session!.abort());
        } catch (error) {
          if (input.signal?.aborted && error instanceof OmpDeadlineError) {
            quiescenceError = new OmpNotQuiescedError(error.message);
          }
          cleanupErrors.push(`OMP verification abort failed: ${errorMessage(error)}`);
        } finally {
          abortDeadline.close();
        }
      }

      const disposeDeadline = createOmpDeadline(
        cleanupTimeoutMs(timeoutMs),
        `OMP verification dispose timed out after ${cleanupTimeoutMs(timeoutMs)}ms`,
      );
      const disposing = beginDispose(session);
      try {
        await disposeDeadline.run(() => disposing);
      } catch (error) {
        if (input.signal?.aborted && error instanceof OmpDeadlineError) {
          quiescenceError = new OmpNotQuiescedError(error.message);
        }
        cleanupErrors.push(`OMP verification dispose failed: ${errorMessage(error)}`);
      } finally {
        disposeDeadline.close();
      }
    } else if (createSessionPromise) {
      const lateCleanup = createSessionPromise.then(
        (created) => beginDispose(created),
        () => undefined,
      );
      void lateCleanup.catch(() => {});
      const cleanupDeadline = createOmpDeadline(
        cleanupTimeoutMs(timeoutMs),
        `OMP verification late-session cleanup timed out after ${cleanupTimeoutMs(timeoutMs)}ms`,
      );
      try {
        await cleanupDeadline.run(() => lateCleanup);
      } catch (error) {
        if (input.signal?.aborted && error instanceof OmpDeadlineError) {
          quiescenceError = new OmpNotQuiescedError(error.message);
        }
        if (!(error instanceof OmpDeadlineError)) {
          cleanupErrors.push(`OMP verification dispose failed: ${errorMessage(error)}`);
        }
      } finally {
        cleanupDeadline.close();
      }
    }

    if (cleanupErrors.length) {
      const cleanupFailure = cleanupErrors.join("; ");
      const failure = result?.classification === "FAIL"
        ? `${result.summary}; ${cleanupFailure}`
        : cleanupFailure;
      const failed = failedVerificationResult(failure);
      result = {
        ...failed,
        evidence: [...(result?.evidence ?? commandEvidence), ...failed.evidence],
      };
    }
    if (quiescenceError) throw quiescenceError;
  }

  return result ?? failedVerificationResult("OMP verification ended without a result");
}

export async function queueOmpFollowUp(agentSessionId: string, prompt: string): Promise<boolean> {
  const managed = ompSessions.get(agentSessionId);
  if (!managed?.session?.isStreaming) return false;
  await managed.session.followUp(prompt);
  return true;
}

export async function abortOmpSession(agentSessionId: string): Promise<boolean> {
  const managed = ompSessions.get(agentSessionId);
  if (!managed) return false;

  let aborted = false;
  let abortError: unknown;
  let quiescenceError: OmpNotQuiescedError | undefined;
  const abortDeadline = createOmpDeadline(
    cleanupTimeoutMs(managed.timeoutMs),
    `OMP abort timed out after ${cleanupTimeoutMs(managed.timeoutMs)}ms`,
  );
  try {
    if (managed.session?.isStreaming) {
      aborted = true;
      await abortDeadline.run(() => managed.session!.abort());
    }
  } catch (error) {
    abortError = error;
    if (error instanceof OmpDeadlineError) {
      quiescenceError = new OmpNotQuiescedError(error.message);
    }
  } finally {
    abortDeadline.close();
  }

  let disposeError: unknown;
  const disposeDeadline = createOmpDeadline(
    cleanupTimeoutMs(managed.timeoutMs),
    `OMP dispose timed out after ${cleanupTimeoutMs(managed.timeoutMs)}ms`,
  );
  const disposing = disposeOmpSession(agentSessionId);
  try {
    await disposeDeadline.run(() => disposing);
  } catch (error) {
    disposeError = error;
    if (error instanceof OmpDeadlineError) {
      quiescenceError = new OmpNotQuiescedError(error.message);
    }
  } finally {
    disposeDeadline.close();
  }

  if (!quiescenceError && ompSessions.get(agentSessionId) === managed) {
    quiescenceError = new OmpNotQuiescedError(
      "OMP session cleanup did not quiesce",
    );
  }
  if (quiescenceError) throw quiescenceError;
  if (abortError && disposeError) {
    throw new AggregateError([abortError, disposeError], "OMP abort and dispose failed");
  }
  if (abortError) throw abortError;
  if (disposeError) throw disposeError;
  return aborted;
}

