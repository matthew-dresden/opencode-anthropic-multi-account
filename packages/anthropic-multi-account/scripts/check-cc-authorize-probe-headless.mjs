#!/usr/bin/env node
import { runHeadlessAuthorizeProbe } from "./_authorize-probe-headless-run.mjs";

let playwright;
try {
  playwright = await import('playwright');
} catch (error) {
  console.error(`[cc-authz-probe-headless] Playwright not installed: ${error?.message ?? String(error)}`);
  process.exit(2);
}

const result = await runHeadlessAuthorizeProbe({
  launchChromium: () => playwright.chromium.launch({
    headless: true,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--no-sandbox",
    ],
    ignoreDefaultArgs: ["--enable-automation"],
  }),
});

if (result.error) {
  console.error(`[cc-authz-probe-headless] ${result.error}`);
}
if (result.report) {
  console.log(JSON.stringify(result.report, null, 2));
}
process.exitCode = result.exitCode;
