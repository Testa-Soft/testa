import { ValidationError } from '../core/errors.js';
import type { WorkflowEngine } from '../core/workflow-engine.js';
import type { WorkflowRegistry } from '../workflows/registry.js';
import { type GenericWebhookEvent, parseGenericWebhook } from './generic-handler.js';
import { type GitHubWebhookEvent, parseGitHubWebhook } from './github-handler.js';
import {
  type SlackChallengeResponse,
  type SlackWebhookEvent,
  parseSlackWebhook,
} from './slack-handler.js';

type WebhookEvent = GitHubWebhookEvent | SlackWebhookEvent | GenericWebhookEvent;

export interface WebhookTrigger {
  readonly source: string;
  /** Match function — return workflow name if this trigger matches, null otherwise */
  readonly match: (event: WebhookEvent) => string | null;
  /** Transform event into workflow params */
  readonly toParams: (event: WebhookEvent) => Record<string, unknown>;
}

export class WebhookRouter {
  private readonly triggers: WebhookTrigger[] = [];

  constructor(
    private readonly registry: WorkflowRegistry,
    private readonly engine: WorkflowEngine,
    private readonly secrets: {
      readonly githubSecret?: string;
      readonly slackSigningSecret?: string;
    } = {},
  ) {}

  /** Register a webhook trigger that maps events to workflows */
  addTrigger(trigger: WebhookTrigger): this {
    this.triggers.push(trigger);
    return this;
  }

  async route(
    source: string,
    headers: Record<string, string>,
    body: string,
  ): Promise<{ status: string; runId?: string; challenge?: string }> {
    // Parse the webhook based on source
    const event = this.parseEvent(source, headers, body);

    // Handle Slack challenge (not a real event)
    if ('challenge' in event) {
      return { status: 'challenge', challenge: event.challenge };
    }

    // Find matching trigger
    for (const trigger of this.triggers) {
      if (trigger.source !== source) continue;

      const workflowName = trigger.match(event);
      if (!workflowName) continue;

      const workflow = this.registry.get(workflowName);
      if (!workflow) continue;

      const params = trigger.toParams(event);
      const run = await this.engine.run(workflow, params);
      return { status: run.status, runId: run.runId };
    }

    return { status: 'no_match' };
  }

  private parseEvent(
    source: string,
    headers: Record<string, string>,
    body: string,
  ): WebhookEvent | SlackChallengeResponse {
    switch (source) {
      case 'github':
        return parseGitHubWebhook(headers, body, this.secrets.githubSecret);
      case 'slack':
        return parseSlackWebhook(headers, body, this.secrets.slackSigningSecret);
      case 'generic':
        return parseGenericWebhook(headers, body);
      default:
        throw new ValidationError(`Unknown webhook source: "${source}"`);
    }
  }
}
