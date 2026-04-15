import { createHmac, timingSafeEqual } from "node:crypto";
import { ValidationError } from "../core/errors.js";

export interface GitHubWebhookEvent {
  readonly source: "github";
  readonly event: string;
  readonly action?: string;
  readonly payload: Record<string, unknown>;
  readonly deliveryId: string;
}

export function parseGitHubWebhook(
  headers: Record<string, string>,
  body: string,
  secret?: string,
): GitHubWebhookEvent {
  const event = headers["x-github-event"];
  if (!event) {
    throw new ValidationError("Missing X-GitHub-Event header");
  }

  if (secret) {
    const signature = headers["x-hub-signature-256"];
    if (!signature) {
      throw new ValidationError("Missing X-Hub-Signature-256 header");
    }
    verifyGitHubSignature(body, signature, secret);
  }

  const payload = JSON.parse(body) as Record<string, unknown>;

  return {
    source: "github",
    event,
    action: typeof payload["action"] === "string" ? payload["action"] : undefined,
    payload,
    deliveryId: headers["x-github-delivery"] ?? "",
  };
}

function verifyGitHubSignature(
  body: string,
  signature: string,
  secret: string,
): void {
  const expected = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  const sigBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);

  if (
    sigBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(sigBuffer, expectedBuffer)
  ) {
    throw new ValidationError("Invalid GitHub webhook signature");
  }
}
