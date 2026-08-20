import assert from "node:assert/strict";
import { beforeAll, test } from "bun:test";

beforeAll(() => {
  process.env.LINEAR_CLIENT_ID = "client";
  process.env.LINEAR_CLIENT_SECRET = "secret";
  process.env.LINEAR_WEBHOOK_SECRET = "webhook";
  process.env.LINEAR_REDIRECT_URI = "https://example.com/linear/oauth/callback";
  process.env.BASE_URL = "https://example.com";
  process.env.REPO_ROOT = "/tmp";
});

async function dispatcherModule() {
  return import("../src/execution/dispatcher.js");
}


test("stop and crash activity copy includes elapsed runtime when available", async () => {
  const { crashActivityBody, stopActivityBody } = await dispatcherModule();

  assert.equal(stopActivityBody(true, 128_000), "Stopped by user after 2m 8s.");
  assert.equal(stopActivityBody(false, 128_000), "Stop requested; no active OMP run was in progress.");
  assert.equal(
    crashActivityBody(new Error("SDK unavailable"), 3_000),
    "OMP failed to start or run after 3s: SDK unavailable",
  );
});
