import { serve } from '@hono/node-server';
import type { Command } from 'commander';
import type { Hono } from 'hono';

export function registerServeCommand(program: Command, app: Hono): void {
  program
    .command('serve')
    .description('Start the API server')
    // Default falls back to PORT/HOST env vars (already populated from .env
    // by dotenv at process bootstrap) so colleagues running locally don't
    // need to remember the -p flag.
    .option(
      '-p, --port <number>',
      'Port to listen on (default: $PORT or 3000)',
      process.env['PORT'] ?? '3000',
    )
    .option(
      '-h, --host <string>',
      'Host to bind to (default: $HOST or 0.0.0.0)',
      process.env['HOST'] ?? '0.0.0.0',
    )
    .action((opts: { port: string; host: string }) => {
      const port = Number.parseInt(opts.port, 10);
      const host = opts.host;

      console.log(`Starting server on ${host}:${port}`);

      serve(
        {
          fetch: app.fetch,
          port,
          hostname: host,
        },
        (info) => {
          console.log(`Server running at http://${host}:${info.port}`);
          console.log('Endpoints:');
          console.log('  GET  /health');
          console.log('  GET  /workflows');
          console.log('  POST /workflows/:name/run');
          console.log('  POST /webhooks/:source');
        },
      );
    });
}
