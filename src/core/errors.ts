export class WorkflowError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = "WorkflowError";
  }
}

export class StepError extends WorkflowError {
  constructor(
    public readonly stepId: string,
    message: string,
    cause?: unknown,
  ) {
    super(`Step "${stepId}": ${message}`, "STEP_ERROR", cause);
    this.name = "StepError";
  }
}

export class DagValidationError extends WorkflowError {
  constructor(message: string) {
    super(message, "DAG_VALIDATION_ERROR");
    this.name = "DagValidationError";
  }
}

export class ToolError extends WorkflowError {
  constructor(
    public readonly toolName: string,
    message: string,
    cause?: unknown,
  ) {
    super(`Tool "${toolName}": ${message}`, "TOOL_ERROR", cause);
    this.name = "ToolError";
  }
}

export class ValidationError extends WorkflowError {
  constructor(
    message: string,
    public readonly details?: readonly string[],
  ) {
    super(message, "VALIDATION_ERROR");
    this.name = "ValidationError";
  }
}

export class AiError extends WorkflowError {
  constructor(
    message: string,
    cause?: unknown,
  ) {
    super(message, "AI_ERROR", cause);
    this.name = "AiError";
  }
}
