import type { Request, Response } from "express";
import { z } from "zod";
import { handleAgentSessionWebhook } from "../execution/dispatcher.js";
import { handleIssueWebhook } from "./lifecycle.js";
import { isFreshWebhookTimestamp, verifyLinearSignature } from "../signature.js";

const webhookEnvelopeSchema = z.object({
  type: z.string().min(1),
  webhookTimestamp: z.number().finite(),
}).passthrough();

const agentSessionWebhookSchema = webhookEnvelopeSchema.extend({
  type: z.literal("AgentSessionEvent"),
  action: z.string().min(1),
  agentActivity: z.object({
    content: z.object({
      body: z.string().optional(),
      type: z.string().optional(),
    }).optional(),
  }).optional(),
  agentSession: z.object({
    id: z.string().min(1),
    promptContext: z.string().optional(),
    issue: z.object({
      id: z.string().optional(),
      identifier: z.string().optional(),
      title: z.string().optional(),
      url: z.string().optional(),
      description: z.string().nullable().optional(),
    }).nullable().optional(),
  }),
  promptContext: z.string().optional(),
  guidance: z.array(z.object({
    body: z.string().optional(),
    origin: z.unknown().optional(),
  })).optional(),
});

export type AgentSessionWebhookPayload = z.infer<typeof agentSessionWebhookSchema>;

const issueWebhookSchema = webhookEnvelopeSchema.extend({
  type: z.literal("Issue"),
  action: z.string().min(1),
  data: z.object({
    id: z.string().min(1),
    identifier: z.string().min(1).optional(),
    stateId: z.string().min(1).optional(),
    state: z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      type: z.string().min(1),
    }).optional(),
  }).passthrough(),
});

export type IssueWebhookPayload = z.infer<typeof issueWebhookSchema>;
export type LinearWebhookPayload = AgentSessionWebhookPayload | IssueWebhookPayload;

function logAgentSessionWebhook(payload: AgentSessionWebhookPayload): void {
  console.log("linear webhook received", {
    type: payload.type,
    action: payload.action,
    agentSessionId: payload.agentSession.id,
    issue: payload.agentSession.issue?.identifier,
    activityType: payload.agentActivity?.content?.type,
    activityBody: payload.agentActivity?.content?.body?.slice(0, 120),
  });
}

export function createLinearWebhookRequestHandler(
  issueHandler: (payload: IssueWebhookPayload) => Promise<void> = handleIssueWebhook,
): (req: Request, res: Response) => Response {
  return (req, res) => {
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyLinearSignature(req.get("linear-signature"), body)) {
      return res.status(401).json({ ok: false, error: "invalid_signature" });
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(body.toString("utf8"));
    } catch {
      return res.status(400).json({ ok: false, error: "invalid_json" });
    }

    const envelope = webhookEnvelopeSchema.safeParse(decoded);
    if (!envelope.success) {
      return res.status(400).json({ ok: false, error: "invalid_payload" });
    }
    if (!isFreshWebhookTimestamp(envelope.data.webhookTimestamp)) {
      return res.status(401).json({ ok: false, error: "stale_webhook" });
    }

    if (envelope.data.type === "AgentSessionEvent") {
      const payload = agentSessionWebhookSchema.safeParse(decoded);
      if (!payload.success) {
        return res.status(400).json({ ok: false, error: "invalid_payload" });
      }

      logAgentSessionWebhook(payload.data);
      void handleAgentSessionWebhook(payload.data).catch((error: Error) => {
        console.error("failed to handle agent session webhook", { message: error.message });
      });
      return res.status(200).json({ ok: true, accepted: true });
    }

    if (envelope.data.type === "Issue") {
      const payload = issueWebhookSchema.safeParse(decoded);
      if (!payload.success) {
        return res.status(400).json({ ok: false, error: "invalid_payload" });
      }

      console.log("linear webhook received", {
        type: payload.data.type,
        action: payload.data.action,
        issue: payload.data.data.identifier ?? payload.data.data.id,
        state: payload.data.data.state?.name ?? payload.data.data.stateId,
      });
      void issueHandler(payload.data).catch((error: Error) => {
        console.error("failed to handle issue webhook", { message: error.message });
      });
      return res.status(200).json({ ok: true, accepted: true });
    }

    console.log("linear webhook received", { type: envelope.data.type });
    return res.status(200).json({ ok: true, accepted: false });
  };
}

export const handleLinearWebhookRequest = createLinearWebhookRequestHandler();
