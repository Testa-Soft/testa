/**
 * Website-URL input normalization.
 *
 * Users type `example.com`, paste `www.example.com/quiz?step=1`, or copy a
 * quoted cell out of a spreadsheet. Every entry point that accepts "a
 * website" should run the raw string through here instead of demanding a
 * complete `https://` URL: we build the URL when it is incomplete and reject
 * only what genuinely is not a website.
 *
 * Rules:
 *  - trim whitespace and strip wrapping quotes
 *  - `//host/path` → `https://host/path`
 *  - no scheme → prefix `https://` (a bare `host:3000` is a port, not a scheme)
 *  - an explicit `http:`/`https:` scheme is preserved; any other scheme is an error
 *  - the host must contain a dot (or be `localhost`), so `not a website` fails
 *    instead of silently becoming `https://not%20a%20website`
 */

import { z } from "zod";
import { ValidationError } from "../core/errors.js";

/**
 * A scheme prefix: `foo:` NOT followed by a digit. The negative lookahead is
 * what keeps `example.com:3000` a host:port rather than a `example.com:` scheme.
 */
const SCHEME_RE = /^([a-z][a-z0-9+.-]*):(?!\d)/i;

const ALLOWED_PROTOCOLS: readonly string[] = ["http:", "https:"];

/** Hosts allowed to have no dot — everything else must look like a domain. */
const DOTLESS_HOSTS: readonly string[] = ["localhost"];

/** Strips wrapping single/double quotes left over from copy-paste. */
function unquote(value: string): string {
  const match = /^(['"])(.*)\1$/s.exec(value);
  return match?.[2] ?? value;
}

/**
 * Normalizes a user-supplied website URL into a complete, navigable URL.
 *
 * @throws {ValidationError} when the input is empty, uses a non-http(s)
 *   scheme, or has no plausible host.
 */
export function normalizeWebsiteUrl(input: string, field = "url"): string {
  const raw = unquote(input.trim()).trim();
  if (!raw) {
    throw new ValidationError(`Missing ${field}: enter a website address`);
  }

  const scheme = SCHEME_RE.exec(raw)?.[1]?.toLowerCase();
  if (scheme && !ALLOWED_PROTOCOLS.includes(`${scheme}:`)) {
    throw new ValidationError(
      `Invalid ${field} "${raw}": must use http or https`,
    );
  }

  // `//host/path` is protocol-relative — default it to https rather than
  // letting it be read as a path.
  const candidate = scheme
    ? raw
    : `https://${raw.startsWith("//") ? raw.slice(2) : raw}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new ValidationError(
      `Invalid ${field} "${raw}": not a valid website address`,
    );
  }

  if (!ALLOWED_PROTOCOLS.includes(parsed.protocol)) {
    throw new ValidationError(
      `Invalid ${field} "${raw}": must use http or https`,
    );
  }

  const host = parsed.hostname;
  if (!host || (!host.includes(".") && !DOTLESS_HOSTS.includes(host))) {
    throw new ValidationError(
      `Invalid ${field} "${raw}": missing a valid website host`,
    );
  }

  return parsed.href;
}

/**
 * Lenient variant for callers that want to probe an input (UI hints,
 * best-effort logging) without exception handling.
 */
export function tryNormalizeWebsiteUrl(input: string): string | null {
  try {
    return normalizeWebsiteUrl(input);
  } catch {
    return null;
  }
}

/**
 * Zod schema for any "website URL" input field. Accepts incomplete input and
 * outputs a complete URL — use this in place of `z.string().url()` wherever
 * the value comes from a human.
 */
export const WebsiteUrlSchema = z.string().transform((value, ctx) => {
  try {
    return normalizeWebsiteUrl(value);
  } catch (err) {
    ctx.addIssue({
      code: "custom",
      message:
        err instanceof Error
          ? err.message
          : `Invalid website URL "${value}"`,
    });
    return z.NEVER;
  }
});
