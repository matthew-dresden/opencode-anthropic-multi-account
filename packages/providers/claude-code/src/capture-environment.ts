import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "opencode-multi-account-core";

export const CLAUDE_CAPTURE_ALTERNATE_BACKEND_ENV_VARS = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_GATEWAY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
  "CLAUDE_CODE_USE_MANTLE",
] as const;

const CLAUDE_CAPTURE_ALTERNATE_BACKEND_ENV_NAMES = new Set<string>(
  CLAUDE_CAPTURE_ALTERNATE_BACKEND_ENV_VARS.map((variable) => variable.toUpperCase()),
);

export function createClaudeCaptureEnv(
  baseUrl: string,
  parentEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const captureEnv: NodeJS.ProcessEnv = {
    ...parentEnv,
    ANTHROPIC_BASE_URL: baseUrl,
  };

  for (const variable of Object.keys(captureEnv)) {
    if (CLAUDE_CAPTURE_ALTERNATE_BACKEND_ENV_NAMES.has(variable.toUpperCase())) {
      delete captureEnv[variable];
    }
  }

  return captureEnv;
}

export function createClaudeCaptureSettings(baseUrl: string): string {
  const env: Record<string, string> = {
    ANTHROPIC_BASE_URL: baseUrl,
  };

  for (const variable of CLAUDE_CAPTURE_ALTERNATE_BACKEND_ENV_VARS) {
    env[variable] = "";
    // Windows treats environment names case-insensitively. Keep a lowercase
    // alias so the CLI override also wins when a settings file uses that form.
    env[variable.toLowerCase()] = "";
  }

  return JSON.stringify({ env });
}

export interface ClaudeCaptureSpawn {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export function createClaudeCaptureSpawn(
  binaryPath: string,
  command: string,
  args: string[],
  options: {
    platform?: NodeJS.Platform;
    comSpec?: string;
  } = {},
): ClaudeCaptureSpawn {
  const currentPlatform = options.platform ?? platform();
  const isWindowsCommandScript = currentPlatform === "win32"
    && /\.(?:cmd|bat)$/i.test(binaryPath);

  if (!isWindowsCommandScript) {
    return { command, args };
  }

  for (const argument of [command, ...args]) {
    if (/[\u0000\r\n%&|<>^!()]/u.test(argument)) {
      throw new Error("capture command contains unsupported Windows shell characters");
    }
  }

  // Let Node quote each argv element for CreateProcess. Passing the script as
  // its own /c argument avoids constructing a shell command string (DEP0190).
  return {
    command: options.comSpec ?? process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/c", command, ...args],
  };
}

interface ClaudeManagedSettingsProbeOptions {
  platform?: NodeJS.Platform;
  managedSettingsDir?: string;
  commandProbe?: (command: string, args: string[]) => boolean;
  wslProbe?: () => Promise<boolean>;
  // B-W7-134: the real probe's osrelease read is injectable so the REAL read
  // failure path is testable - the injected read replaces the file access,
  // never the probe logic around it.
  osreleaseReader?: (path: string, encoding: "utf8") => Promise<string>;
}

export async function hasClaudeEndpointManagedSettings(
  options: ClaudeManagedSettingsProbeOptions = {},
): Promise<boolean> {
  const currentPlatform = options.platform ?? platform();
  const managedSettingsDirs = options.managedSettingsDir
    ? [options.managedSettingsDir]
    : defaultManagedSettingsDirs(currentPlatform);

  for (const managedSettingsDir of managedSettingsDirs) {
    if (await hasManagedSettingsFiles(managedSettingsDir)) {
      return true;
    }
  }

  // WSL can inherit Windows HKLM/HKCU Claude policies. There is no reliable,
  // side-effect-free registry read from every WSL distribution, so fail closed.
  if (currentPlatform === "linux") {
    // B-W7-134: an unreadable /proc/sys/kernel/osrelease used to be conflated
    // with not-WSL - a confident false with no trace. The probe now
    // distinguishes unknown from no, and unknown is surfaced on the error
    // channel; it is never presented as a confident not-WSL.
    let wslState: ClaudeWslProbeState;
    if (options.wslProbe) {
      wslState = (await options.wslProbe()) ? { state: "yes" } : { state: "no" };
    } else {
      wslState = await probeWslEnvironment(options.osreleaseReader);
    }
    if (wslState.state === "yes") {
      return true;
    }
    if (wslState.state === "unknown") {
      console.error(
        `[provider-claude-code] the WSL probe could not read ${OSRELEASE_PATH} (${describeProbeCause(wslState.cause)}) - the WSL determination is unknown, NOT a confident not-WSL; Windows HKLM/HKCU Claude policies may still apply and the managed-settings posture cannot be confirmed`,
      );
    }
  }

  const commandProbe = options.commandProbe ?? probeManagedSettingsCommand;
  if (currentPlatform === "darwin") {
    return commandProbe("/usr/bin/defaults", [
      "read",
      "com.anthropic.claudecode",
    ]);
  }

  if (currentPlatform === "win32") {
    // Use an absolute system path; a bare reg.exe could be hijacked from cwd.
    const systemRoot = process.env.SystemRoot;
    const registryCommand = join(
      systemRoot && (systemRoot.startsWith("\\\\") || /^[A-Za-z]:[\\/]/u.test(systemRoot))
        ? systemRoot
        : "C:\\Windows",
      "System32",
      "reg.exe",
    );
    return commandProbe(registryCommand, [
      "query",
      "HKLM\\SOFTWARE\\Policies\\ClaudeCode",
    ]) || commandProbe(registryCommand, [
      "query",
      "HKCU\\SOFTWARE\\Policies\\ClaudeCode",
    ]);
  }

  return false;
}

// B-W7-134: unknown is distinct from no - an unreadable osrelease is a
// read failure carrying its cause, not evidence the host is not WSL.
type ClaudeWslProbeState =
  | { state: "yes" }
  | { state: "no" }
  | { state: "unknown"; cause: unknown };

const OSRELEASE_PATH = "/proc/sys/kernel/osrelease";

async function probeWslEnvironment(
  readOsrelease: (path: string, encoding: "utf8") => Promise<string> = readFile,
): Promise<ClaudeWslProbeState> {
  if (process.env.WSL_INTEROP || process.env.WSL_DISTRO_NAME) {
    return { state: "yes" };
  }

  let kernelRelease: string;
  try {
    kernelRelease = await readOsrelease(OSRELEASE_PATH, "utf8");
  } catch (cause) {
    return { state: "unknown", cause };
  }
  return /(?:microsoft|wsl)/iu.test(kernelRelease) ? { state: "yes" } : { state: "no" };
}

function describeProbeCause(cause: unknown): string {
  const code = typeof (cause as NodeJS.ErrnoException | null)?.code === "string"
    ? ` (${(cause as NodeJS.ErrnoException).code})`
    : "";
  const message = errorMessage(cause);
  return `${message}${code}`;
}

function defaultManagedSettingsDirs(currentPlatform: NodeJS.Platform): string[] {
  if (currentPlatform === "darwin") {
    return ["/Library/Application Support/ClaudeCode"];
  }
  if (currentPlatform === "win32") {
    return [
      join("C:\\Program Files", "ClaudeCode"),
      ...(process.env.ProgramFiles
        ? [join(process.env.ProgramFiles, "ClaudeCode")]
        : []),
      ...(process.env.ProgramW6432
        ? [join(process.env.ProgramW6432, "ClaudeCode")]
        : []),
    ].filter((directory, index, directories) => directories.indexOf(directory) === index);
  }
  return ["/etc/claude-code"];
}

async function hasManagedSettingsFiles(settingsDir: string): Promise<boolean> {
  if (await pathExistsOrIsUnreadable(join(settingsDir, "managed-settings.json"))) {
    return true;
  }

  try {
    const entries = await readdir(join(settingsDir, "managed-settings.d"), {
      withFileTypes: true,
    });
    return entries.some((entry) => (
      (entry.isFile() || entry.isSymbolicLink())
      && !entry.name.startsWith(".")
      && entry.name.endsWith(".json")
    ));
  } catch (error) {
    return !isMissingPathError(error);
  }
}

async function pathExistsOrIsUnreadable(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    return !isMissingPathError(error);
  }
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && error.code === "ENOENT";
}

function probeManagedSettingsCommand(command: string, args: string[]): boolean {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 2_000,
    windowsHide: true,
  });

  if (result.error || result.signal) {
    return true;
  }
  if (result.status === 0) {
    return true;
  }

  if (command === "/usr/bin/defaults") {
    return !result.stderr.includes("does not exist");
  }
  return result.status !== 1;
}

export async function withClaudeCaptureSettings<T>(
  baseUrl: string,
  callback: (settingsPath: string) => Promise<T>,
): Promise<T> {
  // Endpoint-managed policy outranks --settings and may restore a real provider.
  // Refuse capture instead; server-managed settings are bypassed for loopback URLs.
  if (await hasClaudeEndpointManagedSettings()) {
    throw new Error("live Claude capture is disabled under endpoint-managed settings");
  }

  const settingsDir = await mkdtemp(join(tmpdir(), "kyoli-claude-capture-"));
  const settingsPath = join(settingsDir, "settings.json");

  try {
    await writeFile(settingsPath, createClaudeCaptureSettings(baseUrl), {
      encoding: "utf8",
      mode: 0o600,
    });
    return await callback(settingsPath);
  } finally {
    await rm(settingsDir, { recursive: true, force: true });
  }
}
