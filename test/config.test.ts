import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { test } from "bun:test";

const execFileAsync = promisify(execFile);
const canonicalCwd = realpathSync.native(process.cwd());
const defaultRepoRoot = resolve(canonicalCwd, ".config-test-repository");
const defaultServiceRoot = resolve(realpathSync.native("/var"), "lib/linear-omp-agent");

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
      REPO_ROOT: defaultRepoRoot,
      OMP_PROGRESS_DEBOUNCE_MS: "1234",
      OMP_PROGRESS_HEARTBEAT_MS: "5678",
      OMP_PROGRESS_LONG_TOOL_MS: "3456",
      OMP_TIMEOUT_MS: "9012",
      ...env,
    },
  });

  return JSON.parse(stdout) as {
    config: {
      REPO_ROOT: string;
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

async function rejectConfig(env: Record<string, string>, message: RegExp) {
  await assert.rejects(loadConfig(env), (error: unknown) => {
    assert.ok(error instanceof Error);
    const stderr = "stderr" in error ? String(error.stderr) : "";
    assert.match(`${error.message}\n${stderr}`, message);
    return true;
  });
}

test("bridge paths and base branch have hardened service defaults", async () => {
  const result = await loadConfig();

  assert.equal(result.config.BASE_BRANCH, "main");
  assert.equal(result.config.REPO_ROOT, defaultRepoRoot);
  assert.equal(result.config.WORKTREE_ROOT, resolve(defaultServiceRoot, "worktrees"));
  assert.equal(result.config.OMP_SESSION_DIR, resolve(defaultServiceRoot, "omp-sessions"));
  assert.equal(result.config.BRIDGE_DB_PATH, resolve(defaultServiceRoot, "state/bridge.sqlite"));
  assert.equal(result.config.TOKEN_STORE_PATH, resolve(defaultServiceRoot, "oauth/linear-tokens.json"));
  assert.equal(result.config.STATE_STORE_PATH, resolve(defaultServiceRoot, "oauth/oauth-states.json"));
  for (const path of [
    result.config.WORKTREE_ROOT,
    result.config.OMP_SESSION_DIR,
    result.config.BRIDGE_DB_PATH,
    result.config.TOKEN_STORE_PATH,
    result.config.STATE_STORE_PATH,
  ]) {
    assert.ok(isAbsolute(path));
    assert.ok(!path.startsWith(`${defaultRepoRoot}/`));
    assert.ok(!path.startsWith(`${canonicalCwd}/`));
  }
});

test("publicConfig includes OMP bridge runtime settings", async () => {
  const result = await loadConfig();

  assert.equal(result.publicConfig.repoRoot, defaultRepoRoot);
  assert.equal(result.publicConfig.baseBranch, "main");
  assert.equal(result.publicConfig.worktreeRoot, resolve(defaultServiceRoot, "worktrees"));
  assert.equal(result.publicConfig.ompSessionDir, resolve(defaultServiceRoot, "omp-sessions"));
  assert.equal(result.publicConfig.bridgeDbPath, resolve(defaultServiceRoot, "state/bridge.sqlite"));
  assert.equal(result.publicConfig.ompProgressDebounceMs, 1234);
  assert.equal(result.publicConfig.ompProgressHeartbeatMs, 5678);
  assert.equal(result.publicConfig.ompProgressLongToolMs, 3456);
  assert.equal(result.publicConfig.ompTimeoutMs, 9012);
});

test("bridge and OAuth state paths are pairwise distinct", async () => {
  const result = await loadConfig();
  const paths = [
    result.config.BRIDGE_DB_PATH,
    result.config.TOKEN_STORE_PATH,
    result.config.STATE_STORE_PATH,
  ];

  assert.equal(new Set(paths).size, paths.length);
});

for (const [name, env] of [
  ["bridge DB and OAuth token", {
    BRIDGE_DB_PATH: "./data/shared-state",
    TOKEN_STORE_PATH: "./data/shared-state",
  }],
  ["bridge DB and OAuth state", {
    BRIDGE_DB_PATH: "./data/shared-state",
    STATE_STORE_PATH: "./data/shared-state",
  }],
  ["OAuth token and OAuth state", {
    TOKEN_STORE_PATH: "./data/shared-state",
    STATE_STORE_PATH: "./data/shared-state",
  }],
] as const) {
  test(`rejects equal ${name} paths`, async () => {
    await rejectConfig(env, /must differ from/);
  });
}

for (const [name, env] of [
  ["bridge DB parent of OAuth token", {
    BRIDGE_DB_PATH: "./data/shared-state",
    TOKEN_STORE_PATH: "./data/shared-state/token.json",
  }],
  ["OAuth token parent of bridge DB", {
    BRIDGE_DB_PATH: "./data/shared-state/bridge.sqlite",
    TOKEN_STORE_PATH: "./data/shared-state",
  }],
  ["bridge DB parent of OAuth state", {
    BRIDGE_DB_PATH: "./data/shared-state",
    STATE_STORE_PATH: "./data/shared-state/oauth-state.json",
  }],
  ["OAuth state parent of bridge DB", {
    BRIDGE_DB_PATH: "./data/shared-state/bridge.sqlite",
    STATE_STORE_PATH: "./data/shared-state",
  }],
  ["OAuth token parent of OAuth state", {
    TOKEN_STORE_PATH: "./data/shared-state",
    STATE_STORE_PATH: "./data/shared-state/oauth-state.json",
  }],
  ["OAuth state parent of OAuth token", {
    TOKEN_STORE_PATH: "./data/shared-state/token.json",
    STATE_STORE_PATH: "./data/shared-state",
  }],
] as const) {
  test(`rejects ${name} path containment`, async () => {
    await rejectConfig(env, /must not overlap/);
  });
}

for (const [name, env] of [
  ["OAuth token inside the repository", {
    REPO_ROOT: "./data/repository",
    TOKEN_STORE_PATH: "./data/repository/oauth/token.json",
  }],
  ["OAuth state inside the worktree root", {
    WORKTREE_ROOT: "./data/worktrees",
    STATE_STORE_PATH: "./data/worktrees/oauth/state.json",
  }],
  ["OAuth token equal to the session directory", {
    OMP_SESSION_DIR: "./data/oauth",
    TOKEN_STORE_PATH: "./data/oauth",
  }],
] as const) {
  test(`rejects ${name}`, async () => {
    await rejectConfig(env, /must be outside/);
  });
}

for (const [name, env] of [
  ["worktrees nested in the repository", {
    REPO_ROOT: "./data/execution",
    WORKTREE_ROOT: "./data/execution/worktrees",
  }],
  ["the repository nested in worktrees", {
    REPO_ROOT: "./data/execution/repository",
    WORKTREE_ROOT: "./data/execution",
  }],
  ["sessions nested in the repository", {
    REPO_ROOT: "./data/execution",
    OMP_SESSION_DIR: "./data/execution/sessions",
  }],
  ["sessions equal to worktrees", {
    WORKTREE_ROOT: "./data/execution",
    OMP_SESSION_DIR: "./data/execution",
  }],
] as const) {
  test(`rejects ${name}`, async () => {
    await rejectConfig(env, /must not overlap/);
  });
}

for (const [name, env] of [
  ["bridge state inside the repository", {
    REPO_ROOT: "./data/repository",
    BRIDGE_DB_PATH: "./data/repository/bridge.sqlite",
  }],
  ["bridge state inside worktrees", {
    WORKTREE_ROOT: "./data/worktrees",
    BRIDGE_DB_PATH: "./data/worktrees/bridge.sqlite",
  }],
  ["bridge state inside sessions", {
    OMP_SESSION_DIR: "./data/sessions",
    BRIDGE_DB_PATH: "./data/sessions/bridge.sqlite",
  }],
  ["worktrees nested under the bridge state path", {
    WORKTREE_ROOT: "./data/state/worktrees",
    BRIDGE_DB_PATH: "./data/state",
  }],
] as const) {
  test(`rejects ${name}`, async () => {
    await rejectConfig(env, /must be outside/);
  });
}

test("rejects roots that overlap through a symlink", async () => {
  const directory = mkdtempSync(join(tmpdir(), "linear-omp-config-"));
  try {
    const repository = join(directory, "repository");
    const alias = join(directory, "worktree-alias");
    mkdirSync(repository);
    symlinkSync(repository, alias, "dir");

    await rejectConfig({
      REPO_ROOT: repository,
      WORKTREE_ROOT: alias,
    }, /must not overlap/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("publicConfig does not expose configured secrets", async () => {
  const result = await loadConfig({
    LINEAR_CLIENT_SECRET: "private-client-secret",
    LINEAR_WEBHOOK_SECRET: "private-webhook-secret",
    INSTALL_SECRET: "private-install-secret",
  });
  const serialized = JSON.stringify(result.publicConfig);

  assert.doesNotMatch(serialized, /private-(client|webhook|install)-secret/);
});

test("OMP_PROGRESS_LONG_TOOL_MS accepts custom values and zero", async () => {
  const custom = await loadConfig({ OMP_PROGRESS_LONG_TOOL_MS: "45000" });
  const disabled = await loadConfig({ OMP_PROGRESS_LONG_TOOL_MS: "0" });

  assert.equal(custom.config.OMP_PROGRESS_LONG_TOOL_MS, 45_000);
  assert.equal(disabled.config.OMP_PROGRESS_LONG_TOOL_MS, 0);
});
