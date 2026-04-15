import { z } from "zod";
import type { WorkflowStep } from "../core/types.js";
import { WorkflowBuilder } from "../core/workflow-builder.js";

const EchoInputSchema = z.object({
  message: z.string(),
});

const EchoOutputSchema = z.object({
  echo: z.string(),
  timestamp: z.string(),
});

const UpperOutputSchema = z.object({
  upper: z.string(),
});

const MergeOutputSchema = z.object({
  original: z.string(),
  upper: z.string(),
  combined: z.string(),
});

const echoStep: WorkflowStep<
  z.infer<typeof EchoInputSchema>,
  z.infer<typeof EchoOutputSchema>
> = {
  id: "echo",
  name: "Echo",
  description: "Echoes the input message",
  dependencies: [],
  inputSchema: EchoInputSchema,
  outputSchema: EchoOutputSchema,
  async execute(input) {
    return {
      echo: input.message,
      timestamp: new Date().toISOString(),
    };
  },
};

const upperStep: WorkflowStep<
  z.infer<typeof EchoInputSchema>,
  z.infer<typeof UpperOutputSchema>
> = {
  id: "upper",
  name: "Uppercase",
  description: "Converts message to uppercase",
  dependencies: [],
  inputSchema: EchoInputSchema,
  outputSchema: UpperOutputSchema,
  async execute(input) {
    return { upper: input.message.toUpperCase() };
  },
};

const mergeStep: WorkflowStep<
  Record<string, unknown>,
  z.infer<typeof MergeOutputSchema>
> = {
  id: "merge",
  name: "Merge",
  description: "Merges echo and upper results",
  dependencies: ["echo", "upper"],
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: MergeOutputSchema,
  async execute(_input, context) {
    const echoResult = context.getStepOutput<z.infer<typeof EchoOutputSchema>>("echo");
    const upperResult = context.getStepOutput<z.infer<typeof UpperOutputSchema>>("upper");

    return {
      original: echoResult?.echo ?? "",
      upper: upperResult?.upper ?? "",
      combined: `${echoResult?.echo ?? ""} | ${upperResult?.upper ?? ""}`,
    };
  },
};

export const echoWorkflow = new WorkflowBuilder("echo")
  .description("Demo workflow — echo + uppercase in parallel, then merge")
  .input(EchoInputSchema)
  .step(echoStep)
  .step(upperStep)
  .step(mergeStep)
  .build();
