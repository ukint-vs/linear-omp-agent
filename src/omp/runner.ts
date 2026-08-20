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

export type OmpImplementationResult = z.infer<typeof ompImplementationResultSchema>;
export type OmpSessionIdentity = { sessionId: string; sessionFile: string };

export type OmpImplementationSession = Pick<
  AgentSession,
  | "abort"
  | "dispose"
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

