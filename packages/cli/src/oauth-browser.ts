import { execFile } from "node:child_process";
import { errorMessage } from "@kyoli-gam/core";

export type OAuthBrowserMode = "browser" | "manual" | "headless";

export interface BrowserCommand {
  command: string;
  args: string[];
}

export function readOAuthBrowserMode(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): OAuthBrowserMode {
  if (argv.includes("--headless")) return "headless";
  if (argv.includes("--manual") || argv.includes("--no-browser")) return "manual";

  const envMode = env.KYOLI_OAUTH_BROWSER?.toLowerCase();
  if (envMode === "headless") return "headless";
  if (envMode === "manual" || envMode === "no" || envMode === "false" || envMode === "0") {
    return "manual";
  }
  return "browser";
}

export function shouldOpenOAuthBrowser(mode: OAuthBrowserMode): boolean {
  return mode === "browser";
}

export function getOpenBrowserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): BrowserCommand {
  if (platform === "darwin") {
    return { command: "open", args: [url] };
  }
  if (platform === "win32") {
    return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url] };
  }
  return { command: "xdg-open", args: [url] };
}

export function openOAuthBrowser(url: string): void {
  const { command, args } = getOpenBrowserCommand(url);
  // B-W7-141: a failed launch used to vanish into an empty execFile callback
  // and a silent catch - the caller announced the attempt and the user was
  // stranded without the URL. Launch failures now surface typed, naming the
  // command and the authorize URL to open manually.
  const reportFailure = (detail: string): void => {
    console.error(`Browser launch failed (${command}: ${detail}); open the authorize URL manually: ${url}`);
  };
  try {
    execFile(command, args, { windowsHide: true }, (error) => {
      if (error) reportFailure(errorMessage(error));
    });
  } catch (error) {
    reportFailure(errorMessage(error));
  }
}
