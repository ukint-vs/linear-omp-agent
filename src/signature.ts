import crypto from "node:crypto";
import { config } from "./config.js";

export function verifyLinearSignature(headerSignature: string | undefined, rawBody: Buffer): boolean {
  if (!headerSignature || !/^[0-9a-fA-F]{64}$/.test(headerSignature)) return false;

  const provided = Buffer.from(headerSignature, "hex");
  const computed = crypto
    .createHmac("sha256", config.LINEAR_WEBHOOK_SECRET)
    .update(rawBody)
    .digest();

  return crypto.timingSafeEqual(provided, computed);
}

export function isFreshWebhookTimestamp(timestamp: unknown, maxSkewMs = 60_000): boolean {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return false;
  return Math.abs(Date.now() - timestamp) <= maxSkewMs;
}
