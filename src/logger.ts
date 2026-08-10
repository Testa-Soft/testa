/**
 * Central structured logger — pino with dual output (stdout + rolling file).
 *
 * Stdout: pretty-printed in dev, JSON in production.
 * File:   always JSON, daily rotation via pino-roll.
 * Datadog: when DD_API_KEY is set, an additional transport ships logs to
 *          Datadog's HTTP intake (no agent / no fly-log-shipper required).
 *
 * Env vars:
 *   LOG_LEVEL  — pino level string (default: "info")
 *   LOG_FILE   — path to log file (default: "./logs/testa-agent.log")
 *   NODE_ENV   — "production" disables pretty-printing on stdout
 *   DD_API_KEY — Datadog API key. When set, enables the Datadog transport.
 *   DD_SITE    — datadoghq.com / datadoghq.eu / us3.datadoghq.com / ... (default: datadoghq.com)
 *   DD_SERVICE / DD_ENV / DD_VERSION — Datadog log correlation fields
 */

import pino from "pino";
import { fileURLToPath } from "node:url";
import type { CrawlerLogger } from "./workflows/funnel-crawl/types.js";
import { ambientLogFields } from "./observability/llm-context.js";

const LOG_LEVEL = process.env["LOG_LEVEL"] ?? "info";
const LOG_FILE = process.env["LOG_FILE"] ?? "./logs/testa-agent.log";
const IS_PROD = process.env["NODE_ENV"] === "production";

// Datadog correlation fields (only injected when DD_SERVICE is set)
const ddService = process.env["DD_SERVICE"];
const ddBase = ddService
  ? {
      "dd.service": ddService,
      "dd.env": process.env["DD_ENV"] ?? "unknown",
      "dd.version": process.env["DD_VERSION"] ?? "0.0.0",
    }
  : {};

// ── Build transport targets ──

const targets: pino.TransportTargetOptions[] = [
  // 1. stdout — pretty in dev, raw JSON in prod
  IS_PROD
    ? { target: "pino/file", options: { destination: 1 }, level: LOG_LEVEL }
    : { target: "pino-pretty", options: { destination: 1 }, level: LOG_LEVEL },
  // 2. rolling file — always JSON
  {
    target: "pino-roll",
    options: { file: LOG_FILE, frequency: "daily", mkdir: true },
    level: LOG_LEVEL,
  },
];

// 3. Datadog HTTP intake — only when DD_API_KEY is provided. Resolved
//    via a file URL so pino's worker can locate the compiled transport.
const ddApiKey = process.env["DD_API_KEY"];
if (ddApiKey) {
  const ddTransportUrl = new URL("./observability/dd-log-transport.js", import.meta.url);
  targets.push({
    target: fileURLToPath(ddTransportUrl),
    level: process.env["DD_LOG_LEVEL"] ?? LOG_LEVEL,
    options: {
      apiKey: ddApiKey,
      site: process.env["DD_SITE"] ?? "datadoghq.com",
      service: process.env["DD_SERVICE"] ?? "testa-agent",
      env: process.env["DD_ENV"] ?? process.env["NODE_ENV"] ?? "development",
      version: process.env["DD_VERSION"] ?? "0.0.0",
    },
  });
}

/**
 * Root pino logger. Prefer `createLogger(module)` for child loggers.
 *
 * The `mixin` stamps the ambient run context (auditId / jobId / taskName /
 * url) onto every log line — including child loggers and the `console.*`
 * override — so logs are filterable by roadmap id or website with no
 * per-call-site changes. Explicitly-logged fields win over the mixin.
 */
export const logger = pino({
  level: LOG_LEVEL,
  base: { pid: process.pid, ...ddBase },
  mixin: ambientLogFields,
  transport: { targets },
});

/**
 * Create a child logger with a `module` field.
 *
 *   const log = createLogger("orchestrator");
 *   log.info("started");  // → { module: "orchestrator", msg: "started", ... }
 */
export function createLogger(module: string): pino.Logger {
  return logger.child({ module });
}

/**
 * Returns a `CrawlerLogger`-compatible object backed by a pino child logger.
 * Drop-in replacement for the orchestrator / background-tasks default loggers.
 */
export function createCrawlerLogger(name: string): CrawlerLogger {
  const child = createLogger(name);
  return {
    info: (msg: string) => child.info(msg),
    warning: (msg: string) => child.warn(msg),
    error: (msg: string) => child.error(msg),
  };
}

/**
 * Replace global `console.log/warn/error` with pino-backed implementations.
 * Call once at process startup (before any other code runs) to ensure every
 * `console.*` call — including third-party libs — gets structured + persisted.
 */
export function installConsoleOverride(): void {
  const consoleLogger = createLogger("console");

  /* eslint-disable no-console */
  console.log = (...args: unknown[]) => consoleLogger.info(formatArgs(args));
  console.info = (...args: unknown[]) => consoleLogger.info(formatArgs(args));
  console.warn = (...args: unknown[]) => consoleLogger.warn(formatArgs(args));
  console.error = (...args: unknown[]) => consoleLogger.error(formatArgs(args));
  console.debug = (...args: unknown[]) => consoleLogger.debug(formatArgs(args));
  /* eslint-enable no-console */
}

// ── Helpers ──

/** Collapse console-style variadic args into a single string message. */
function formatArgs(args: unknown[]): string {
  return args
    .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
    .join(" ");
}
