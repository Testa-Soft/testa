import type { Page } from 'playwright';
import { ToolRegistry } from '../../../tools/tool-registry.js';
import type { CrawlSession } from '../crawler/crawl-session.js';
import type { ScreenshotStore } from '../storage/screenshot-store.js';
import type { CrawlerLogger } from '../types.js';
import { createCheckPageStateTool } from './check-page-state.js';
import { createClickElementTool } from './click-element.js';
import { createDismissPopupsTool } from './dismiss-popups.js';
import { createDropPageTool } from './drop-page.js';
import { createFillInputTool } from './fill-input.js';
import { createGetPageSnapshotTool } from './get-page-snapshot.js';
import { createNavigateToTool } from './navigate-to.js';
import { createReportFindingsTool } from './report-findings.js';
import { createRunScriptTool } from './run-script.js';
import { createTakeScreenshotTool } from './take-screenshot.js';

export interface BrowserToolContext {
  readonly page: Page;
  readonly store: ScreenshotStore;
  readonly session: CrawlSession;
  readonly logger: CrawlerLogger;
  readonly config: {
    readonly waitAfterClick: number;
    readonly viewportWidth: number;
    readonly viewportHeight: number;
  };
}

export function createBrowserTools(ctx: BrowserToolContext): ToolRegistry {
  const tools = new ToolRegistry();
  tools.register(createGetPageSnapshotTool(ctx));
  tools.register(createTakeScreenshotTool(ctx));
  tools.register(createClickElementTool(ctx));
  tools.register(createFillInputTool(ctx));
  tools.register(createNavigateToTool(ctx));
  tools.register(createCheckPageStateTool(ctx));
  tools.register(createDismissPopupsTool(ctx));
  tools.register(createRunScriptTool(ctx));
  tools.register(createReportFindingsTool(ctx));
  tools.register(createDropPageTool(ctx));
  return tools;
}

export { createGetPageSnapshotTool } from './get-page-snapshot.js';
export { createTakeScreenshotTool } from './take-screenshot.js';
export { createClickElementTool } from './click-element.js';
export { createFillInputTool } from './fill-input.js';
export { createNavigateToTool } from './navigate-to.js';
export { createCheckPageStateTool } from './check-page-state.js';
export { createDismissPopupsTool } from './dismiss-popups.js';
export { createRunScriptTool } from './run-script.js';
export { createReportFindingsTool } from './report-findings.js';
export { createDropPageTool } from './drop-page.js';
