import { runCaptureChild } from "@kyoli-gam/provider-claude-code/capture-child";

/**
 * Runs `command` to completion (or `timeout` ms) and resolves with its full
 * stdout and stderr. The child runs in its own process group (POSIX) and the
 * call settles only after the child has exited and its whole group has been
 * terminated, on every normal path (clean exit, non-zero exit, timeout, spawn
 * error); the shared engine and its `KYOLI_CLAUDE_CAPTURE_KILL_GRACE_MS` bound
 * live in `@kyoli-gam/provider-claude-code/capture-child`.
 *
 * Always rejects with an {@link ExecFileError}. Timeout and non-zero-exit
 * rejections carry the complete stdout/stderr captured; a rejection from the
 * engine itself (spawn failure, a malformed grace env value - which fails
 * before any child is spawned - or a failed termination) carries empty
 * stdout/stderr and the engine's error as `cause`. A termination failure can
 * settle before the child has exited.
 */
export async function execFileWithTimeout(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeout: number;
    env: NodeJS.ProcessEnv;
  },
): Promise<{ stdout: string; stderr: string }> {
  const commandLine = `${command} ${args.join(" ")}`;
  let outcome: Awaited<ReturnType<typeof runCaptureChild>>;
  try {
    outcome = await runCaptureChild({
      command,
      args,
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeout,
      output: "full",
    });
  } catch (error) {
    throw new ExecFileError(error instanceof Error ? error.message : String(error), "", "", error);
  }
  if (outcome.timedOut) {
    throw new ExecFileError(`Command timed out after ${options.timeout}ms: ${commandLine}`, outcome.stdout, outcome.stderr);
  }
  if (outcome.code !== 0) {
    throw new ExecFileError(
      `Command failed with ${outcome.signal ? `signal ${outcome.signal}` : `code ${outcome.code}`}: ${commandLine}`,
      outcome.stdout,
      outcome.stderr,
    );
  }
  return { stdout: outcome.stdout, stderr: outcome.stderr };
}

export class ExecFileError extends Error {
  constructor(message: string, readonly stdout: string, readonly stderr: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ExecFileError";
  }
}

/** The message plus captured stdout and stderr of a failed exec, or undefined when there is none. */
export function readExecErrorOutput(error: unknown): string | undefined {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined;
  const stdout = typeof record?.stdout === "string" ? record.stdout : "";
  const stderr = typeof record?.stderr === "string" ? record.stderr : "";
  const message = error instanceof Error ? error.message : "";
  const output = [message, stdout, stderr].filter(Boolean).join("\n");
  return output || undefined;
}
