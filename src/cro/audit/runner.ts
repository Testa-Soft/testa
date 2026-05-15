/**
 * Shared launcher for audit and roadmap pipelines.
 *
 * Both the HTTP route handlers (`audit/routes.ts`) and the boot-time
 * crash-recovery sweep (`shared/recovery.ts`) call into here, so the
 * fire-and-forget completion / failure wiring lives in exactly one place.
 *
 * The `start*` functions are deliberately synchronous (they return void):
 * the orchestrator runs in the background, status transitions happen via
 * jobRepo, and the caller is expected to have already created the job row.
 */

import type { AuditOrchestrator, AuditAnalysisResult, RoadmapGenerationResult } from "../orchestrator.js";
import { jobRepo, type Db } from "../shared/db.js";
import type { AuditRequest, RoadmapRequest } from "../shared/types.js";
import { runWithLlmContext } from "../../observability/llm-context.js";

/**
 * Reshape orchestrator result into v1-compatible AnalysisResult shape.
 *
 * v1 returns: { id, overallAssessment, testIdeas, analysisId, shareUrl }
 * We keep that shape and add insights/competitive as additive fields.
 */
export function toV1Shape(result: AuditAnalysisResult, baseUrl: string) {
  return {
    analysisId: result.analysisId,
    overallAssessment: result.overallAssessment,
    testIdeas: result.testIdeas,
    shareUrl: `${baseUrl}/?analysis=${result.analysisId}`,
    ...(result.insights ? { insights: result.insights } : {}),
    ...(result.competitive ? { competitive: result.competitive } : {}),
  };
}

/**
 * Reshape roadmap result into the flat shape that crobot's
 * GenerateRoadmapResponse::fromArray() + RoadmapReport::fromArray() expect.
 */
export function toV1RoadmapShape(result: RoadmapGenerationResult, baseUrl: string) {
  return {
    roadmapId: result.roadmapId,
    shareUrl: `${baseUrl}/?roadmap=${result.roadmapId}`,
    ...result.roadmapResult,
    heuristicAnalysis: result.insights.heuristicAnalysis,
    designSystemInsights: result.insights.designSystemInsights,
    copywritingInsights: result.insights.copywritingInsights,
    businessModelAnalysis: result.insights.businessModelAnalysis,
    competitivePositioning: result.competitive.competitivePositioning,
    variations: result.variations,
  };
}

/**
 * Kick off an audit in the background. Updates the job row to `complete` /
 * `failed` when the orchestrator settles. The caller must have already
 * persisted the job row with status='running' and the request payload as
 * metadata.
 *
 * When `request.autoRoadmap` is true, also chains a roadmap-generation
 * pass right after the audit's analysis settles. This skips the legacy
 * "user picks test ideas via likedSlugs" gate — all generated test ideas
 * are passed through. The roadmap fires its own audit.roadmap.complete
 * webhook to the same webhookUrl/secret.
 */
export function startAudit(
  orchestrator: AuditOrchestrator,
  db: Db,
  appUrl: string,
  auditId: string,
  request: AuditRequest,
): void {
  // Wrap the orchestrator run in an ambient LLM context so every nested
  // withLlmCall (agents, services, gemini fallbacks, repair calls) is
  // auto-tagged with this auditId. The recorder then persists those calls
  // to llm_call_log without requiring per-call-site refactors.
  runWithLlmContext({ auditId, jobId: auditId }, () =>
    orchestrator.runAudit({ ...request, jobId: auditId }),
  )
    .then(async (result) => {
      const v1Result = toV1Shape(result, appUrl);
      await jobRepo.complete(db, auditId, v1Result);
      // Persist the orchestrator-generated analysisId on the job so roadmap
      // creation can resolve it. Merge into existing metadata so we don't
      // clobber the request payload.
      const existing = await jobRepo.getById(db, auditId);
      if (existing) {
        const meta = existing.metadata ? JSON.parse(existing.metadata) : {};
        meta.analysisId = result.analysisId;
        await jobRepo.updateMetadata(db, auditId, meta);
      }

      // Auto-chain roadmap generation when the audit was started with
      // `autoRoadmap: true`. Randomly picks 3–4 of the generated test
      // ideas as "liked" instead of using all of them — mirrors realistic
      // operator behavior (a colleague would pick a handful of ideas to
      // deepen, not every one), keeps roadmap node counts in a sane range
      // (3–4 liked + a couple LLM-generated fillers), and avoids the
      // "shotgun the whole list" output shape. The roadmap runs in the
      // background as a sibling job — fire-and-forget; failures land on
      // the roadmap job's row, not the already-completed audit row.
      if (request.autoRoadmap) {
        const roadmapId = generateAutoRoadmapId();
        const likedSlugs = pickRandomLikedSlugs(result.testIdeas);
        const roadmapRequest = {
          auditId,
          analysisId: result.analysisId,
          likedSlugs,
          ...(request.objective !== undefined ? { objective: request.objective } : {}),
          ...(request.trafficVolume !== undefined ? { trafficVolume: request.trafficVolume } : {}),
          ...(request.monthlyTransactions !== undefined
            ? { monthlyTransactions: request.monthlyTransactions }
            : {}),
          ...(request.webhookUrl !== undefined ? { webhookUrl: request.webhookUrl } : {}),
          ...(request.webhookSecret !== undefined ? { webhookSecret: request.webhookSecret } : {}),
        };
        try {
          await jobRepo.create(db, roadmapId, "roadmap", roadmapRequest, auditId);
          await jobRepo.updateStatus(db, roadmapId, "running", "Auto-roadmap after analysis");
          await jobRepo.heartbeat(db, roadmapId);
          console.log(
            `[audit] Auto-chaining roadmap ${roadmapId} for audit ${auditId} ` +
              `(autoRoadmap=true, ${likedSlugs.length}/${result.testIdeas.length} ` +
              `test ideas auto-liked: ${likedSlugs.join(", ")})`,
          );
          startRoadmap(orchestrator, db, appUrl, roadmapId, roadmapRequest);
        } catch (chainErr) {
          const msg = chainErr instanceof Error ? chainErr.message : String(chainErr);
          console.error(`[audit] Auto-roadmap kickoff for audit ${auditId} failed:`, msg);
          // Do not propagate — the audit itself succeeded; roadmap failure
          // is logged on its own job row + console.
        }
      }
    })
    .catch(async (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[audit] Audit ${auditId} failed:`, msg);
      await jobRepo.fail(db, auditId, msg).catch(() => {});
    });
}

function generateAutoRoadmapId(): string {
  return (
    Math.random().toString(36).substring(2, 13) +
    Math.random().toString(36).substring(2, 13)
  );
}

/**
 * Auto-pick 3 or 4 test ideas as "liked" for the auto-roadmap flow.
 * Simulates an operator skimming the synth output and giving a thumbs-up
 * to a realistic subset. Preserves test ideas' identity slugs so the
 * roadmap pipeline's slug-filtering still works.
 *
 * - Picks 3 when ≤ 4 ideas exist (to leave room for non-trivial selection).
 * - Picks 3 or 4 (50/50) when 5+ ideas exist.
 * - Falls back to all available if any of the above exceeds the pool size.
 */
function pickRandomLikedSlugs(
  testIdeas: readonly { id?: string; slug?: string; name?: string }[],
): string[] {
  if (testIdeas.length === 0) return [];

  const slugs = testIdeas
    .map((t) => t.slug ?? t.id ?? "")
    .filter((s) => s.length > 0);
  if (slugs.length === 0) return [];

  const targetCount = slugs.length >= 5
    ? (Math.random() < 0.5 ? 3 : 4)
    : Math.min(3, slugs.length);

  // Fisher–Yates shuffle then slice — uniform random subset.
  const shuffled = [...slugs];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  return shuffled.slice(0, targetCount);
}

/**
 * Kick off a roadmap generation in the background. Mirrors `startAudit`.
 */
export function startRoadmap(
  orchestrator: AuditOrchestrator,
  db: Db,
  appUrl: string,
  roadmapId: string,
  request: RoadmapRequest,
): void {
  // The roadmap stage continues an existing audit run — tag every nested
  // LLM call with the original analysisId so the console can group
  // crawl→analyze→roadmap calls under one audit timeline.
  runWithLlmContext(
    { auditId: request.analysisId, jobId: roadmapId, taskName: "roadmap" },
    () =>
      orchestrator.generateRoadmap({
        auditId: request.analysisId,
        likedSlugs: request.likedSlugs,
        objective: request.objective,
        trafficVolume: request.trafficVolume,
        monthlyTransactions: request.monthlyTransactions,
        webhookUrl: request.webhookUrl,
        webhookSecret: request.webhookSecret,
        roadmapJobId: roadmapId,
      }),
  )
    .then(async (result) => {
      await jobRepo.complete(db, roadmapId, toV1RoadmapShape(result, appUrl));
    })
    .catch(async (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[audit] Roadmap ${roadmapId} failed:`, msg);
      await jobRepo.fail(db, roadmapId, msg).catch(() => {});
    });
}
