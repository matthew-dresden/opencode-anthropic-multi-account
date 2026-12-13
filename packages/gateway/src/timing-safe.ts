import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time equality for the gateway's bearer-secret comparisons.
 *
 * Both sides are SHA-256 digested first, so timingSafeEqual always receives
 * two equal-length (32-byte) digests: the unequal-length RangeError path of
 * the raw primitive can never throw, and the digest comparison leaks nothing
 * about where — or how early — the plain strings differ. Missing or empty
 * values refuse closed without comparing.
 *
 * AzDO 3153: the runner credential endpoint and the admin guard previously
 * compared bearer secrets with plain string equality, which can return at
 * the first differing character and leak the matched prefix length through
 * response timing.
 */
export function timingSafeSecretsMatch(left: string | undefined | null, right: string | undefined | null): boolean {
  if (!left || !right) return false;
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}
