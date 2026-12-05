import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getOpenBrowserCommand,
  openOAuthBrowser,
  readOAuthBrowserMode,
  shouldOpenOAuthBrowser,
} from "../src/oauth-browser";

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));

const authorizeUrl = "https://auth.openai.com/oauth/authorize?client_id=a&scope=b";

function captureConsoleError(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    lines.push(parts.map((part) => (typeof part === "string" ? part : String(part))).join(" "));
  });
  return lines;
}

afterEach(() => {
  vi.restoreAllMocks();
  execFileMock.mockReset();
});

describe("OAuth browser UX", () => {
  it("opens with platform-native commands without shell URL parsing", () => {
    const url = "https://auth.openai.com/oauth/authorize?client_id=a&scope=b";

    expect(getOpenBrowserCommand(url, "darwin")).toEqual({
      command: "open",
      args: [url],
    });
    expect(getOpenBrowserCommand(url, "win32")).toEqual({
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", url],
    });
    expect(getOpenBrowserCommand(url, "linux")).toEqual({
      command: "xdg-open",
      args: [url],
    });
  });

  it("supports manual and headless modes from flags and env", () => {
    expect(readOAuthBrowserMode(["kyoli", "login", "codex"])).toBe("browser");
    expect(readOAuthBrowserMode(["kyoli", "login", "codex", "--manual"])).toBe("manual");
    expect(readOAuthBrowserMode(["kyoli", "login", "codex", "--no-browser"])).toBe("manual");
    expect(readOAuthBrowserMode(["kyoli", "login", "codex", "--headless"])).toBe("headless");
    expect(readOAuthBrowserMode(["kyoli"], { KYOLI_OAUTH_BROWSER: "0" })).toBe("manual");
    expect(readOAuthBrowserMode(["kyoli"], { KYOLI_OAUTH_BROWSER: "headless" })).toBe("headless");
  });

  it("only auto-opens in browser mode", () => {
    expect(shouldOpenOAuthBrowser("browser")).toBe(true);
    expect(shouldOpenOAuthBrowser("manual")).toBe(false);
    expect(shouldOpenOAuthBrowser("headless")).toBe(false);
  });
});

// B-W7-141: a failed browser launch used to vanish into an empty execFile
// callback - the caller announced "Attempting to open your browser" and the
// user was stranded without the authorize URL. Launch failures now surface
// typed, naming the command and the URL to open manually.
describe("B-W7-141: browser launch failures surface typed with the manual authorize URL", () => {
  it("reports the launch failure and the authorize URL when execFile fails", () => {
    execFileMock.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => {
        callback(new Error("spawn open ENOENT"));
      },
    );
    const errors = captureConsoleError();

    openOAuthBrowser(authorizeUrl);

    expect(execFileMock).toHaveBeenCalled();
    const failure = errors.find((line) => line.includes("Browser launch failed"));
    expect(failure).toBeDefined();
    expect(failure).toContain("spawn open ENOENT");
    expect(failure).toContain(authorizeUrl);
  });

  it("reports the failure when the execFile call itself throws synchronously", () => {
    execFileMock.mockImplementation(() => {
      throw new Error("spawn open EINVAL");
    });
    const errors = captureConsoleError();

    openOAuthBrowser(authorizeUrl);

    const failure = errors.find((line) => line.includes("Browser launch failed"));
    expect(failure).toBeDefined();
    expect(failure).toContain("spawn open EINVAL");
    expect(failure).toContain(authorizeUrl);
  });

  it("stays quiet when the launch succeeds", () => {
    execFileMock.mockImplementation(
      (_command: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => {
        callback(null);
      },
    );
    const errors = captureConsoleError();

    openOAuthBrowser(authorizeUrl);

    expect(errors).toEqual([]);
  });
});
