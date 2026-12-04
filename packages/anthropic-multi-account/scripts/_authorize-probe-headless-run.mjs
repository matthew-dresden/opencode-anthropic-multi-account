import { classifyAuthorizeResponse } from "./_authorize-probe-classifier.mjs";
import {
  AUTHORIZE_PROBE_BASE_SCOPES,
  AUTHORIZE_PROBE_EXPANDED_SCOPES,
  buildAuthorizeProbePayload,
  buildAuthorizeUrl,
} from "./_authorize-probe-contract.mjs";

const PROBE_TIMEOUT_MS = Number(process.env.PROBE_TIMEOUT_MS ?? "15000");

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

async function readResponseBody(response) {
  return response.text().catch(() => "");
}

async function navigateOnce(browser, url) {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const targetUrl = url.toString();
    let authorizeResponse;

    page.on("response", (response) => {
      if (!authorizeResponse && response.url() === targetUrl) {
        authorizeResponse = response;
      }
    });

    try {
      const response = await page.goto(targetUrl, {
        timeout: PROBE_TIMEOUT_MS,
        waitUntil: "domcontentloaded",
      });

      authorizeResponse ??= response;
    } catch (error) {
      const hasRedirectLocation = typeof authorizeResponse?.headers().location === "string";
      if (!hasRedirectLocation) {
        throw error;
      }
    }

    if (!authorizeResponse) {
      throw new Error("authorize navigation produced no response");
    }

    const headers = authorizeResponse.headers();
    return {
      status: authorizeResponse.status(),
      location: headers.location ?? null,
      bodyText: await readResponseBody(authorizeResponse),
    };
  } finally {
    await context.close().catch(() => {});
  }
}

async function probe(browser, scopes, label) {
  // Fail typed (B-W7-17): a probe failure is an infrastructure failure -
  // it must reach the gate as a non-green exit, never as an inconclusive
  // verdict repackaged into drifted:false.
  try {
    const result = await navigateOnce(browser, buildAuthorizeUrl(scopes));
    return classifyAuthorizeResponse(result.status, result.location, result.bodyText);
  } catch (error) {
    throw new Error(`${label} probe failed: ${formatError(error)}`);
  }
}

export async function runHeadlessAuthorizeProbe({ launchChromium }) {
  let browser;
  try {
    browser = await launchChromium();
  } catch (error) {
    return {
      exitCode: 3,
      report: null,
      error: `Chromium launch failed: ${formatError(error)} - the OAuth-drift gate is NOT green on broken probe infrastructure`,
    };
  }

  try {
    const baseVerdict = await probe(browser, AUTHORIZE_PROBE_BASE_SCOPES, "base");
    const expandedVerdict = await probe(browser, AUTHORIZE_PROBE_EXPANDED_SCOPES, "expanded");
    const payload = buildAuthorizeProbePayload({ baseVerdict, expandedVerdict });
    return { exitCode: payload.drifted ? 1 : 0, report: payload, error: null };
  } catch (error) {
    return {
      exitCode: 3,
      report: null,
      error: `${formatError(error)} - the OAuth-drift gate is NOT green on broken probe infrastructure`,
    };
  } finally {
    await browser.close().catch(() => {});
  }
}
