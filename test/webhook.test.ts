import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Request, Response } from "express";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "bun:test";
import type {
  createLinearWebhookRequestHandler,
  IssueWebhookPayload,
} from "../src/linear/webhook.js";
import type { startServer as startServerFunction } from "../src/server.js";

const webhookSecret = "webhook-test-secret";

type WebhookResponse = {
  status: number;
  contentType: string | null;
  raw: string;
  json: Record<string, unknown>;
};

type PostWebhook = (body: string, signature?: string) => Promise<WebhookResponse>;
type CreateWebhookHandler = typeof createLinearWebhookRequestHandler;
type IssueHandler = (payload: IssueWebhookPayload) => Promise<void>;
type StartServer = typeof startServerFunction;


async function withServer(
  run: (
    postWebhook: PostWebhook,
    createWebhookHandler: CreateWebhookHandler,
    startServer: StartServer,
  ) => Promise<void>,
): Promise<void> {
  process.env.NODE_ENV = "test";
  process.env.LINEAR_CLIENT_ID = "client";
  process.env.LINEAR_CLIENT_SECRET = "secret";
  process.env.LINEAR_WEBHOOK_SECRET = webhookSecret;
  process.env.LINEAR_REDIRECT_URI = "https://example.com/linear/oauth/callback";
  process.env.BASE_URL = "https://example.com";
  process.env.REPO_ROOT = "/tmp";

  const temporaryDirectory = await mkdtemp(path.join(tmpdir(), "linear-webhook-test-"));
  let server: Server | undefined;

  try {
    // Config is evaluated once, so load it only after this test's isolated environment exists.
    const { config } = await import("../src/config.js");
    Object.assign(config, {
      LINEAR_WEBHOOK_SECRET: webhookSecret,
      BRIDGE_DB_PATH: path.join(temporaryDirectory, "bridge.sqlite"),
      OMP_SESSION_DIR: path.join(temporaryDirectory, "sessions"),
      WORKTREE_ROOT: path.join(temporaryDirectory, "worktrees"),
    });

    const { createLinearWebhookRequestHandler: createWebhookHandler } =
      await import("../src/linear/webhook.js");
    const { createApp, startServer } = await import("../src/server.js");
    const activeServer = await new Promise<Server>((resolve, reject) => {
      const listeningServer = createApp().listen(0, "127.0.0.1", () => resolve(listeningServer));
      server = listeningServer;
      listeningServer.once("error", reject);
    });

    const address = activeServer.address();
    assert(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    await run(
      (body, signature) => postWebhook(origin, body, signature),
      createWebhookHandler,
      startServer,
    );
  } finally {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server!.close((error) => error ? reject(error) : resolve());
      });
    }
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

function sign(body: string): string {
  return createHmac("sha256", webhookSecret).update(body).digest("hex");
}

async function postWebhook(origin: string, body: string, signature = sign(body)): Promise<WebhookResponse> {
  const response = await fetch(`${origin}/linear/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "linear-signature": signature,
    },
    body,
  });
  const raw = await response.text();
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    raw,
    json: JSON.parse(raw) as Record<string, unknown>,
  };
}

function invokeWebhook(
  createWebhookHandler: CreateWebhookHandler,
  body: string,
  issueHandler: IssueHandler,
): { status: number; json: Record<string, unknown> } {
  let status = 200;
  let json: Record<string, unknown> = {};
  const response = {
    status(code: number) {
      status = code;
      return response;
    },
    json(value: Record<string, unknown>) {
      json = value;
      return response;
    },
  } as unknown as Response;
  const request = {
    body: Buffer.from(body),
    get(name: string) {
      return name.toLowerCase() === "linear-signature" ? sign(body) : undefined;
    },
  } as Request;

  createWebhookHandler(issueHandler)(request, response);
  return { status, json };
}

function validEnvelope(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "FutureWebhookEvent",
    webhookTimestamp: Date.now(),
    ...overrides,
  });
}

function assertBoundedJson(response: WebhookResponse): void {
  assert.match(response.contentType ?? "", /^application\/json\b/);
  assert.ok(response.raw.length <= 256, `response exceeded bound: ${response.raw.length}`);
}

test("acknowledges a valid signed Agent Session event without starting execution", () =>
  withServer(async (postWebhook) => {
    const body = validEnvelope({
      type: "AgentSessionEvent",
      action: "updated",
      agentSession: { id: "session-1" },
    });

    const response = await postWebhook(body);

    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, accepted: true });
  }));

test("acknowledges and dispatches a valid Issue event without awaiting lifecycle work", () =>
  withServer(async (_postWebhook, createWebhookHandler) => {
    let received: IssueWebhookPayload | undefined;
    const lifecycleWork = new Promise<void>(() => {});
    const body = validEnvelope({
      type: "Issue",
      action: "update",
      data: {
        id: "issue-id",
        identifier: "REM-8",
        stateId: "review-state-id",
        state: { id: "review-state-id", name: "Review", type: "started" },
      },
    });

    const response = invokeWebhook(createWebhookHandler, body, async (payload) => {
      received = payload;
      await lifecycleWork;
    });

    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, accepted: true });
    assert.equal(received?.data.id, "issue-id");
    assert.equal(received?.data.state?.name, "Review");
  }));

test("rejects malformed Issue events before dispatch", () =>
  withServer(async (_postWebhook, createWebhookHandler) => {
    let dispatches = 0;
    const issueHandler = async (): Promise<void> => {
      dispatches += 1;
    };
    const malformed = [
      validEnvelope({ type: "Issue", data: { id: "issue-id" } }),
      validEnvelope({ type: "Issue", action: "update", data: {} }),
      validEnvelope({
        type: "Issue",
        action: "update",
        data: {
          id: "issue-id",
          state: { id: "state-id", name: "Review" },
        },
      }),
    ];

    for (const body of malformed) {
      const response = invokeWebhook(createWebhookHandler, body, issueHandler);
      assert.equal(response.status, 400);
      assert.deepEqual(response.json, { ok: false, error: "invalid_payload" });
    }
    assert.equal(dispatches, 0);
  }));

test("rejects a signed null payload", () =>
  withServer(async (postWebhook) => {
    const response = await postWebhook("null");

    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { ok: false, error: "invalid_payload" });
    assertBoundedJson(response);
  }));

test("rejects signed malformed JSON", () =>
  withServer(async (postWebhook) => {
    const response = await postWebhook("{");

    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { ok: false, error: "invalid_json" });
    assertBoundedJson(response);
  }));

test("rejects a signed Agent Session event missing its action", () =>
  withServer(async (postWebhook) => {
    const response = await postWebhook(validEnvelope({
      type: "AgentSessionEvent",
      agentSession: { id: "session-2" },
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { ok: false, error: "invalid_payload" });
    assertBoundedJson(response);
  }));

test("rejects a signed Agent Session event missing its session id", () =>
  withServer(async (postWebhook) => {
    const response = await postWebhook(validEnvelope({
      type: "AgentSessionEvent",
      action: "created",
      agentSession: {},
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { ok: false, error: "invalid_payload" });
    assertBoundedJson(response);
  }));

test("rejects a signed Agent Session event with an invalid nested field", () =>
  withServer(async (postWebhook) => {
    const response = await postWebhook(validEnvelope({
      type: "AgentSessionEvent",
      action: "created",
      agentSession: { id: "session-2" },
      agentActivity: { content: { body: 42 } },
    }));

    assert.equal(response.status, 400);
    assert.deepEqual(response.json, { ok: false, error: "invalid_payload" });
    assertBoundedJson(response);
  }));

test("rejects a signed webhook with the wrong digest", () =>
  withServer(async (postWebhook) => {
    const body = validEnvelope();
    const response = await postWebhook(body, "0".repeat(64));

    assert.equal(response.status, 401);
    assert.deepEqual(response.json, { ok: false, error: "invalid_signature" });
    assertBoundedJson(response);
  }));

test("rejects a signed webhook with a noncanonical digest prefix", () =>
  withServer(async (postWebhook) => {
    const body = validEnvelope();
    const response = await postWebhook(body, `sha256=${sign(body)}`);

    assert.equal(response.status, 401);
    assert.deepEqual(response.json, { ok: false, error: "invalid_signature" });
    assertBoundedJson(response);
  }));

test("rejects a correctly signed stale webhook", () =>
  withServer(async (postWebhook) => {
    const body = validEnvelope({ webhookTimestamp: Date.now() - 120_000 });

    const response = await postWebhook(body);

    assert.equal(response.status, 401);
    assert.deepEqual(response.json, { ok: false, error: "stale_webhook" });
    assertBoundedJson(response);
  }));

test("accepts a valid unknown event envelope without dispatching it", () =>
  withServer(async (postWebhook) => {
    const response = await postWebhook(validEnvelope());

    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, accepted: false });
  }));

test("returns bounded JSON when the raw body exceeds one MiB", () =>
  withServer(async (postWebhook) => {
    const body = validEnvelope({ padding: "x".repeat(1024 * 1024) });

    const response = await postWebhook(body);

    assert.equal(response.status, 413);
    assert.deepEqual(response.json, { ok: false, error: "payload_too_large" });
    assertBoundedJson(response);
  }));

test("finishes startup reconciliation before listening", () =>
  withServer(async (_postWebhook, _createWebhookHandler, startServer) => {
    const events: string[] = [];
    let finishReconciliation!: () => void;
    const reconciliation = new Promise<void>((resolve) => {
      finishReconciliation = resolve;
    });

    const startup = startServer({
      reconcileStartup: async () => {
        events.push("reconcile");
        await reconciliation;
        events.push("reconciled");
      },
      listen: () => {
        events.push("listen");
      },
    });

    await Promise.resolve();
    assert.deepEqual(events, ["reconcile"]);

    finishReconciliation();
    await startup;
    assert.deepEqual(events, ["reconcile", "reconciled", "listen"]);
  }));

test("does not listen when startup reconciliation fails", () =>
  withServer(async (_postWebhook, _createWebhookHandler, startServer) => {
    const failure = new Error("reconciliation failed");
    let listened = false;

    await assert.rejects(
      startServer({
        reconcileStartup: async () => {
          throw failure;
        },
        listen: () => {
          listened = true;
        },
      }),
      (error) => error === failure,
    );
    assert.equal(listened, false);
  }));
