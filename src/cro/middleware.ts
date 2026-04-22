/**
 * CRO auth middleware — X-API-Key header check.
 */

import type { Context, Next } from "hono";

export function croAuthMiddleware(apiKeySecret: string) {
  return async (c: Context, next: Next) => {
    const apiKey = c.req.header("X-API-Key");
    if (apiKey !== apiKeySecret) {
      return c.json(
        { error: "Unauthorized. Missing or invalid X-API-Key header." },
        401,
      );
    }
    await next();
  };
}
