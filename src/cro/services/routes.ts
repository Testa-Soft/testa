/**
 * Granular CRO service routes — thin API layer over CroServices.
 *
 * All endpoints are synchronous (return result directly). capturePage
 * may take 10-30s due to browser startup + navigation.
 */

import { Hono } from "hono";
import type { CroServices } from "../services.js";

export function createCroServiceRoutes(services: CroServices): Hono {
  const app = new Hono();

  /**
   * POST /api/cro/capture — Screenshot a URL.
   *
   * Body: { url, runId?, name?, viewportWidth?, viewportHeight?, captureSections? }
   * Returns: { runId, url, title, fullPageScreenshot, sections }
   */
  app.post("/api/cro/capture", async (c) => {
    const body = await c.req.json();
    const { url } = body;

    if (!url || typeof url !== "string") {
      return c.json({ error: "url is required" }, 400);
    }

    try {
      const result = await services.capturePage({
        url,
        runId: body.runId,
        name: body.name,
        viewportWidth: body.viewportWidth,
        viewportHeight: body.viewportHeight,
        captureSections: body.captureSections,
      });

      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cro-services] capture failed: ${msg}`);
      return c.json({ error: msg }, 500);
    }
  });

  /**
   * POST /api/cro/analyze — Analyze a single screenshot.
   *
   * Body: { url, title, pageType?, screenshotBase64 }
   * Returns: { observation }
   */
  app.post("/api/cro/analyze", async (c) => {
    const body = await c.req.json();
    const { url, title, screenshotBase64 } = body;

    if (!url || typeof url !== "string") {
      return c.json({ error: "url is required" }, 400);
    }
    if (!title || typeof title !== "string") {
      return c.json({ error: "title is required" }, 400);
    }
    if (!screenshotBase64 || typeof screenshotBase64 !== "string") {
      return c.json({ error: "screenshotBase64 is required" }, 400);
    }

    try {
      const result = await services.analyzeScreenshot({
        url,
        title,
        pageType: body.pageType,
        screenshotBase64,
      });

      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cro-services] analyze failed: ${msg}`);
      return c.json({ error: msg }, 500);
    }
  });

  /**
   * POST /api/cro/analyze-batch — Analyze multiple screenshots with funnel context.
   *
   * Body: { pages: [{ url, title, pageType?, screenshotBase64 }] }
   * Returns: { observations }
   */
  app.post("/api/cro/analyze-batch", async (c) => {
    const body = await c.req.json();
    const { pages } = body;

    if (!pages || !Array.isArray(pages) || pages.length === 0) {
      return c.json({ error: "pages array is required and must not be empty" }, 400);
    }

    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      if (!page.url || !page.title || !page.screenshotBase64) {
        return c.json(
          { error: `pages[${i}] must have url, title, and screenshotBase64` },
          400,
        );
      }
    }

    try {
      const result = await services.analyzePages({ pages });
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cro-services] analyze-batch failed: ${msg}`);
      return c.json({ error: msg }, 500);
    }
  });

  /**
   * POST /api/cro/variation — Generate a variation image.
   *
   * Body: { screenshotBase64, hypothesis, businessContext? }
   * Returns: { imageBase64, hypothesis }
   */
  app.post("/api/cro/variation", async (c) => {
    const body = await c.req.json();
    const { screenshotBase64, hypothesis } = body;

    if (!screenshotBase64 || typeof screenshotBase64 !== "string") {
      return c.json({ error: "screenshotBase64 is required" }, 400);
    }
    if (!hypothesis || typeof hypothesis !== "string") {
      return c.json({ error: "hypothesis is required" }, 400);
    }

    try {
      const result = await services.generateVariation({
        screenshotBase64,
        hypothesis,
        businessContext: body.businessContext,
      });

      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cro-services] variation failed: ${msg}`);
      return c.json({ error: msg }, 500);
    }
  });

  /**
   * POST /api/cro/synthesize — Generate test ideas from observations.
   *
   * Body: { observations: VisualAnalystObservation[], businessContext: string }
   * Returns: { analysis: AnalysisResult }
   */
  app.post("/api/cro/synthesize", async (c) => {
    const body = await c.req.json();
    const { observations, businessContext } = body;

    if (!observations || !Array.isArray(observations) || observations.length === 0) {
      return c.json({ error: "observations array is required and must not be empty" }, 400);
    }
    if (!businessContext || typeof businessContext !== "string") {
      return c.json({ error: "businessContext is required" }, 400);
    }

    try {
      const result = await services.synthesizeTests({
        observations,
        businessContext,
      });

      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[cro-services] synthesize failed: ${msg}`);
      return c.json({ error: msg }, 500);
    }
  });

  return app;
}
