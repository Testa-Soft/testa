import { Command } from 'commander';
import type { Hono } from 'hono';
import type { WorkflowEngine } from '../core/workflow-engine.js';
import type { WorkflowRegistry } from '../workflows/registry.js';
import { registerCheckBrowserCommand } from './commands/check-browser.js';
import { registerListCommand } from './commands/list.js';
import { registerRunCommand } from './commands/run.js';
import { registerServeCommand } from './commands/serve.js';

export function createCli(registry: WorkflowRegistry, engine: WorkflowEngine, app: Hono): Command {
  const program = new Command();

  program.name('testa').description('Multi-workflow AI agent framework').version('0.1.0');

  registerRunCommand(program, registry, engine);
  registerListCommand(program, registry);
  registerServeCommand(program, app);
  registerCheckBrowserCommand(program);

  return program;
}
