// Fail typed (B-W7-128): a response body that cannot be read degrades the
// evidence - an empty body classifies as "inconclusive", which already fails
// the gate loud (B-W7-17), but the degradation itself used to be silent at
// the source. The read failure surfaces as a typed stderr warn before the
// empty-string fallback, so evidence degradation is visible where it happens.
// The best-effort nature stays: the probe must never crash on an unreadable
// body, it degrades loudly instead.
export async function readAuthorizeResponseBody(response) {
  return response.text().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `[cc-authz-probe] authorize response body read failed (${message}); degrading to an empty body - the verdict may become inconclusive`,
    );
    return "";
  });
}
