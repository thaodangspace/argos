/**
 * Argos v2 `hc` endpoint routing validation.
 *
 * The CLI forwards and the daemon validates only the explicit routing variables that select a
 * private or operator-provisioned herdr-core endpoint. An absent variable keeps the documented
 * default chain, but a present malformed, relative, NUL-bearing, whitespace-padded or empty value
 * is refused before spawning/probing so a typo can never silently retarget another core.
 */

import { isAbsolute } from "node:path";

import { ArgosV2Error } from "./errors.js";

export const HC_ROUTING_PATH_VARIABLES = [
  "HC_SOCKET",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

export const HC_ROUTING_SESSION_VARIABLE = "HC_SESSION";

const HC_SESSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
 * Extract the explicit hc routing variables from an environment, refusing every present but
 * malformed/empty value. Returns normalized copies of only the routing variables.
 */
export function normalizeHcRoutingEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const routing: Record<string, string> = {};
  for (const name of HC_ROUTING_PATH_VARIABLES) {
    const raw = env[name];
    if (raw === undefined) continue;
    if (typeof raw !== "string") {
      throw new ArgosV2Error("invalid_request", `${name} must be an absolute NUL-free path`);
    }
    if (raw.length === 0 || raw.trim().length === 0) {
      throw new ArgosV2Error("invalid_request", `${name} must not be empty`);
    }
    if (raw !== raw.trim()) {
      throw new ArgosV2Error(
        "invalid_request",
        `${name} must be an absolute NUL-free path without surrounding whitespace`,
      );
    }
    if (raw.includes("\0") || !isAbsolute(raw)) {
      throw new ArgosV2Error("invalid_request", `${name} must be an absolute NUL-free path`);
    }
    routing[name] = raw;
  }
  const sessionRaw = env[HC_ROUTING_SESSION_VARIABLE];
  if (sessionRaw !== undefined) {
    if (typeof sessionRaw !== "string") {
      throw new ArgosV2Error("invalid_request", "HC_SESSION must be a bounded session name");
    }
    if (sessionRaw.length === 0 || sessionRaw.trim().length === 0) {
      throw new ArgosV2Error("invalid_request", "HC_SESSION must not be empty");
    }
    if (sessionRaw !== sessionRaw.trim()) {
      throw new ArgosV2Error(
        "invalid_request",
        "HC_SESSION must be a bounded session name without surrounding whitespace",
      );
    }
    if (!HC_SESSION_PATTERN.test(sessionRaw)) {
      throw new ArgosV2Error("invalid_request", "HC_SESSION is not a bounded session name");
    }
    routing[HC_ROUTING_SESSION_VARIABLE] = sessionRaw;
  }
  return routing;
}
