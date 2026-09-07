/**
 * Shared launcher for audit and roadmap pipelines.
 *
 * The queue worker's dispatcher (`queue/dispatch.ts`) calls into here for
 * every claimed job — both freshly-enqueued requests and jobs requeued after
 * a crash — so the fire-and-forget completion / failure wiring lives in
 * exactly one place.
 *
 * The `start*` functions are deliberately synchronous (they return void):
 * the orchestrator runs in the background, status transitions happen via
 * jobRepo, and the caller (the worker) has already claimed the job row and
 * flipped it to `running`.
 */

import type { AuditOrchestrator, AuditAnalysisResult, RoadmapGenerationResult } from "../orchestrator.js";
import { jobRepo, type Db } from "../shared/db.js";
import type { AuditRequest, RoadmapRequest } from "../shared/types.js";
import { runWithLlmContext } from "../../observability/llm-context.js";
import { createLogger } from "../../logger.js";
import { isRetryableFailure } from "../../core/errors.js";
import { RETRY, computeBackoffSec } from "../../config.js";

// Milestone logger. Emits crobot-aligned event codes (UPPER_SNAKE_CASE `event`
// field + snake_case correlation keys) at pipeline completion/failure so the
// two services' logs read and query the same way. These callbacks fire outside
// the run's async context, so correlation ids are passed explicitly here.
const log = createLogger("cro-audit");

/**
 * Decide what happens to a failed job. A TRANSIENT LLM/capacity failure (see
 * `isRetryableFailure`) is rescheduled with backoff — back to `pending` with a
 * future `next_attempt_at` — until the retry budget is spent; only then, and
 * for all deterministic failures, does it become a terminal `failed`. The
 * queue worker picks rescheduled jobs back up once their backoff elapses.
 *
 * `eventBase` is the crobot-aligned failure event code (e.g.
 * "CRO_AUDIT_ANALYSIS_FAILED"); a "<base>_RETRY_SCHEDULED" variant is logged
 * when a retry is queued. `fields` carries the snake_case correlation ids.
 */
export async function settleFailedJob(
  db: Db,
  jobId: string,
  err: unknown,
  eventBase: string,
  fields: Record<string, string>,
): Promise<void> {
  const msg = err instanceof Error ? err.message : String(err);

  if (isRetryableFailure(err) && RETRY.maxAttempts > 0) {
    const job = await jobRepo.getById(db, jobId).catch(() => null);
    const priorRetries = job?.retry_count ?? 0;
    if (priorRetries < RETRY.maxAttempts) {
      const delaySec = computeBackoffSec(priorRetries);
      const attempt = await jobRepo
        .scheduleRetry(db, jobId, delaySec, msg)
        .catch(() => 0);
      log.warn(
        {
          event: `${eventBase.replace(/_FAILED$/, "")}_RETRY_SCHEDULED`,
          ...fields,
          retry_attempt: attempt,
          max_attempts: RETRY.maxAttempts,
          delay_sec: delaySec,
          error: msg,
        },
        `${eventBase.replace(/_FAILED$/, "")}_RETRY_SCHEDULED`,
      );
      return;
    }
  }

  log.error(
    { event: eventBase, ...fields, retryable: String(isRetryableFailure(err)), error: msg },
    eventBase,
  );
  await jobRepo.fail(db, jobId, msg).catch(() => {});
}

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
  runWithLlmContext({ auditId, jobId: auditId, url: request.startUrl }, () =>
    orchestrator.runAudit({ ...request, jobId: auditId }),
  )
    .then(async (result) => {
      const v1Result = toV1Shape(result, appUrl);
      await jobRepo.complete(db, auditId, v1Result);
      log.info(
        {
          event: "CRO_AUDIT_ANALYSIS_COMPLETED",
          analysis_id: result.analysisId,
          job_id: auditId,
          url: request.startUrl,
          test_ideas_count: result.testIdeas.length,
        },
        "CRO_AUDIT_ANALYSIS_COMPLETED",
      );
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
          // Enqueue the auto-roadmap as a pending sibling job — the queue
          // worker relays it under the analysis-queue cap, just like a
          // route-submitted roadmap. Do NOT start it inline here, or it would
          // bypass the concurrency cap.
          await jobRepo.create(db, roadmapId, "roadmap", roadmapRequest, auditId);
          console.log(
            `[audit] Auto-chaining roadmap ${roadmapId} for audit ${auditId} ` +
              `(autoRoadmap=true, ${likedSlugs.length}/${result.testIdeas.length} ` +
              `test ideas auto-liked: ${likedSlugs.join(", ")}) — enqueued as pending`,
          );
        } catch (chainErr) {
          const msg = chainErr instanceof Error ? chainErr.message : String(chainErr);
          console.error(`[audit] Auto-roadmap kickoff for audit ${auditId} failed:`, msg);
          // Do not propagate — the audit itself succeeded; roadmap failure
          // is logged on its own job row + console.
        }
      }
    })
    .catch(async (err) => {
      await settleFailedJob(db, auditId, err, "CRO_AUDIT_ANALYSIS_FAILED", {
        job_id: auditId,
        url: request.startUrl,
      });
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
    {
      auditId: request.analysisId,
      jobId: roadmapId,
      taskName: "roadmap",
      analysisId: request.analysisId,
      roadmapId,
    },
    () =>
      orchestrator.generateRoadmap({
        auditId: request.analysisId,
        likedSlugs: request.likedSlugs,
        dislikedSlugs: request.dislikedSlugs,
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
      log.info(
        {
          event: "CRO_AUDIT_ROADMAP_COMPLETED",
          roadmap_id: roadmapId,
          analysis_id: request.analysisId,
          job_id: roadmapId,
        },
        "CRO_AUDIT_ROADMAP_COMPLETED",
      );
    })
    .catch(async (err) => {
      await settleFailedJob(db, roadmapId, err, "CRO_AUDIT_ROADMAP_FAILED", {
        roadmap_id: roadmapId,
        analysis_id: request.analysisId,
      });
    });
}
