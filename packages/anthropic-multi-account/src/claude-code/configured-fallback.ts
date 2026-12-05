// B-W7-119: the bundled||shared||defaults||"hardcoded" fallback chains used
// to mask WHICH source supplied a value - a drift-away fixture or a trimmed
// shared profile silently promoted a hardcoded literal into the default with
// no trace. This helper keeps the chains but makes the last resort loud: a
// value that resolves from a configured source stays silent, while a value
// that falls all the way to the hardcoded literal is named on the error
// channel - that literal may be wrong for the user's setup. There is no
// debug channel in this package's neighboring code, so a configured
// resolution carries no note.
export function resolveConfiguredFallback(
  field: string,
  sources: Array<{ name: string; value: string | undefined }>,
  hardcoded: string,
): string {
  for (const source of sources) {
    if (source.value !== undefined && source.value.length > 0) {
      return source.value;
    }
  }

  console.error(
    `[anthropic-multi-account] the ${field} default resolved to the hardcoded fallback "${hardcoded}" - no configured source (${sources.map((source) => source.name).join(" -> ")}) supplied it; the hardcoded default may be wrong for this setup`,
  );
  return hardcoded;
}
