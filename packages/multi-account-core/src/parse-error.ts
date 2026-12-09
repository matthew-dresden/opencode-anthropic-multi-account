import { errorMessage } from "./redact";
/** The sanitized parse position (the V8 message's offset figure only —
 * never the message itself, which embeds a content snippet). Tail-anchored:
 * only a message-final "at position N" (optionally with V8's line/column
 * suffix) is a position the parser itself reported — an unanchored match
 * would let payload digits the parser echoes verbatim (a corrupt cell
 * reading "position 4242") masquerade as a parser position.
 *
 * Lives in a leaf module (it imports only ./redact, which imports nothing
 * else from the package) so the config, storage, and pool-config-store
 * readers can share it without an import cycle (utils imports config; config
 * must not transitively import utils). */
export function getJsonErrorPosition(error: unknown): string {
  const message = errorMessage(error);
  const match = / at position (\d+)(?: \(line \d+ column \d+\))?$/.exec(message);
  return match === null ? "unknown" : match[1] ?? "unknown";
}
