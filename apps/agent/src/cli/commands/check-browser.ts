import type { Command } from 'commander';
import { runBrowserSelfTest } from '../../workflows/funnel-crawl/entry/browser-self-test.js';

export function registerCheckBrowserCommand(program: Command): void {
  program
    .command('check-browser')
    .description('Post-deploy check: the cookie-free Chromium for client crawls launches')
    .action(async () => {
      const result = await runBrowserSelfTest();
      console.log(`${result.ok ? 'ok' : 'FAILED'}: ${result.detail}`);
      process.exitCode = result.ok ? 0 : 1;
    });
}
