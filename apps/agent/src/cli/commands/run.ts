import type { Command } from 'commander';
import type { WorkflowEngine } from '../../core/workflow-engine.js';
import type { WorkflowRegistry } from '../../workflows/registry.js';

export function registerRunCommand(
  program: Command,
  registry: WorkflowRegistry,
  engine: WorkflowEngine,
): void {
  program
    .command('run <workflow>')
    .description('Run a workflow by name')
    .option('-p, --params <json>', 'JSON params for the workflow', '{}')
    .option('-f, --file <path>', 'Read params from JSON file')
    .action(async (workflowName: string, opts: { params: string; file?: string }) => {
      const workflow = registry.get(workflowName);
      if (!workflow) {
        console.error(`Workflow "${workflowName}" not found.`);
        console.error(
          `Available: ${
            registry
              .list()
              .map((w) => w.name)
              .join(', ') || 'none'
          }`,
        );
        process.exit(1);
      }

      let params: Record<string, unknown>;
      if (opts.file) {
        const fs = await import('node:fs/promises');
        const raw = await fs.readFile(opts.file, 'utf-8');
        params = JSON.parse(raw) as Record<string, unknown>;
      } else {
        params = JSON.parse(opts.params) as Record<string, unknown>;
      }

      console.log(`Running workflow: ${workflow.name}`);
      console.log(`Steps: ${[...workflow.steps.values()].map((s) => s.id).join(', ')}`);
      console.log(`Layers: ${workflow.layers.map((l) => `[${l.join(', ')}]`).join(' → ')}`);
      console.log('---');

      const run = await engine.run(workflow, params);

      console.log(`\nStatus: ${run.status}`);
      console.log(`Duration: ${run.durationMs}ms`);

      for (const [stepId, result] of run.results) {
        const icon = result.status === 'completed' ? '+' : result.status === 'failed' ? 'x' : '-';
        console.log(`  [${icon}] ${stepId}: ${result.status} (${result.durationMs ?? 0}ms)`);
        if (result.error) {
          console.log(`      Error: ${result.error}`);
        }
      }

      if (run.error) {
        console.error(`\nWorkflow failed: ${run.error}`);
        process.exit(1);
      }
    });
}
