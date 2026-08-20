import "dotenv/config";
import { z } from "zod";

const emptyStringAsUndefined = (value: unknown) => value === "" ? undefined : value;

const ConfigSchema = z.object({
  LINEAR_CLIENT_ID: z.string().min(1),
  LINEAR_CLIENT_SECRET: z.string().min(1),
  LINEAR_WEBHOOK_SECRET: z.string().min(1),
  INSTALL_SECRET: z.preprocess(emptyStringAsUndefined, z.string().min(16).optional()),
  LINEAR_REDIRECT_URI: z.string().url(),
  BASE_URL: z.string().url(),
  REPO_ROOT: z.string().min(1),
  BASE_BRANCH: z.string().min(1).default("main"),
  WORKTREE_ROOT: z.string().min(1).default("./data/worktrees"),
  OMP_SESSION_DIR: z.string().min(1).default("./data/omp-sessions"),
  BRIDGE_DB_PATH: z.string().min(1).default("./data/bridge.sqlite"),
  OMP_PROGRESS_DEBOUNCE_MS: z.coerce.number().int().positive().default(3_000),
  OMP_PROGRESS_HEARTBEAT_MS: z.coerce.number().int().positive().default(300_000),
  OMP_PROGRESS_LONG_TOOL_MS: z.coerce.number().int().nonnegative().default(30_000),
  OMP_TIMEOUT_MS: z.coerce.number().int().positive().default(1_800_000),
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().positive().default(8787),
  TOKEN_STORE_PATH: z.string().default("./data/linear-tokens.json"),
  STATE_STORE_PATH: z.string().default("./data/oauth-states.json"),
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
