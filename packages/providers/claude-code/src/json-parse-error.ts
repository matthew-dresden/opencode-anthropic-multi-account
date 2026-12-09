import { errorMessage } from "opencode-multi-account-core";
/** The sanitized parse position (the V8 message's offset figure only —
 * never the message itself, which embeds a content snippet of the parsed
 * text). Tail-anchored: only a message-final "at position N" (optionally
 * with V8's line/column suffix) is a position the parser itself reported;
 * every other V8 phrasing embeds a content window and is reported as
 * unknown. Byte-consistent mirror of the codex-multi-account oauth.ts and
 * multi-account-core parse-error.ts helpers (per-package mirrors are the
 * landed shape - the core helper is not in the core package's public API).
 * Package-internal: not part of the provider's public exports. */
export function getJsonErrorPosition(error: unknown): string {
  const message = errorMessage(error);
  const match = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  return match === null ? "unknown" : match[1] ?? "unknown";
}
