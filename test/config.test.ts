import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);

async function loadConfig(env: Record<string, string | undefined> = {}) {
  const { stdout } = await execFileAsync(process.execPath, [
    "--eval",
    `const { config, publicConfig } = await import("./src/config.ts");
console.log(JSON.stringify({ config, publicConfig: publicConfig() }));`,
  ], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      DOTENV_CONFIG_PATH: "/dev/null",
      LINEAR_CLIENT_ID: "client",
      LINEAR_CLIENT_SECRET: "secret",
      LINEAR_WEBHOOK_SECRET: "webhook",
      INSTALL_SECRET: "",
      LINEAR_REDIRECT_URI: "https://example.com/linear/oauth/callback",
      BASE_URL: "https://example.com",
      REPO_ROOT: "/tmp/repo",
      OMP_PROGRESS_DEBOUNCE_MS: "1234",
      OMP_PROGRESS_HEARTBEAT_MS: "5678",
      OMP_PROGRESS_LONG_TOOL_MS: "3456",
      OMP_TIMEOUT_MS: "9012",
      ...env,
    },
  });

  return JSON.parse(stdout) as {
    config: {
      BASE_BRANCH: string;
      WORKTREE_ROOT: string;
      OMP_SESSION_DIR: string;
      BRIDGE_DB_PATH: string;
      OMP_PROGRESS_LONG_TOOL_MS: number;
      TOKEN_STORE_PATH: string;
      STATE_STORE_PATH: string;
    };
    publicConfig: {
      repoRoot: string;
      baseBranch: string;
      worktreeRoot: string;
      ompSessionDir: string;
      bridgeDbPath: string;
      ompProgressDebounceMs: number;
      ompProgressHeartbeatMs: number;
      ompProgressLongToolMs: number;
      ompTimeoutMs: number;
    };
  };
}

test("bridge paths and base branch have safe defaults", async () => {
  const result = await loadConfig();

  assert.equal(result.config.BASE_BRANCH, "main");
  assert.equal(result.config.WORKTREE_ROOT, "./data/worktrees");
  assert.equal(result.config.OMP_SESSION_DIR, "./data/omp-sessions");
  assert.equal(result.config.BRIDGE_DB_PATH, "./data/bridge.sqlite");
});

test("publicConfig includes OMP bridge runtime settings", async () => {
  const result = await loadConfig();

  assert.equal(result.publicConfig.repoRoot, "/tmp/repo");
  assert.equal(result.publicConfig.baseBranch, "main");
  assert.equal(result.publicConfig.worktreeRoot, "./data/worktrees");
  assert.equal(result.publicConfig.ompSessionDir, "./data/omp-sessions");
  assert.equal(result.publicConfig.bridgeDbPath, "./data/bridge.sqlite");
  assert.equal(result.publicConfig.ompProgressDebounceMs, 1234);
  assert.equal(result.publicConfig.ompProgressHeartbeatMs, 5678);
  assert.equal(result.publicConfig.ompProgressLongToolMs, 3456);
  assert.equal(result.publicConfig.ompTimeoutMs, 9012);
});

test("OAuth stores remain distinct from bridge state", async () => {
  const result = await loadConfig();

  assert.notEqual(result.config.TOKEN_STORE_PATH, result.config.BRIDGE_DB_PATH);
  assert.notEqual(result.config.STATE_STORE_PATH, result.config.BRIDGE_DB_PATH);
});

test("OMP_PROGRESS_LONG_TOOL_MS accepts custom values and zero", async () => {
  const custom = await loadConfig({ OMP_PROGRESS_LONG_TOOL_MS: "45000" });
  const disabled = await loadConfig({ OMP_PROGRESS_LONG_TOOL_MS: "0" });

  assert.equal(custom.config.OMP_PROGRESS_LONG_TOOL_MS, 45_000);
  assert.equal(disabled.config.OMP_PROGRESS_LONG_TOOL_MS, 0);
});
