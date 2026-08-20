import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  AgentRegistry,
  buildSkillPromptMessage,
  createAgentSession,
  parseSkillInvocation,
  SessionManager,
  SKILL_PROMPT_MESSAGE_TYPE,
  type AgentSession,
  type AgentSessionEvent,
  type CreateAgentSessionOptions,
} from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";
import type { IssueExecutionContext } from "../linear/api.js";

export const PREFLIGHT_CLASSIFICATION_PRECEDENCE = [
  "SPEC_CONFLICT",
  "STALE",
  "BLOCKED",
  "UNDERSPECIFIED",
  "READY",
] as const;

export type PreflightClassification = (typeof PREFLIGHT_CLASSIFICATION_PRECEDENCE)[number];

export const PREFLIGHT_CLASSIFICATION_DEFINITIONS: Record<PreflightClassification, string> = {
  READY: "Current code and canonical documents make the issue executable.",
  BLOCKED: "A Linear or environment prerequisite is unresolved.",
  STALE: "The work already landed or issue assumptions no longer match current main.",
  UNDERSPECIFIED: "An implementation decision, acceptance criterion, or verification contract is missing.",
  SPEC_CONFLICT: "The issue, specification, or ADR sources contradict one another.",
};

const classificationSchema = z.enum(PREFLIGHT_CLASSIFICATION_PRECEDENCE);
const evidenceSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().positive(),
  detail: z.string().min(1),
}).strict();

export const preflightResultSchema = z.object({
  classification: classificationSchema,
  summary: z.string().min(1),
  evidence: z.array(evidenceSchema),
  specPaths: z.array(z.string().min(1)).refine((paths) => new Set(paths).size === paths.length, "specPaths must be unique"),
  assumptions: z.array(z.string().min(1)),
}).strict();

export type PreflightEvidence = z.infer<typeof evidenceSchema>;
export type PreflightResult = z.infer<typeof preflightResultSchema>;

export const PREFLIGHT_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["classification", "summary", "evidence", "specPaths", "assumptions"],
  properties: {
    classification: { type: "string", enum: [...PREFLIGHT_CLASSIFICATION_PRECEDENCE] },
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
    },
    specPaths: { type: "array", uniqueItems: true, items: { type: "string", minLength: 1 } },
    assumptions: { type: "array", items: { type: "string", minLength: 1 } },
  },
} as const;

const REQUIRED_SECTIONS = {
  outcome: "Outcome",
  context: "Context",
  specification: "Specification",
  scope: "Scope",
  outOfScope: "Out of scope",
  acceptanceCriteria: "Acceptance criteria",
  verification: "Verification",
  deliverable: "Deliverable",
} as const;

export type AgentTaskSections = { [K in keyof typeof REQUIRED_SECTIONS]: string };

type Heading = { line: number; level: number; title: string };

export class AgentTaskValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(issues.join("; "));
    this.name = "AgentTaskValidationError";
  }
}

export class SpecificationPathError extends Error {
  constructor(readonly specPath: string, message: string) {
    super(`${specPath}: ${message}`);
    this.name = "SpecificationPathError";
  }
}

const MAX_OMP_PREFLIGHT_CLEANUP_MS = 5_000;

export class OmpPreflightNotQuiescedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OmpPreflightNotQuiescedError";
  }
}

function normalizedHeading(title: string): string {
  return title.trim().replace(/\s+/g, " ").toLowerCase();
}

function markdownHeadings(lines: readonly string[]): Heading[] {
  const headings: Heading[] = [];
  let fence: { marker: "`" | "~"; length: number } | undefined;

  for (let line = 0; line < lines.length; line += 1) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(lines[line]);
    if (fenceMatch) {
      const marker = fenceMatch[1][0] as "`" | "~";
      if (!fence) fence = { marker, length: fenceMatch[1].length };
      else if (
        fence.marker === marker &&
        fenceMatch[1].length >= fence.length &&
        /^[ \t]*$/.test(fenceMatch[2])
      ) {
        fence = undefined;
      }
      continue;
    }
    if (fence) continue;

    const match = /^\s{0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/.exec(lines[line]);
    if (!match) continue;
    const title = match[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
    headings.push({ line, level: match[1].length, title });
  }

  return headings;
}

export function parseAgentTaskMarkdown(markdown: string): AgentTaskSections {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const headings = markdownHeadings(lines);
  const agentTaskHeadings = headings.filter((heading) => normalizedHeading(heading.title) === "agent task");

  if (agentTaskHeadings.length !== 1) {
    throw new AgentTaskValidationError([
      agentTaskHeadings.length === 0 ? "Missing Agent Task section" : "Agent Task section must appear exactly once",
    ]);
  }

  const agentTask = agentTaskHeadings[0];
  const nextTopLevel = headings.find((heading) => heading.line > agentTask.line && heading.level <= agentTask.level);
  const endLine = nextTopLevel?.line ?? lines.length;
  const sectionByTitle = new Map<string, Heading[]>();

  for (const heading of headings) {
    if (heading.line <= agentTask.line || heading.line >= endLine || heading.level <= agentTask.level) continue;
    const title = normalizedHeading(heading.title);
    if (!Object.values(REQUIRED_SECTIONS).some((required) => normalizedHeading(required) === title)) continue;
    const matches = sectionByTitle.get(title) ?? [];
    matches.push(heading);
    sectionByTitle.set(title, matches);
  }

  const issues: string[] = [];
  const sections = {} as { -readonly [K in keyof AgentTaskSections]: AgentTaskSections[K] };
  const recognized = [...sectionByTitle.values()].flat().sort((left, right) => left.line - right.line);

  for (const [key, displayName] of Object.entries(REQUIRED_SECTIONS) as Array<[keyof AgentTaskSections, string]>) {
    const matches = sectionByTitle.get(normalizedHeading(displayName)) ?? [];
    if (matches.length === 0) {
      issues.push(`Missing ${displayName} section`);
      continue;
    }
    if (matches.length > 1) {
      issues.push(`${displayName} section must appear exactly once`);
      continue;
    }

    const heading = matches[0];
    const nextSection = recognized.find((candidate) => candidate.line > heading.line);
    const body = lines.slice(heading.line + 1, nextSection?.line ?? endLine).join("\n").trim();
    if (!body) {
      issues.push(`${displayName} section must not be empty`);
      continue;
    }
    sections[key] = body;
  }

  if (issues.length) throw new AgentTaskValidationError(issues);
  return sections;
}

const MARKDOWN_PATH_ATOM = /!?\[[^\]\n]*\]\(\s*(<[^>\n]*>|[^)\n]*?)\s*\)|(`+)([^\n]*?)\2|^[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?([^\n]*?\.md(?:[?#][^\s]*)?)[ \t]*$/gim;
const MARKDOWN_CODE_SPAN = /(`+)([^\n]*?)\1/g;
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

function isPermittedRemoteDocumentationUrl(candidate: string): boolean {
  try {
    const url = new URL(candidate);
    return (url.protocol === "http:" || url.protocol === "https:") && /\.md$/i.test(url.pathname);
  } catch {
    return false;
  }
}

function hasUriScheme(value: string): boolean {
  if (URI_SCHEME.test(value)) return true;
  try {
    return URI_SCHEME.test(decodeURIComponent(value));
  } catch {
    return false;
  }
}

export function extractSpecificationPaths(specification: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const match of specification.matchAll(MARKDOWN_PATH_ATOM)) {
    const atom = (match[1] ?? match[3] ?? match[4]).trim();
    const candidate = atom.startsWith("<") && atom.endsWith(">") ? atom.slice(1, -1) : atom;
    if (!/\.md(?:[?#][^\s]*)?(?:$|\s)/i.test(candidate)) continue;
    if (isPermittedRemoteDocumentationUrl(candidate) || seen.has(candidate)) continue;
    seen.add(candidate);
    paths.push(candidate);
  }
  return paths;
}

export function extractVerificationCommands(verificationMarkdown: string): string[] {
  const commands: string[] = [];
  const lines = verificationMarkdown.replace(/\r\n?/g, "\n").split("\n");
  let fence: { marker: "`" | "~"; length: number } | undefined;

  for (const line of lines) {
    const fenceMatch = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0] as "`" | "~";
      if (!fence) {
        fence = { marker, length: fenceMatch[1].length };
        continue;
      }
      if (
        fence.marker === marker
        && fenceMatch[1].length >= fence.length
        && /^[ \t]*$/.test(fenceMatch[2])
      ) {
        fence = undefined;
        continue;
      }
    }

    if (fence) {
      const command = line.trim();
      if (command && !command.startsWith("#")) commands.push(command);
      continue;
    }

    const listItem = /^\s*(?:[-+*]|\d+[.)])\s+(.+?)\s*$/.exec(line);
    const source = listItem?.[1] ?? line;
    const inline = [...source.matchAll(MARKDOWN_CODE_SPAN)]
      .map((match) => match[2].trim())
      .filter(Boolean);
    if (inline.length) commands.push(...inline);
    else if (listItem) commands.push(source.trim());
  }

  return commands;
}

function isOutside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

export async function validateSpecificationPaths(worktreePath: string, specification: string): Promise<string[]> {
  const root = await realpath(worktreePath);
  const validated: string[] = [];

  for (const extracted of extractSpecificationPaths(specification)) {
    if (/\s/.test(extracted)) {
      throw new SpecificationPathError(extracted, "whitespace is not allowed in specification paths");
    }
    const suffix = extracted.search(/[?#]/);
    const rawPath = suffix === -1 ? extracted : extracted.slice(0, suffix);
    const withoutFragment = rawPath.replaceAll("\\", "/");
    if (path.posix.isAbsolute(withoutFragment) || path.win32.isAbsolute(rawPath)) {
      throw new SpecificationPathError(extracted, "absolute paths are not allowed");
    }
    if (hasUriScheme(rawPath)) {
      throw new SpecificationPathError(extracted, "absolute URI schemes are not allowed");
    }
    if (withoutFragment.split("/").includes("..")) {
      throw new SpecificationPathError(extracted, "path traversal is not allowed");
    }

    const repositoryPath = path.posix.normalize(withoutFragment).replace(/^\.\//, "");
    const candidate = path.resolve(root, ...repositoryPath.split("/"));
    if (!repositoryPath || repositoryPath === "." || isOutside(root, candidate)) {
      throw new SpecificationPathError(extracted, "path resolves outside the worktree");
    }

    let canonical: string;
    try {
      canonical = await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SpecificationPathError(extracted, "file does not exist");
      }
      throw error;
    }
    if (isOutside(root, canonical)) {
      throw new SpecificationPathError(extracted, "path resolves outside the worktree");
    }
    if (!(await stat(canonical)).isFile()) {
      throw new SpecificationPathError(extracted, "path is not a file");
    }
    if (!validated.includes(repositoryPath)) validated.push(repositoryPath);
  }

  return validated;
}

export function selectPreflightClassification(classifications: readonly PreflightClassification[]): PreflightClassification {
  return PREFLIGHT_CLASSIFICATION_PRECEDENCE.find((classification) => classifications.includes(classification)) ?? "READY";
}

type GateFinding = { classification: PreflightClassification; detail: string };

export type CheapIssueGateResult =
  | { ok: true; task: AgentTaskSections }
  | { ok: false; result: PreflightResult };

export function evaluateCheapIssueGates(issue: IssueExecutionContext): CheapIssueGateResult {
  const findings: GateFinding[] = [];
  const evidencePath = `linear:${issue.identifier}`;

  if (issue.state.name !== "Ready") {
    findings.push({ classification: "BLOCKED", detail: `State name must be Ready; found ${issue.state.name}` });
  }
  if (issue.state.type !== "unstarted") {
    findings.push({ classification: "BLOCKED", detail: `State type must be unstarted; found ${issue.state.type}` });
  }
  if (issue.children.length) {
    findings.push({
      classification: "BLOCKED",
      detail: `Issue must be a leaf; found child issues ${issue.children.map((child) => child.identifier).join(", ")}`,
    });
  }
  for (const blocker of issue.blockers) {
    if (blocker.source.state.type === "completed" || blocker.source.state.type === "canceled") continue;
    findings.push({
      classification: "BLOCKED",
      detail: `Unresolved blocker ${blocker.source.identifier} is ${blocker.source.state.name}`,
    });
  }

  let task: AgentTaskSections | undefined;
  try {
    task = parseAgentTaskMarkdown(issue.description ?? "");
  } catch (error) {
    if (!(error instanceof AgentTaskValidationError)) throw error;
    findings.push(...error.issues.map((detail) => ({ classification: "UNDERSPECIFIED" as const, detail })));
  }

  if (!findings.length && task) return { ok: true, task };

  const classification = selectPreflightClassification(findings.map((finding) => finding.classification));
  return {
    ok: false,
    result: {
      classification,
      summary: `Deterministic preflight classified ${issue.identifier} as ${classification}.`,
      evidence: findings.map((finding) => ({ path: evidencePath, line: 1, detail: finding.detail })),
      specPaths: [],
      assumptions: [],
    },
  };
}

export const OMP_PREFLIGHT_SKILL_COMMAND = "/skill:issue-preflight";
export const OMP_PREFLIGHT_TOOL_NAMES = ["read", "grep", "glob", "lsp"] as const;

export type OmpPreflightSession = Pick<
  AgentSession,
  "abort" | "dispose" | "isStreaming" | "promptCustomMessage" | "skills" | "subscribe"
>;

export function buildOmpPreflightSdkOptions(
  worktreePath: string,
  sessionManager: SessionManager,
): CreateAgentSessionOptions {
  return {
    cwd: worktreePath,
    sessionManager,
    agentRegistry: new AgentRegistry(),
    hasUI: false,
    toolNames: [...OMP_PREFLIGHT_TOOL_NAMES],
    restrictToolNames: true,
    enableMCP: false,
    enableLsp: true,
    lspReadOnly: true,
    enableIrc: false,
    disableExtensionDiscovery: true,
    outputSchema: PREFLIGHT_OUTPUT_SCHEMA,
    outputSchemaMode: "strict",
    requireYieldTool: true,
  };
}

export type OmpPreflightSessionFactory = (input: {
  worktreePath: string;
  sessionDir: string;
  sessionFile: string;
  signal: AbortSignal;
}) => Promise<OmpPreflightSession>;

function abortReason(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  const error = new Error("OMP preflight aborted");
  error.name = "AbortError";
  return error;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortReason(signal);
}

async function createOmpPreflightSession(input: {
  worktreePath: string;
  sessionDir: string;
  sessionFile: string;
  signal: AbortSignal;
}): Promise<OmpPreflightSession> {
  throwIfAborted(input.signal);
  await mkdir(input.sessionDir, { recursive: true, mode: 0o700 });
  throwIfAborted(input.signal);
  const manager = await SessionManager.open(input.sessionFile, input.sessionDir, undefined, {
    initialCwd: input.worktreePath,
    suppressBreadcrumb: true,
  });
  let session: OmpPreflightSession | undefined;
  try {
    throwIfAborted(input.signal);
    session = (await createAgentSession(buildOmpPreflightSdkOptions(input.worktreePath, manager))).session;
    if (input.signal.aborted) {
      await session.dispose();
      throwIfAborted(input.signal);
    }
    return session;
  } catch (error) {
    if (!session) await manager.close();
    throw error;
  }
}

export function buildOmpPreflightPrompt(issue: IssueExecutionContext, specPaths: readonly string[]): string {
  return `${OMP_PREFLIGHT_SKILL_COMMAND} ${JSON.stringify({
    issue,
    specPaths,
    classificationPrecedence: PREFLIGHT_CLASSIFICATION_PRECEDENCE,
    classificationDefinitions: PREFLIGHT_CLASSIFICATION_DEFINITIONS,
    skillPolicy: "Invoke only issue-preflight; do not invoke another skill.",
  })}`;
}

export type RunOmpPreflightInput = {
  issue: IssueExecutionContext;
  worktreePath: string;
  specPaths: readonly string[];
  sessionDir: string;
  timeoutMs: number;
  signal?: AbortSignal;
  createSession?: OmpPreflightSessionFactory;
};

function yieldedData(event: AgentSessionEvent): { data?: unknown; error?: string } | undefined {
  if (event.type !== "tool_execution_end" || event.toolName !== "yield") return undefined;
  const details = event.result?.details as { data?: unknown; error?: unknown; status?: unknown } | undefined;
  if (!details) return { error: "OMP preflight yield did not include result details" };
  if (details.status !== "success") {
    return { error: typeof details.error === "string" ? details.error : "OMP preflight yield was aborted" };
  }
  if (!("data" in details)) return { error: "OMP preflight yield did not include structured data" };
  return { data: details.data };
}

function combineFailure(current: unknown | undefined, next: unknown, phase: string): unknown {
  if (current === undefined || current === next) return current ?? next;
  const currentMessage = current instanceof Error ? current.message : String(current);
  const nextMessage = next instanceof Error ? next.message : String(next);
  return new AggregateError([current, next], `${phase}: ${currentMessage}; ${nextMessage}`);
}

export async function runOmpPreflight(input: RunOmpPreflightInput): Promise<PreflightResult> {
  if (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0) throw new Error("timeoutMs must be a positive integer");

  const timeoutError = new Error("OMP preflight timed out");
  const operationController = new AbortController();
  const { promise: deadline, reject: rejectDeadline } = Promise.withResolvers<never>();
  const timeout = setTimeout(() => {
    operationController.abort(timeoutError);
    rejectDeadline(timeoutError);
  }, input.timeoutMs);

  const { promise: cancellation, reject: rejectCancellation } = Promise.withResolvers<never>();
  let externalAbort: unknown;
  const onExternalAbort = () => {
    externalAbort = abortReason(input.signal!);
    if (!operationController.signal.aborted) operationController.abort(externalAbort);
    rejectCancellation(externalAbort);
  };
  if (input.signal) {
    if (input.signal.aborted) onExternalAbort();
    else input.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const duringOperation = <T>(operation: Promise<T>): Promise<T> =>
    Promise.race([deadline, cancellation, operation]);

  const sessionDir = path.resolve(input.sessionDir);
  const sessionFile = path.join(sessionDir, `preflight-${randomUUID()}.jsonl`);
  const factory = input.createSession ?? createOmpPreflightSession;
  let session: OmpPreflightSession | undefined;
  const sessionPromise = Promise.resolve().then(() => {
    throwIfAborted(operationController.signal);
    return factory({
      worktreePath: input.worktreePath,
      sessionDir,
      sessionFile,
      signal: operationController.signal,
    });
  });

  let output: { data?: unknown; error?: string } | undefined;
  const { promise: terminal, resolve: resolveTerminal } = Promise.withResolvers<void>();
  let unsubscribe = () => {};
  let failure: unknown;
  let result: PreflightResult | undefined;
  try {
    session = await duringOperation(sessionPromise);
    unsubscribe = session.subscribe((event) => {
      output = yieldedData(event) ?? output;
      if (event.type === "agent_end" && event.isTerminal !== false) resolveTerminal();
    });
    const prompt = buildOmpPreflightPrompt(input.issue, input.specPaths);
    const invocation = parseSkillInvocation(prompt);
    if (invocation?.name !== "issue-preflight") throw new Error("Invalid OMP preflight skill invocation");
    const skill = session.skills.find((candidate) => candidate.name === invocation.name);
    if (!skill) throw new Error("Required OMP skill issue-preflight was not discovered in the worktree");
    const built = await duringOperation(
      Promise.resolve().then(() => buildSkillPromptMessage(skill, invocation.args, "user")),
    );

    await duringOperation(
      Promise.resolve()
        .then(() => session!.promptCustomMessage(
          {
            customType: SKILL_PROMPT_MESSAGE_TYPE,
            content: built.message,
            display: true,
            details: built.details,
            attribution: "user",
          },
          { streamingBehavior: "followUp", queueChipText: prompt },
        ))
        .then(() => terminal),
    );

    if (output?.error) throw new Error(output.error);
    if (!("data" in (output ?? {}))) throw new Error("OMP preflight completed without structured output");
    result = preflightResultSchema.parse(output?.data);
    if (
      result.specPaths.length !== input.specPaths.length
      || result.specPaths.some((specPath, index) => specPath !== input.specPaths[index])
    ) {
      throw new Error("OMP preflight returned specification paths outside the validated set or in a different order");
    }
  } catch (error) {
    failure = error;
  }

  try {
    unsubscribe();
  } catch (unsubscribeError) {
    failure = combineFailure(failure, unsubscribeError, "OMP preflight subscription cleanup failed");
  }

  const cleanupPromise = (async (): Promise<unknown | undefined> => {
    let cleanupFailure: unknown;
    let cleanupSession = session;
    if (!cleanupSession) {
      try {
        cleanupSession = await sessionPromise;
        session = cleanupSession;
      } catch (setupError) {
        if (setupError !== failure && setupError !== timeoutError && setupError !== externalAbort) {
          cleanupFailure = combineFailure(
            cleanupFailure,
            setupError,
            "OMP preflight cancellation did not quiesce setup",
          );
        }
        return cleanupFailure;
      }
    }

    if (failure !== undefined && cleanupSession.isStreaming) {
      try {
        await cleanupSession.abort();
      } catch (abortError) {
        cleanupFailure = combineFailure(
          cleanupFailure,
          abortError,
          "OMP preflight failed and could not be aborted",
        );
      }
    }
    try {
      await cleanupSession.dispose();
    } catch (disposeError) {
      cleanupFailure = combineFailure(cleanupFailure, disposeError, "OMP preflight disposal failed");
    }
    return cleanupFailure;
  })();
  void cleanupPromise.catch(() => {});

  let cleanupFailure: unknown;
  let quiescenceError: OmpPreflightNotQuiescedError | undefined;
  try {
    cleanupFailure = await duringOperation(cleanupPromise);
  } catch (cleanupInterruption) {
    if (!operationController.signal.aborted) {
      cleanupFailure = cleanupInterruption;
    } else {
      failure = combineFailure(failure, cleanupInterruption, "OMP preflight interrupted during cleanup");
      const cleanupTimeoutMs = Math.min(input.timeoutMs, MAX_OMP_PREFLIGHT_CLEANUP_MS);
      const freshTimeoutError = new Error(
        `OMP preflight cleanup did not quiesce within ${cleanupTimeoutMs}ms`,
      );
      const { promise: freshDeadline, reject: rejectFreshDeadline } = Promise.withResolvers<never>();
      const freshTimeout = setTimeout(() => rejectFreshDeadline(freshTimeoutError), cleanupTimeoutMs);
      try {
        cleanupFailure = await Promise.race([cleanupPromise, freshDeadline]);
      } catch (cleanupError) {
        if (cleanupError === freshTimeoutError) {
          quiescenceError = new OmpPreflightNotQuiescedError(freshTimeoutError.message, { cause: failure });
        } else {
          cleanupFailure = cleanupError;
        }
      } finally {
        clearTimeout(freshTimeout);
      }
    }
  }

  if (cleanupFailure !== undefined) {
    failure = combineFailure(failure, cleanupFailure, "OMP preflight cleanup failed");
  }
  if (input.signal) input.signal.removeEventListener("abort", onExternalAbort);
  clearTimeout(timeout);
  if (quiescenceError) throw quiescenceError;
  if (failure === undefined && externalAbort !== undefined) failure = externalAbort;
  if (failure !== undefined) throw failure;
  return result!;
}
