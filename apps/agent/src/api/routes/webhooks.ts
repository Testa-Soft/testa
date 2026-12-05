import { Hono } from 'hono';
import type { WebhookRouter } from '../../webhooks/webhook-router.js';
import { handleApiError } from '../middleware/error-handler.js';

export function createWebhookRoutes(webhookRouter: WebhookRouter): Hono {
  const app = new Hono();

  app.post('/webhooks/:source', async (c) => {
    const source = c.req.param('source');
    const headers = Object.fromEntries(c.req.raw.headers.entries());
    const body = await c.req.text();

    try {
      const result = await webhookRouter.route(source, headers, body);
      return c.json(result);
    } catch (err) {
      return handleApiError(err, c);
    }
  });

  return app;
}
