/**
 * B.1 trial workflow (throwaway-but-real): existing agent as a step, a Mastra
 * agent step, then a human approval that suspends and resumes across restarts.
 *
 *   analyze (existing VisualAnalyst, Anthropic client injected)
 *     -> summarize (Mastra agent, recorded model, console-tunable prompt)
 *     -> approve (suspend until a human resumes)
 *     -> finalize
 *
 * Each step body runs in `runWithLlmContext({ auditId })`: the recorder drops
 * rows without an auditId and AsyncLocalStorage does not survive a resume in a
 * new process, so the id travels in workflow input, not ambient state.
 */

import type Anthropic from '@anthropic-ai/sdk';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { z } from 'zod';
import { VisualAnalyst } from '../../cro/agents/visual-analyst.js';
import { runWithLlmContext } from '../../observability/llm-context.js';

export const TRIAL_WORKFLOW_ID = 'trial-approval';

const inputSchema = z.object({
  auditId: z.string(),
  pageUrl: z.string(),
  /** Base64 JPEG of the page screenshot. */
  screenshotBase64: z.string(),
});

const analyzeOut = z.object({
  auditId: z.string(),
  issues: z.array(z.string()),
  summary: z.string(),
});

const summarizeOut = z.object({ auditId: z.string(), text: z.string() });

export interface TrialWorkflowDeps {
  readonly anthropic: Anthropic;
}

export function createTrialApprovalWorkflow(deps: TrialWorkflowDeps) {
  const analyze = createStep({
    id: 'analyze',
    inputSchema,
    outputSchema: analyzeOut,
    execute: async ({ inputData }) =>
      runWithLlmContext({ auditId: inputData.auditId, taskName: 'trial.analyze' }, async () => {
        const analyst = new VisualAnalyst(deps.anthropic);
        const obs = await analyst.analyze(
          { url: inputData.pageUrl, title: 'trial', pageType: 'landing', seq: 1 },
          [Buffer.from(inputData.screenshotBase64, 'base64')],
        );
        return { auditId: inputData.auditId, issues: obs.issues, summary: obs.summary };
      }),
  });

  const summarize = createStep({
    id: 'summarize',
    inputSchema: analyzeOut,
    outputSchema: summarizeOut,
    execute: async ({ inputData, mastra }) =>
      runWithLlmContext({ auditId: inputData.auditId, taskName: 'trial.summarize' }, async () => {
        const agent = mastra.getAgent('observationAgent');
        const res = await agent.generate(
          `Summarise these findings in one sentence: ${inputData.issues.join('; ')}`,
        );
        return { auditId: inputData.auditId, text: res.text };
      }),
  });

  const approve = createStep({
    id: 'approve',
    inputSchema: summarizeOut,
    outputSchema: z.object({ text: z.string(), approved: z.boolean(), approver: z.string() }),
    suspendSchema: z.object({ text: z.string() }),
    resumeSchema: z.object({ approved: z.boolean(), approver: z.string() }),
    execute: async ({ inputData, resumeData, suspend }) => {
      if (!resumeData) return suspend({ text: inputData.text });
      return { text: inputData.text, ...resumeData };
    },
  });

  const finalize = createStep({
    id: 'finalize',
    inputSchema: z.object({ text: z.string(), approved: z.boolean(), approver: z.string() }),
    outputSchema: z.object({ status: z.string(), text: z.string() }),
    execute: async ({ inputData }) => ({
      status: inputData.approved ? `approved by ${inputData.approver}` : 'rejected',
      text: inputData.text,
    }),
  });

  return createWorkflow({
    id: TRIAL_WORKFLOW_ID,
    inputSchema,
    outputSchema: z.object({ status: z.string(), text: z.string() }),
  })
    .then(analyze)
    .then(summarize)
    .then(approve)
    .then(finalize)
    .commit();
}
