import { Hono } from "hono";
import type { ClaudeClient } from "../../ai/claude-client.js";
import { assertSafeRunId } from "../../workflows/funnel-crawl/storage/slug.js";
import { assertSafeSemanticSlug } from "../../workflows/funnel-crawl/classification/semantic-slug.js";
import type { SectionIndexEntry } from "../../workflows/funnel-crawl/schemas.js";
import { rankHaiku } from "../../workflows/funnel-crawl/search/haiku-rank.js";
import { rankLexical } from "../../workflows/funnel-crawl/search/lexical-rank.js";
import {
  SectionSearchRequestSchema,
  type SectionSearchMatch,
  type SectionSearchResponseData,
} from "../../workflows/funnel-crawl/search/search-schemas.js";
import { loadManifest } from "./sections-manifest-loader.js";

/**
 * Semantic section routes.
 *
 *   GET  /workflows/funnel-crawl/runs/:runId/sections
 *     → 200 { success, data: SectionIndexEntry[], meta: { total, pageCount } }
 *     → 400 if runId fails assertSafeRunId
 *     → 404 if manifest.json missing or schema-invalid
 *
 *   GET  /workflows/funnel-crawl/runs/:runId/sections?slug={semanticSlug}
 *     → 200 { success, data: { semanticSlug, screenshotUrl, entry } }
 *     → 400 if runId or slug is unsafe
 *     → 404 if slug not in sectionIndex or manifest missing
 *
 *   POST /workflows/funnel-crawl/runs/:runId/sections/search
 *     body { query: string, topK?: number }
 *     → 200 { success, data: { query, strategy, matches: [...] } }
 *     → 400 if runId or body fails validation
 *     → 404 if manifest missing or schema-invalid
 *
 *   Semantic search tries the Haiku ranker first; on any failure (timeout,
 *   API error, parse error, zero valid matches) it falls through to a
 *   deterministic lexical ranker so the endpoint always returns something
 *   when the manifest exists.
 */
export interface SectionsRoutesDeps {
  readonly claude: ClaudeClient;
}

export function createSectionsRoutes(deps: SectionsRoutesDeps): Hono {
  const app = new Hono();

  app.get(
    "/workflows/funnel-crawl/runs/:runId/sections",
    async (c) => {
      const runId = c.req.param("runId");

      try {
        assertSafeRunId(runId);
      } catch (err) {
        return c.json(
          {
            success: false,
            error: err instanceof Error ? err.message : "Invalid runId",
          },
          400,
        );
      }

      const slug = c.req.query("slug");

      const loaded = await loadManifest(runId);
      if (!loaded) {
        return c.json(
          {
            success: false,
            error: `Manifest not found or invalid for run "${runId}"`,
          },
          404,
        );
      }

      const { manifest } = loaded;

      // Single-slug lookup mode.
      if (slug !== undefined) {
        try {
          assertSafeSemanticSlug(slug);
        } catch (err) {
          return c.json(
            {
              success: false,
              error: err instanceof Error ? err.message : "Invalid slug",
            },
            400,
          );
        }

        const entry: SectionIndexEntry | undefined =
          manifest.sectionIndex[slug];
        if (!entry) {
          return c.json(
            {
              success: false,
              error: `No section found for slug "${slug}" in run "${runId}"`,
            },
            404,
          );
        }

        return c.json({
          success: true,
          data: {
            semanticSlug: entry.semanticSlug,
            screenshotUrl: entry.screenshotPath,
            entry,
          },
        });
      }

      // List mode — all sections for the run.
      const entries = Object.values(manifest.sectionIndex);
      return c.json({
        success: true,
        data: entries,
        meta: {
          total: entries.length,
          pageCount: manifest.pageCount,
          runId: manifest.runId,
          manifestUrl: manifest.manifestUrl,
        },
      });
    },
  );

  app.post(
    "/workflows/funnel-crawl/runs/:runId/sections/search",
    async (c) => {
      const runId = c.req.param("runId");

      try {
        assertSafeRunId(runId);
      } catch (err) {
        return c.json(
          {
            success: false,
            error: err instanceof Error ? err.message : "Invalid runId",
          },
          400,
        );
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json(
          { success: false, error: "Invalid JSON body" },
          400,
        );
      }

      const parsed = SectionSearchRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            success: false,
            error: `Invalid search request: ${parsed.error.message}`,
          },
          400,
        );
      }
      const { query, topK } = parsed.data;

      const loaded = await loadManifest(runId);
      if (!loaded) {
        return c.json(
          {
            success: false,
            error: `Manifest not found or invalid for run "${runId}"`,
          },
          404,
        );
      }

      const sections = Object.values(loaded.manifest.sectionIndex);

      if (sections.length === 0) {
        const emptyBody: SectionSearchResponseData = {
          query,
          strategy: "lexical",
          matches: [],
        };
        return c.json({ success: true, data: emptyBody });
      }

      let matches: SectionSearchMatch[];
      let strategy: "haiku" | "lexical";
      try {
        matches = await rankHaiku(deps.claude, query, sections, topK);
        strategy = "haiku";
      } catch {
        matches = rankLexical(query, sections, topK);
        strategy = "lexical";
      }

      const body: SectionSearchResponseData = {
        query,
        strategy,
        matches,
      };
      return c.json({ success: true, data: body });
    },
  );

  return app;
}
