import "dotenv/config";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";

const emptyStringAsUndefined = (value: unknown) => value === "" ? undefined : value;

function resolveConfiguredPath(value: string): string {
  const absolute = resolve(value);
  const suffix: string[] = [];
  let existing = absolute;

  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return absolute;
    suffix.unshift(basename(existing));
    existing = parent;
  }

  return resolve(realpathSync.native(existing), ...suffix);
}

function containsPath(parent: string, candidate: string): boolean {
  const child = relative(parent, candidate);
  return child === "" || (child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child));
}

const pathsOverlap = (left: string, right: string) =>
  containsPath(left, right) || containsPath(right, left);

const ConfigSchema = z.object({
  LINEAR_CLIENT_ID: z.string().min(1),
  LINEAR_CLIENT_SECRET: z.string().min(1),
  LINEAR_WEBHOOK_SECRET: z.string().min(1),
  INSTALL_SECRET: z.preprocess(emptyStringAsUndefined, z.string().min(16).optional()),
  LINEAR_REDIRECT_URI: z.string().url(),
  BASE_URL: z.string().url(),
  REPO_ROOT: z.string().min(1).transform(resolveConfiguredPath),
  BASE_BRANCH: z.string().min(1).default("main"),
  WORKTREE_ROOT: z.string().min(1).default("/var/lib/linear-omp-agent/worktrees").transform(resolveConfiguredPath),
  OMP_SESSION_DIR: z.string().min(1).default("/var/lib/linear-omp-agent/omp-sessions").transform(resolveConfiguredPath),
  BRIDGE_DB_PATH: z.string().min(1).default("/var/lib/linear-omp-agent/state/bridge.sqlite").transform(resolveConfiguredPath),
  OMP_PROGRESS_DEBOUNCE_MS: z.coerce.number().int().positive().default(3_000),
  OMP_PROGRESS_HEARTBEAT_MS: z.coerce.number().int().positive().default(300_000),
  OMP_PROGRESS_LONG_TOOL_MS: z.coerce.number().int().nonnegative().default(30_000),
  OMP_TIMEOUT_MS: z.coerce.number().int().positive().default(1_800_000),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().default(8787),
  TOKEN_STORE_PATH: z.string().min(1).default("/var/lib/linear-omp-agent/oauth/linear-tokens.json").transform(resolveConfiguredPath),
  STATE_STORE_PATH: z.string().min(1).default("/var/lib/linear-omp-agent/oauth/oauth-states.json").transform(resolveConfiguredPath),
}).superRefine((value, context) => {
  const statePaths = [
    ["BRIDGE_DB_PATH", value.BRIDGE_DB_PATH],
    ["TOKEN_STORE_PATH", value.TOKEN_STORE_PATH],
    ["STATE_STORE_PATH", value.STATE_STORE_PATH],
  ] as const;
  const executionRoots = [
    ["REPO_ROOT", value.REPO_ROOT],
    ["WORKTREE_ROOT", value.WORKTREE_ROOT],
    ["OMP_SESSION_DIR", value.OMP_SESSION_DIR],
  ] as const;

  for (let left = 0; left < statePaths.length; left += 1) {
    for (let right = left + 1; right < statePaths.length; right += 1) {
      if (pathsOverlap(statePaths[left][1], statePaths[right][1])) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [statePaths[right][0]],
          message: statePaths[left][1] === statePaths[right][1]
            ? `${statePaths[right][0]} must differ from ${statePaths[left][0]}`
            : `${statePaths[right][0]} must not overlap ${statePaths[left][0]}`,
        });
      }
    }
  }

  for (let left = 0; left < executionRoots.length; left += 1) {
    for (let right = left + 1; right < executionRoots.length; right += 1) {
      if (pathsOverlap(executionRoots[left][1], executionRoots[right][1])) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [executionRoots[right][0]],
          message: `${executionRoots[right][0]} must not overlap ${executionRoots[left][0]}`,
        });
      }
    }
  }

  for (const [name, path] of statePaths) {
    for (const [rootName, root] of executionRoots) {
      if (pathsOverlap(root, path)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: [name],
          message: `${name} must be outside and not contain ${rootName}`,
        });
      }
    }
  }
});

export const config = ConfigSchema.parse(process.env);

export function publicConfig() {
  return {
    baseUrl: config.BASE_URL,
    redirectUri: config.LINEAR_REDIRECT_URI,
    installSecretConfigured: Boolean(config.INSTALL_SECRET),
    repoRoot: config.REPO_ROOT,
    baseBranch: config.BASE_BRANCH,
    worktreeRoot: config.WORKTREE_ROOT,
    ompSessionDir: config.OMP_SESSION_DIR,
    bridgeDbPath: config.BRIDGE_DB_PATH,
    ompProgressDebounceMs: config.OMP_PROGRESS_DEBOUNCE_MS,
    ompProgressHeartbeatMs: config.OMP_PROGRESS_HEARTBEAT_MS,
    ompProgressLongToolMs: config.OMP_PROGRESS_LONG_TOOL_MS,
    ompTimeoutMs: config.OMP_TIMEOUT_MS,
    host: config.HOST,
    port: config.PORT,
    tokenStorePath: config.TOKEN_STORE_PATH,
    stateStorePath: config.STATE_STORE_PATH,
  };
}
