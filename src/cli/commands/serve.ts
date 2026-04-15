import type { Command } from "commander";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";

export function registerServeCommand(
  program: Command,
  app: Hono,
): void {
  program
    .command("serve")
    .description("Start the API server")
    .option("-p, --port <number>", "Port to listen on", "3000")
    .option("-h, --host <string>", "Host to bind to", "0.0.0.0")
    .action((opts: { port: string; host: string }) => {
      const port = parseInt(opts.port, 10);
      const host = opts.host;

      console.log(`Starting server on ${host}:${port}`);

      serve({
        fetch: app.fetch,
        port,
        hostname: host,
      }, (info) => {
        console.log(`Server running at http://${host}:${info.port}`);
        console.log("Endpoints:");
        console.log("  GET  /health");
        console.log("  GET  /workflows");
        console.log("  POST /workflows/:name/run");
        console.log("  POST /webhooks/:source");
      });
    });
}
