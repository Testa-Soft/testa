/** Process A: start the workflow, let it suspend at the approval step, exit. */
import { bootMastra } from './boot.js';

const mastra = bootMastra();
const run = await mastra.getWorkflow('trial-approval').createRun();
const result = await run.start({
  inputData: {
    auditId: 'b1-restart',
    pageUrl: 'https://example.com',
    screenshotBase64: Buffer.from('fake-jpeg').toString('base64'),
  },
});
process.stdout.write(`RESULT ${JSON.stringify({ runId: run.runId, status: result.status })}\n`);
process.exit(0);
