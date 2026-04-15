import { createHmac, timingSafeEqual } from "node:crypto";
import { ValidationError } from "../core/errors.js";

export interface SlackWebhookEvent {
  readonly source: "slack";
  readonly type: string;
  readonly payload: Record<string, unknown>;
}

export interface SlackChallengeResponse {
  readonly challenge: string;
}

export function parseSlackWebhook(
  headers: Record<string, string>,
  body: string,
  signingSecret?: string,
): SlackWebhookEvent | SlackChallengeResponse {
  if (signingSecret) {
    verifySlackSignature(headers, body, signingSecret);
  }

  const payload = JSON.parse(body) as Record<string, unknown>;

  // Handle URL verification challenge
  if (payload["type"] === "url_verification" && typeof payload["challenge"] === "string") {
    return { challenge: payload["challenge"] };
  }

  return {
    source: "slack",
    type: typeof payload["type"] === "string" ? payload["type"] : "unknown",
    payload,
  };
}

function verifySlackSignature(
  headers: Record<string, string>,
  body: string,
  signingSecret: string,
): void {
  const timestamp = headers["x-slack-request-timestamp"];
  const signature = headers["x-slack-signature"];

  if (!timestamp || !signature) {
    throw new ValidationError("Missing Slack signature headers");
  }

  // Reject requests older than 5 minutes
  const fiveMinutesAgo = Math.floor(Date.now() / 1000) - 300;
  if (parseInt(timestamp, 10) < fiveMinutesAgo) {
    throw new ValidationError("Slack request too old");
  }

  const baseString = `v0:${timestamp}:${body}`;
  const expected = `v0=${createHmac("sha256", signingSecret).update(baseString).digest("hex")}`;
  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  if (
    sigBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(sigBuffer, expectedBuffer)
  ) {
    throw new ValidationError("Invalid Slack signature");
  }
}
