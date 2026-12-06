/** Process B: a brand-new process serving the resume route over HTTP. */
import { serve } from '@hono/node-server';
import { createTrialRoutes } from '../../../src/mastra/trial/routes.js';
import { bootMastra } from './boot.js';

const app = createTrialRoutes(bootMastra());
const server = serve({ fetch: app.fetch, port: 0 }, (info) => {
  process.stdout.write(`LISTENING ${info.port}\n`);
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
