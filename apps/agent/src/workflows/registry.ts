import type { Workflow } from '../core/types.js';

export class WorkflowRegistry {
  private readonly workflows = new Map<string, Workflow>();

  register(workflow: Workflow): this {
    this.workflows.set(workflow.name, workflow);
    return this;
  }

  get(name: string): Workflow | undefined {
    return this.workflows.get(name);
  }

  has(name: string): boolean {
    return this.workflows.has(name);
  }

  list(): Workflow[] {
    return [...this.workflows.values()];
  }

  get size(): number {
    return this.workflows.size;
  }
}
