import type { Command } from "commander";
import type { WorkflowRegistry } from "../../workflows/registry.js";

export function registerListCommand(
  program: Command,
  registry: WorkflowRegistry,
): void {
  program
    .command("list")
    .description("List all registered workflows")
    .action(() => {
      const workflows = registry.list();

      if (workflows.length === 0) {
        console.log("No workflows registered.");
        return;
      }

      console.log("Available workflows:\n");
      for (const w of workflows) {
        console.log(`  ${w.name}`);
        console.log(`    ${w.description}`);
        console.log(`    Steps: ${[...w.steps.values()].map((s) => s.id).join(", ")}`);
        console.log(`    Layers: ${w.layers.map((l) => `[${l.join(", ")}]`).join(" → ")}`);
        console.log();
      }
    });
}
