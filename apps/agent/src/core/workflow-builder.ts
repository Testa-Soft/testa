import type { z } from 'zod';
import { topologicalLayers } from './dag.js';
import { DagValidationError } from './errors.js';
import type { Workflow, WorkflowStep } from './types.js';

export class WorkflowBuilder {
  private readonly _name: string;
  private _description = '';
  private _inputSchema: z.ZodType | null = null;
  private readonly _steps = new Map<string, WorkflowStep>();

  constructor(name: string) {
    this._name = name;
  }

  description(desc: string): this {
    this._description = desc;
    return this;
  }

  input(schema: z.ZodType): this {
    this._inputSchema = schema;
    return this;
  }

  step(step: WorkflowStep): this {
    if (this._steps.has(step.id)) {
      throw new DagValidationError(`Duplicate step ID: "${step.id}"`);
    }
    this._steps.set(step.id, step);
    return this;
  }

  build(): Workflow {
    if (this._steps.size === 0) {
      throw new DagValidationError('Workflow must have at least one step');
    }

    const stepIds = [...this._steps.keys()];
    const deps = new Map<string, readonly string[]>();
    for (const [id, step] of this._steps) {
      deps.set(id, step.dependencies);
    }

    const layers = topologicalLayers(stepIds, deps);

    // Use the first step's input schema as a fallback if none provided
    const inputSchema = this._inputSchema ?? this._steps.values().next().value!.inputSchema;

    return {
      name: this._name,
      description: this._description,
      steps: new Map(this._steps),
      layers,
      inputSchema,
    };
  }
}
